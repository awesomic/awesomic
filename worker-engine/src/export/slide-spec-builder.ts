/**
 * Slide-spec builder — extract a positioned manifest of text + images +
 * decorative rectangles + rasterised SVG icons from rendered HTML, so the
 * PPTX sidecar can rebuild the slide as native PPT shapes.
 *
 * Strategy:
 *   1. Playwright loads the slide HTML at PRESENTATION_VIEWPORT (1920×1080,
 *      matches the design viewport for `presentations` runs).
 *   2. `page.evaluate` walks the DOM, emitting:
 *        - `rect` for any element with a non-transparent background colour
 *          (callout boxes, banners, decorative panels)
 *        - `text` for the highest text-bearing ancestor that contains a given
 *          run of text (avoids the "leaf-only" data-loss bug where mixed
 *          paragraph fragments got dropped)
 *        - `image` for every `<img>` (with `opacity` preserved)
 *        - `svg-marker` placeholder for every visible `<svg>` — the worker
 *          rasterises each via `element.screenshot()` post-eval and replaces
 *          the marker with a real `image` element with the PNG bytes
 *   3. The worker post-processes: parses rgba()→{r,g,b,a}, reads img files from the run dir
 *      and inlines as data URLs, rasterises each `svg-marker`.
 *   4. Slide-level body background colour is captured as `SlideSpec.backgroundColor`.
 *
 * Why "highest-ancestor" text extraction (was: leaf-only):
 *   `<p>foo <strong>bar</strong></p>` under leaf-only emits text "bar" and
 *   silently drops "foo" (the parent <p> has element children, so it's
 *   excluded). Highest-ancestor picks `<p>` first and skips `<strong>` because
 *   `<p>` is its ancestor in the candidate set — full text "foo bar" survives.
 *   Trade-off: mid-paragraph bold runs render as the parent's font weight,
 *   not the run's. That is a smaller fidelity loss than losing the prose.
 *
 * Limits (deferred to a future commit):
 *   - Borders, border-radius, gradients, box-shadow are NOT extracted today.
 *   - Z-index / stacking contexts are approximated by emit order (rects, then
 *     images, then text). For typical slides where text overlays decorative
 *     boxes this matches what Chromium paints.
 */

import type { Browser, ElementHandle, Page } from "playwright-core";
import { createArtifactDiskServer } from "@/tools/browser/artifact-disk-server.ts";
import { openConfinedContext } from "@/tools/browser/egress-guard.ts";
import { readConfinedImage } from "./inline-slide-images.ts";
import type { SlideElement, SlideSpec } from "./pptx-sidecar-client.ts";
import { injectBase, PER_PAGE_SETTLE_MS, PER_PAGE_TIMEOUT_MS } from "./renderer-helpers.ts";

export const PRESENTATION_VIEWPORT = { width: 1920, height: 1080 } as const;
/** Cap rect emissions per slide so a 200-div helper page can't blow up the spec. */
const MAX_RECTS_PER_SLIDE = 200;
/** Cap rasterisations (SVG icons + decorative gradient layers) — element.screenshot is the slow path. */
const MAX_RASTER_PER_SLIDE = 80;

/**
 * Convert `rgb(r, g, b)` / `rgba(r, g, b, a)` → `#rrggbb`. Returns null for
 * unparseable input (the sidecar then leaves the font color at default).
 */
export function rgbToHex(value: string | undefined): string | null {
  const parsed = parseRgba(value);
  if (!parsed) return null;
  const toHex = (n: number) => n.toString(16).padStart(2, "0");
  return `#${toHex(parsed.r)}${toHex(parsed.g)}${toHex(parsed.b)}`;
}

export interface ParsedRgba {
  r: number;
  g: number;
  b: number;
  /** 0..1 — defaults to 1 when input has no alpha component. */
  a: number;
}

/**
 * Parse `rgb()` / `rgba()` keeping the alpha channel. Returns null on
 * fully-transparent (a === 0) so callers can treat "no fill" cleanly.
 */
export function parseRgba(value: string | undefined): ParsedRgba | null {
  if (!value) return null;
  const m = value.match(
    /rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*(?:,\s*(\d*\.?\d+))?\s*\)/i,
  );
  if (!m) return null;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] !== undefined ? Number(m[4]) : 1;
  if (![r, g, b].every((n) => Number.isFinite(n) && n >= 0 && n <= 255)) return null;
  if (!Number.isFinite(a) || a < 0 || a > 1) return null;
  if (a === 0) return null;
  return { r: Math.round(r), g: Math.round(g), b: Math.round(b), a };
}

/** Parse a CSS font-weight value (`"400"`, `"700"`, `"bold"`) → numeric weight. */
export function parseWeight(value: string | undefined): number {
  if (!value) return 400;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === "bold" || trimmed === "bolder") return 700;
  if (trimmed === "normal" || trimmed === "lighter") return 400;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n > 0 ? n : 400;
}

interface RawElement {
  type: "text" | "image" | "rect" | "svg-marker";
  x: number;
  y: number;
  width: number;
  height: number;
  content?: string;
  fontFamily?: string;
  fontSize?: number;
  fontWeight?: string;
  fontStyle?: string;
  color?: string;
  align?: string;
  src?: string;
  /** rect: CSS background-color (rgba string). */
  fillColor?: string;
  /** image / rect: 0..1 — `getComputedStyle(...).opacity`. */
  opacity?: number;
  /** svg-marker: stable selector the worker uses to re-locate the node post-eval for screenshotting. */
  svgMarker?: string;
}

interface RawExtraction {
  /** body / html background color, if non-transparent. */
  backgroundColor?: string;
  elements: RawElement[];
}

/**
 * Run inside the browser context — must be self-contained, no closures over
 * worker-side identifiers. Caller passes limits via the page.evaluate args slot.
 *
 * Walking strategy: a single DOM pre-order recursion. For each element, emit
 * its visual layers (background colour rect, border rects, decorative
 * gradient marker, image, svg marker) BEFORE recursing into children, then
 * emit text last if the element has direct text. This matches CSS painting
 * order: parents paint below children; text paints on top of own backgrounds.
 *
 * Text picking rule: emit text for any element whose direct childNodes
 * contain a non-whitespace TEXT_NODE. Stops the recursion at that element so
 * inline children (`<strong>`, `<em>`) don't double-extract — `textContent`
 * already includes their text. Captures `<div class="t-year">1964</div>`
 * naturally without needing a tag allowlist.
 */
function extractInPage(args: { maxRects: number; maxRaster: number }): RawExtraction {
  const { maxRects, maxRaster } = args;
  const out: RawElement[] = [];

  const TRANSPARENT_BG = ["rgba(0, 0, 0, 0)", "transparent", ""];
  const isTransparent = (v: string) => TRANSPARENT_BG.includes(v.trim());

  /** Per-element marker so the worker can re-locate raster nodes post-eval. */
  const SVG_ATTR = "data-pptx-svg-id";

  /** Elements visible inside the viewport. Skip clipped + zero-sized. */
  const isVisibleRect = (rect: DOMRect): boolean => {
    if (rect.width === 0 || rect.height === 0) return false;
    if (rect.bottom < 0 || rect.right < 0) return false;
    return true;
  };

  /** Element is hidden via CSS (display:none, visibility:hidden, opacity:0). */
  const isHidden = (cs: CSSStyleDeclaration): boolean => {
    if (cs.display === "none") return true;
    if (cs.visibility === "hidden") return true;
    const o = Number.parseFloat(cs.opacity);
    if (Number.isFinite(o) && o === 0) return true;
    return false;
  };

  /** True iff `el` has at least one direct text-node child with non-whitespace content. */
  const hasDirectText = (el: Element): boolean => {
    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType === Node.TEXT_NODE && child.textContent && child.textContent.trim() !== "") {
        return true;
      }
    }
    return false;
  };

  /** True iff `el` or any descendant has direct text. Bounds gradient rasterisation
   *  to purely-decorative subtrees so we don't accidentally rasterise content blocks. */
  const hasAnyDirectText = (el: Element): boolean => {
    if (hasDirectText(el)) return true;
    for (const child of Array.from(el.children)) {
      if (hasAnyDirectText(child)) return true;
    }
    return false;
  };

  let rectsEmitted = 0;
  let rasterEmitted = 0;

  const emitBorder = (rect: DOMRect, side: "top" | "right" | "bottom" | "left", width: number, color: string): void => {
    if (rectsEmitted >= maxRects) return;
    let x = rect.x;
    let y = rect.y;
    let w = rect.width;
    let h = rect.height;
    if (side === "top") {
      h = width;
    } else if (side === "bottom") {
      y = rect.y + rect.height - width;
      h = width;
    } else if (side === "left") {
      w = width;
    } else {
      x = rect.x + rect.width - width;
      w = width;
    }
    out.push({ type: "rect", x, y, width: w, height: h, fillColor: color });
    rectsEmitted += 1;
  };

  /**
   * Visit one element: emit its visual layers, then either emit its text
   * (and stop) or recurse into children. Uses `IMG`/`SVG` as recursion
   * leaves — neither has children we care about extracting separately.
   */
  const visit = (el: Element): void => {
    const cs = window.getComputedStyle(el);
    if (isHidden(cs)) return;

    const rect = el.getBoundingClientRect();
    const visible = isVisibleRect(rect);

    const tagName = el.tagName;
    const elementOpacityNum = Number.parseFloat(cs.opacity);
    const elementOpacity = Number.isFinite(elementOpacityNum) && elementOpacityNum < 1 ? elementOpacityNum : undefined;

    // <svg> — rasterise the whole tree (we don't try to translate SVG nodes
    // individually). Mark, recurse no further.
    if (el instanceof SVGElement && tagName.toLowerCase() === "svg") {
      if (visible && rasterEmitted < maxRaster) {
        const id = `pptx-raster-${rasterEmitted}`;
        el.setAttribute(SVG_ATTR, id);
        out.push({
          type: "svg-marker",
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          svgMarker: id,
          ...(elementOpacity !== undefined ? { opacity: elementOpacity } : {}),
        });
        rasterEmitted += 1;
      }
      return;
    }

    // <img> — extracted as image, no further recursion.
    if (tagName === "IMG") {
      const img = el as HTMLImageElement;
      if (visible) {
        out.push({
          type: "image",
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          src: img.src,
          ...(elementOpacity !== undefined ? { opacity: elementOpacity } : {}),
        });
      }
      return;
    }

    if (!visible) return;

    // 1. Background colour → rect.
    if (!isTransparent(cs.backgroundColor) && rectsEmitted < maxRects) {
      out.push({
        type: "rect",
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        fillColor: cs.backgroundColor,
        ...(elementOpacity !== undefined ? { opacity: elementOpacity } : {}),
      });
      rectsEmitted += 1;
    }

    // 2. Background image (gradient or url()) AND no text content anywhere
    //    in the subtree → rasterise via element.screenshot. Decorative-only
    //    elements like .bg-stars, .bg-vignette, .t-strip get pixel-perfect
    //    output; content blocks with text fall through to the rect+text path.
    if (cs.backgroundImage !== "none" && !hasAnyDirectText(el) && rasterEmitted < maxRaster) {
      const id = `pptx-raster-${rasterEmitted}`;
      el.setAttribute(SVG_ATTR, id);
      out.push({
        type: "svg-marker",
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        svgMarker: id,
        ...(elementOpacity !== undefined ? { opacity: elementOpacity } : {}),
      });
      rasterEmitted += 1;
    }

    // 3. Borders — emit one thin rect per non-zero side.
    const borderSides = [
      ["top", cs.borderTopWidth, cs.borderTopColor] as const,
      ["right", cs.borderRightWidth, cs.borderRightColor] as const,
      ["bottom", cs.borderBottomWidth, cs.borderBottomColor] as const,
      ["left", cs.borderLeftWidth, cs.borderLeftColor] as const,
    ];
    for (const [side, widthCss, color] of borderSides) {
      const w = Number.parseFloat(widthCss);
      if (Number.isFinite(w) && w > 0 && !isTransparent(color)) {
        emitBorder(rect, side, w, color);
      }
    }

    // 4. Direct text → emit ONE text element using the element's
    //    textContent. Don't recurse: `<p>foo <strong>bar</strong></p>`
    //    extracts as one paragraph "foo bar" rather than overlapping boxes.
    if (hasDirectText(el)) {
      const text = el.textContent?.trim();
      if (text) {
        out.push({
          type: "text",
          x: rect.x,
          y: rect.y,
          width: rect.width,
          height: rect.height,
          content: text,
          fontFamily: cs.fontFamily || undefined,
          fontSize: Number.parseFloat(cs.fontSize) || undefined,
          fontWeight: cs.fontWeight || undefined,
          fontStyle: cs.fontStyle || undefined,
          color: cs.color || undefined,
          align: cs.textAlign || undefined,
        });
      }
      return;
    }

    // 5. No direct text → recurse so children get visited.
    for (const child of Array.from(el.children)) {
      visit(child);
    }
  };

  visit(document.body);

  // Slide background — body wins; if body is transparent, fall back to html.
  const bodyCs = window.getComputedStyle(document.body);
  const htmlCs = window.getComputedStyle(document.documentElement);
  const bg = !isTransparent(bodyCs.backgroundColor)
    ? bodyCs.backgroundColor
    : !isTransparent(htmlCs.backgroundColor)
      ? htmlCs.backgroundColor
      : undefined;

  return { backgroundColor: bg, elements: out };
}

/**
 * Map an image `src` (already absolute, resolved by the page's `<base>`) to a
 * path relative to the run's artifact root. Null unless it lives under
 * `allowedInternalPrefix` (`/artifacts/<runId>/`) — another run, another
 * origin or a non-http URL is refused. Query/hash are dropped and the path is
 * percent-decoded exactly once, so `%252e` stays a literal name.
 */
export function artifactRelPathFromUrl(src: string, allowedInternalPrefix: string): string | null {
  if (!src.startsWith(allowedInternalPrefix)) return null;
  const rest = src.slice(allowedInternalPrefix.length).split(/[?#]/, 1)[0] ?? "";
  try {
    return decodeURIComponent(rest);
  } catch {
    return null;
  }
}

/**
 * Read an image of this run straight from disk as a base64 data URL. There is
 * no network fetch, so there are no redirects to escape through; the read is
 * confined to `artifactRoot` by `readConfinedImage`. Null on any refusal.
 */
async function readRunImageAsDataUrl(
  src: string,
  allowedInternalPrefix: string,
  artifactRoot: string,
): Promise<string | null> {
  const rel = artifactRelPathFromUrl(src, allowedInternalPrefix);
  if (rel === null) return null;
  const image = await readConfinedImage(artifactRoot, rel);
  return image ? `data:${image.mime};base64,${image.bytes.toString("base64")}` : null;
}

/**
 * Rasterise one SVG element via Playwright's element.screenshot. Returns a
 * base64 PNG data URL on success, null on any failure (the spec-builder
 * skips the icon rather than blowing up the slide).
 */
async function rasteriseSvg(page: Page, markerId: string): Promise<string | null> {
  let handle: ElementHandle<SVGElement> | null = null;
  try {
    handle = (await page.$(`[data-pptx-svg-id="${markerId}"]`)) as ElementHandle<SVGElement> | null;
    if (!handle) return null;
    const buf = await handle.screenshot({ type: "png", omitBackground: true });
    const base64 = Buffer.from(buf).toString("base64");
    return `data:image/png;base64,${base64}`;
  } catch {
    return null;
  } finally {
    await handle?.dispose().catch(() => {});
  }
}

/**
 * Build a slide spec for one HTML page.
 *
 * `htmlPath` is read from disk so we get the F05 committed snapshot when
 * present. Asset URLs resolve against `baseHref` (the worker's public
 * /artifacts/ route).
 */
export async function buildSlideSpec(
  browser: Browser,
  htmlPath: string,
  baseHref: string,
  allowedInternalPrefix: string,
  artifactRoot: string,
  signal: AbortSignal,
): Promise<SlideSpec> {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(htmlPath, "utf8");
  const withBase = injectBase(html, baseHref);

  const { context, guard } = await openConfinedContext(
    browser,
    { viewport: { width: PRESENTATION_VIEWPORT.width, height: PRESENTATION_VIEWPORT.height }, deviceScaleFactor: 1 },
    { allowedInternalPrefixes: [allowedInternalPrefix], serveAllowedInternal: createArtifactDiskServer() },
  );
  let page: Page | null = null;
  try {
    page = await context.newPage();
    await page.setContent(withBase, {
      waitUntil: "networkidle",
      timeout: PER_PAGE_TIMEOUT_MS,
    });
    await page.evaluate(() => document.fonts.ready.catch(() => undefined));
    await new Promise((r) => setTimeout(r, PER_PAGE_SETTLE_MS));

    const extraction = (await page.evaluate(extractInPage, {
      maxRects: MAX_RECTS_PER_SLIDE,
      maxRaster: MAX_RASTER_PER_SLIDE,
    })) as RawExtraction;

    const elements: SlideElement[] = [];
    for (const r of extraction.elements) {
      if (signal.aborted) throw new Error("aborted");
      if (r.type === "rect") {
        const fill = rgbToHex(r.fillColor) ?? undefined;
        if (!fill) continue;
        const fillAlpha = parseRgba(r.fillColor)?.a ?? 1;
        const elementOpacity = (r.opacity ?? 1) * fillAlpha;
        elements.push({
          type: "rect",
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          fillColor: fill,
          ...(elementOpacity < 1 ? { opacity: clamp01(elementOpacity) } : {}),
        });
      } else if (r.type === "image" && r.src) {
        const dataUrl = await readRunImageAsDataUrl(r.src, allowedInternalPrefix, artifactRoot);
        if (!dataUrl) continue;
        elements.push({
          type: "image",
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          src: dataUrl,
          ...(r.opacity !== undefined && r.opacity < 1 ? { opacity: clamp01(r.opacity) } : {}),
        });
      } else if (r.type === "svg-marker" && r.svgMarker) {
        const dataUrl = await rasteriseSvg(page, r.svgMarker);
        if (!dataUrl) continue;
        elements.push({
          type: "image",
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          src: dataUrl,
        });
      } else if (r.type === "text") {
        const color = rgbToHex(r.color) ?? undefined;
        const element: SlideElement = {
          type: "text",
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
          ...(r.content ? { content: r.content } : {}),
          ...(r.fontFamily ? { fontFamily: r.fontFamily } : {}),
          ...(r.fontSize ? { fontSize: r.fontSize } : {}),
          fontWeight: parseWeight(r.fontWeight),
          ...(r.fontStyle ? { fontStyle: r.fontStyle } : {}),
          ...(color ? { color } : {}),
          ...(_isAlign(r.align) ? { align: r.align as SlideElement["align"] } : {}),
        };
        elements.push(element);
      }
    }

    const backgroundColor = rgbToHex(extraction.backgroundColor) ?? undefined;
    // Raster elements are screenshots of the page; a slide that reached an
    // internal address must not reach the exported deck.
    await guard.assertClean();
    return {
      width: PRESENTATION_VIEWPORT.width,
      height: PRESENTATION_VIEWPORT.height,
      ...(backgroundColor ? { backgroundColor } : {}),
      elements,
    };
  } finally {
    await page?.close().catch(() => {});
    await context.close().catch(() => {});
  }
}

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 1;
  if (v < 0) return 0;
  if (v > 1) return 1;
  return v;
}

function _isAlign(value: string | undefined): value is "left" | "right" | "center" | "justify" {
  return value === "left" || value === "right" || value === "center" || value === "justify";
}
