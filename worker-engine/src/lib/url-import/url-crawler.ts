/**
 * URL crawler for the DESIGN.md import flow.
 *
 * Single public entry: `crawlUrl(url)`. Spins up a Playwright Chromium,
 * loads the page with realistic JS settle, extracts:
 *
 *   - Full DOM HTML
 *   - Self-contained clone HTML (every <link rel=stylesheet> inlined as <style>)
 *   - Design tokens snapshot (colors / typography / spacing / components)
 *   - Section manifest (logical hero/features/footer breakdown)
 *   - Section screenshots (5000px tall viewport, 800px slices, ≤10)
 *   - Logo / favicon bytes (downloaded inside the page context so cookies
 *     and Referer headers apply — many CDNs reject naked fetch())
 *
 * Returns everything in memory so the caller (queue worker) decides how
 * to persist — either to the storage driver as project_files rows or to
 * a disk-only scratch dir.
 *
 * Distinct from worker-engine/src/tools/mcp-browser.ts on purpose: that
 * file is the MCP tool surface for live agents (researcher, ui_designer)
 * with its own rate-limit and lifetime. This one is the headless
 * import-time path. Both will eventually share extraction primitives —
 * see helpers-registry.md.
 */

import type { Browser, Page } from "playwright-core";
import { createLogger } from "@/shared/logger.ts";
import { type BrowserEgressPolicy, gotoGuarded, openConfinedContext } from "@/tools/browser/egress-guard.ts";
import { sanitizeHtml, validateResolvedUrl, validateUrl } from "@/tools/browser-utils.ts";
import { launchHeadlessChromium } from "@/tools/playwright-launch.ts";
import {
  type ExtractedDesignTokens,
  type ExtractedSectionManifest,
  extractCloneHtml as evalCloneHtml,
  extractDesignTokens as evalDesignTokens,
  extractSectionManifest as evalSectionManifest,
  readMetaDescription,
} from "./dom-extractors.ts";
import {
  type DomManifestIconSnapshot,
  type LogoCandidate,
  type LogoDomSnapshot,
  pickInlineSvgLogos,
  pickLogoCandidates,
} from "./logo-detection.ts";

const log = createLogger("url-crawler");

const NAVIGATION_TIMEOUT_MS = 45_000;
const POST_LOAD_SETTLE_MS = 4_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const TALL_VIEWPORT = { width: 1280, height: 5000 } as const;
const SECTION_SLICE_HEIGHT = 800;
const MAX_SECTIONS = 10;
const MAX_HTML_BYTES = 2 * 1024 * 1024; // sanitized HTML cap (DOM dumps for huge sites)
const MAX_LOGO_BYTES = 5 * 1024 * 1024;

const ALLOWED_LOGO_PREFIXES = ["image/", "application/octet-stream"];
/**
 * Per-fetch deadline for any browser-context secondary fetch (logo bytes
 * or PWA manifest). A slow / hanging asset endpoint would otherwise hold
 * `page.evaluate()` open indefinitely; with CRAWL_CONCURRENCY defaulting
 * to 2, two hostile imports could starve the entire URL-import lane.
 */
const SECONDARY_FETCH_TIMEOUT_MS = 10_000;

export interface CrawledLogoAsset {
  url: string;
  filename: string;
  source: LogoCandidate["source"];
  contentType: string;
  bytes: Uint8Array;
}

export interface CrawledSectionScreenshot {
  index: number;
  filename: string;
  bytes: Uint8Array;
}

export interface CrawlResult {
  /** Final URL after redirects — already SSRF-revalidated. */
  finalUrl: string;
  domain: string;
  title: string;
  metaDescription: string;
  html: string;
  cloneHtml: string;
  designTokens: ExtractedDesignTokens;
  sectionManifest: ExtractedSectionManifest;
  sectionScreenshots: CrawledSectionScreenshot[];
  logoAssets: CrawledLogoAsset[];
}

export interface CrawlOptions {
  /** Inject for tests; when omitted a fresh browser is launched and torn down. */
  browser?: Browser;
  /** Per-call override for the navigation timeout. Defaults to 45s. */
  timeoutMs?: number;
  /**
   * Skip the https-only and private-IP checks on the top-level URL and admit
   * that URL's own origin through the browser egress guard. ONLY for the e2e
   * fixture loop — the production crawl worker calls crawlUrl with this off,
   * so user-supplied URLs are gated by validateUrl + validateResolvedUrl and
   * every in-page request by the egress guard.
   */
  allowHttp?: boolean;
  /**
   * What the caller needs from the page.
   *
   * "full" (the default) is an import crawl: the page's HTML, its clone, its
   * section manifest and a screenshot of every section.
   *
   * "brand" is an identity read: the name the page calls itself, its
   * description, its colours and its logos. It skips the clone, the section
   * manifest and the section screenshots — those cost ten extra page loads,
   * and a brand lookup must not pay for them.
   */
  mode?: "full" | "brand";
}

async function settle(page: Page, ms: number): Promise<void> {
  await page.waitForTimeout(ms);
  try {
    await page.waitForLoadState("networkidle", { timeout: 5_000 });
  } catch {
    // networkidle is best-effort — busy analytics keeps it spinning forever.
  }
}

async function extractLogoSnapshot(page: Page): Promise<LogoDomSnapshot> {
  return page.evaluate(() => {
    const pageUrl = location.href;

    function bodyOf(tag: Element): string {
      return tag.textContent ?? "";
    }
    const jsonLd = Array.from(document.querySelectorAll('script[type="application/ld+json"]'))
      .map(bodyOf)
      .filter((s) => s.length > 0);

    const linkIcons = Array.from(document.querySelectorAll<HTMLLinkElement>("link[rel]"))
      .filter((l) => /icon/i.test(l.rel))
      .map((l) => ({
        rel: l.rel || "",
        href: l.getAttribute("href") || "",
        sizes: l.getAttribute("sizes") || "",
      }));

    function regionOf(el: Element): string {
      let cur: Element | null = el;
      while (cur && cur !== document.body) {
        const tag = cur.tagName.toLowerCase();
        if (tag === "header" || tag === "nav" || tag === "footer" || tag === "main") return tag;
        cur = cur.parentElement;
      }
      return "body";
    }

    function isHomeAnchor(el: Element): boolean {
      const a = el.closest("a");
      if (!a) return false;
      const href = a.getAttribute("href") || "";
      if (href === "/" || href === "" || href === "#") return true;
      try {
        const u = new URL(href, location.href);
        return u.origin === location.origin && (u.pathname === "/" || u.pathname === "");
      } catch {
        return false;
      }
    }

    const images = Array.from(document.querySelectorAll<HTMLImageElement>("img"))
      .filter((img) => Boolean(img.src))
      .slice(0, 200)
      .map((img) => {
        const rect = img.getBoundingClientRect();
        return {
          src: img.src,
          alt: img.alt || "",
          className: typeof img.className === "string" ? img.className : "",
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          region: regionOf(img),
          insideHomeAnchor: isHomeAnchor(img),
        };
      });

    // <meta> tags relevant to brand identity. Lowercase the key (name OR
    // property) so detection in pickLogoCandidates can match without
    // worrying about HTML attribute case quirks.
    const metaTags = Array.from(document.querySelectorAll<HTMLMetaElement>("meta"))
      .map((m) => {
        const key = (m.getAttribute("name") || m.getAttribute("property") || "").toLowerCase();
        const content = m.getAttribute("content") || "";
        return { key, content };
      })
      .filter((m) => m.key && m.content);

    const manifestLink = document.querySelector<HTMLLinkElement>('link[rel~="manifest"]');
    const manifestUrl = manifestLink ? manifestLink.href || null : null;

    // Inline `<svg>` elements that look like a brand mark. Only consider
    // SVGs in semantic header / nav regions and cap serialised size at
    // 100 KB — sprite sheets blow past that and would dominate.
    const MAX_SVG_BYTES = 100 * 1024;
    const inlineSvgs = Array.from(document.querySelectorAll("svg"))
      .filter((svg) => {
        const r = regionOf(svg);
        return r === "header" || r === "nav";
      })
      .slice(0, 10)
      .map((svg) => {
        const rect = svg.getBoundingClientRect();
        const titleEl = svg.querySelector("title");
        const ariaLabel = svg.getAttribute("aria-label") || "";
        const alt = (titleEl?.textContent || ariaLabel || "").trim();
        const className = typeof svg.className === "string" ? svg.className : svg.getAttribute("class") || "";
        const outerHtml = svg.outerHTML || "";
        return {
          outerHtml,
          region: regionOf(svg),
          alt,
          className,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          insideHomeAnchor: isHomeAnchor(svg),
        };
      })
      .filter((s) => s.outerHtml.length > 0 && s.outerHtml.length <= MAX_SVG_BYTES);

    // CSS background-image scan: only walk elements whose class/id mentions
    // logo-family tokens. Avoids a 5000-element computed-style sweep.
    const LOGO_HINT_RE = /\b(logo|wordmark|brand|brandmark)\b/i;
    const cssBackgroundEls = Array.from(
      document.querySelectorAll<HTMLElement>(
        "[class*='logo'], [class*='Logo'], [class*='brand'], [class*='Brand'], [id*='logo'], [id*='Logo'], [id*='brand'], [id*='Brand']",
      ),
    ).slice(0, 30);
    const cssBackgrounds = cssBackgroundEls
      .map((el) => {
        const style = getComputedStyle(el);
        const bg = style.backgroundImage || "";
        // Take the first url() in the value — gradients won't match.
        const m = bg.match(/url\((['"]?)([^'")]+)\1\)/);
        if (!m?.[2]) return null;
        const rect = el.getBoundingClientRect();
        const classOrId = `${typeof el.className === "string" ? el.className : ""} ${el.id || ""}`.trim().toLowerCase();
        if (!LOGO_HINT_RE.test(classOrId)) return null;
        return {
          url: m[2],
          region: regionOf(el),
          classOrId,
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null);

    return {
      pageUrl,
      jsonLd,
      linkIcons,
      images,
      metaTags,
      manifestUrl,
      manifestIcons: [],
      inlineSvgs,
      cssBackgrounds,
    };
  });
}

async function extractCloneHtml(page: Page): Promise<string> {
  return sanitizeHtml(await evalCloneHtml(page));
}

async function downloadLogos(page: Page, candidates: LogoCandidate[]): Promise<CrawledLogoAsset[]> {
  if (candidates.length === 0) return [];
  // SSRF guard: validate every candidate URL in Node (HTTPS-only, DNS
  // resolves to public IP) BEFORE handing off to page.evaluate. The fetch
  // itself runs in browser context for cookie/Referer parity with an
  // <img> tag, but the worker still initiates the network call — and
  // candidate hrefs come from page-controlled markup (header <img src>,
  // JSON-LD logo, manifest icons, etc.). A hostile imported page that
  // points any of those at an internal IP could otherwise reach private
  // network from the worker host even when CORS blocks the response body.
  const validated: LogoCandidate[] = [];
  for (const cand of candidates) {
    try {
      await validateUrl(cand.url);
      validated.push(cand);
    } catch (err) {
      log.warn("logo candidate failed SSRF guard, dropping", {
        url: cand.url,
        source: cand.source,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (validated.length === 0) return [];
  // Run inside the page context so cookies / Referer / CORS apply the same
  // way an <img> tag would. Returns base64-encoded bytes that we decode in
  // node — Playwright cannot pass binary buffers through evaluate().
  //
  // Two hardenings on every fetch (Codex round-4):
  //   - `redirect: "error"` blocks redirect-based SSRF. validateUrl checked
  //     the ORIGINAL URL, but a public HTTPS host can redirect to an
  //     internal target post-validation. With `redirect: "error"` the
  //     browser refuses to follow and the fetch throws.
  //   - AbortController + per-fetch timeout (10s). A slow / hanging asset
  //     endpoint would otherwise tie up the URL-import worker lane.
  const downloads = await page.evaluate(
    async ({ cands, timeoutMs }: { cands: LogoCandidate[]; timeoutMs: number }) => {
      const bufToBase64 = (buf: ArrayBuffer): string => {
        const bytes = new Uint8Array(buf);
        let s = "";
        for (let i = 0; i < bytes.byteLength; i += 1) s += String.fromCharCode(bytes[i] ?? 0);
        return btoa(s);
      };
      const out: Array<{ url: string; source: string; contentType: string; base64: string } | null> = [];
      for (const cand of cands) {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        try {
          const resp = await fetch(cand.url, { mode: "cors", redirect: "error", signal: ctl.signal });
          if (!resp.ok) {
            out.push(null);
            continue;
          }
          const ct = resp.headers.get("content-type") || "";
          const buf = await resp.arrayBuffer();
          out.push({ url: cand.url, source: cand.source, contentType: ct, base64: bufToBase64(buf) });
        } catch {
          out.push(null);
        } finally {
          clearTimeout(timer);
        }
      }
      return out;
    },
    { cands: validated, timeoutMs: SECONDARY_FETCH_TIMEOUT_MS },
  );

  const result: CrawledLogoAsset[] = [];
  for (let i = 0; i < downloads.length; i += 1) {
    const dl = downloads[i];
    const cand = validated[i];
    if (!dl || !cand) continue;
    if (!ALLOWED_LOGO_PREFIXES.some((p) => dl.contentType.toLowerCase().startsWith(p))) continue;
    const bytes = Uint8Array.from(atob(dl.base64), (c) => c.charCodeAt(0));
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_LOGO_BYTES) continue;
    result.push({
      url: dl.url,
      filename: filenameFor(dl.url, cand.source, i),
      source: cand.source,
      contentType: dl.contentType,
      bytes,
    });
  }
  return result;
}

/**
 * Fetch the PWA manifest in the page context (so cookies / Referer / CORS
 * apply) and parse out its `icons[]` array. Best-effort — any failure
 * yields an empty array, which simply means the manifest_icon source
 * contributes nothing to the candidate ranking.
 *
 * SSRF guard: a hostile imported page can declare
 * `<link rel="manifest" href="https://internal.attacker.com/...">` and
 * trick the worker into opening a TCP connection to an internal host.
 * `validateUrl` (DNS-resolved IP must be public) blocks that before any
 * network activity.
 */
async function fetchManifestIcons(page: Page, manifestUrl: string): Promise<DomManifestIconSnapshot[]> {
  try {
    await validateUrl(manifestUrl);
  } catch (err) {
    log.warn("manifest URL failed SSRF guard, skipping fetch", {
      manifestUrl,
      error: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
  try {
    // Same hardenings as downloadLogos: redirect: "error" blocks redirect
    // SSRF, AbortController kills hung endpoints before they starve the
    // worker lane.
    const result = await page.evaluate(
      async ({ url, timeoutMs }: { url: string; timeoutMs: number }) => {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        try {
          const resp = await fetch(url, { mode: "cors", redirect: "error", signal: ctl.signal });
          if (!resp.ok) return null;
          const text = await resp.text();
          try {
            const parsed = JSON.parse(text) as {
              icons?: Array<{ src?: unknown; sizes?: unknown; type?: unknown }>;
            };
            if (!Array.isArray(parsed.icons)) return [];
            return parsed.icons
              .filter((i) => i && typeof i.src === "string")
              .map((i) => ({
                src: i.src as string,
                sizes: typeof i.sizes === "string" ? i.sizes : "",
                type: typeof i.type === "string" ? i.type : "",
              }));
          } catch {
            return [];
          }
        } finally {
          clearTimeout(timer);
        }
      },
      { url: manifestUrl, timeoutMs: SECONDARY_FETCH_TIMEOUT_MS },
    );
    if (!result) return [];
    // Per Web App Manifest spec, relative `icons[].src` MUST resolve
    // against the manifest file URL, not the document URL — manifests
    // served from a different directory (`/static/manifest.json` referencing
    // `icons/512.png`) would otherwise produce broken absolute URLs and
    // silently lose this source. Resolve here so pickLogoCandidates only
    // ever sees absolute, valid icon URLs.
    return result.flatMap((icon) => {
      const resolved = resolveAgainstManifest(icon.src, manifestUrl);
      return resolved ? [{ ...icon, src: resolved }] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Resolve a manifest icon `src` against the manifest file URL per Web App
 * Manifest spec §4.1. Exported for unit testing — pure URL math, no I/O.
 */
export function resolveAgainstManifest(src: string, manifestUrl: string): string | null {
  try {
    return new URL(src, manifestUrl).toString();
  } catch {
    return null;
  }
}

/**
 * Convert inline `<svg>` brand marks into `CrawledLogoAsset` entries.
 *
 * Currently a no-op — inline SVGs are detected (`pickInlineSvgLogos`)
 * but NOT persisted. `tools/browser-utils.sanitizeHtml` only strips a
 * few full tags (`<script>`, `<iframe>`); it does not handle SVG-active
 * surfaces — `on*` event-handler attributes, `javascript:` URIs in
 * `href` / `xlink:href`, `<foreignObject>` HTML payloads, external
 * `<use href>` references. Storing untrusted SVG bytes opens a stored
 * same-origin XSS path: `/api/files/:id/stream` serves the saved
 * file inline with `Content-Type: image/svg+xml`, and a SVG with an
 * `onload="..."` attribute fetched from the Studio origin runs in
 * that origin's context.
 *
 * Two future paths to re-enable: (a) rasterise via Playwright
 * (`element.screenshot({ omitBackground: true })`) and persist as PNG —
 * loses crispness, gains safety; (b) ship a strict SVG allowlist
 * sanitiser (DOMPurify or hand-rolled) and a malicious-SVG regression
 * suite. Until either lands, the picker output is dropped on the floor —
 * favicons / manifest icons cover the strict-reuse contract for the
 * common case, and downstream agents see the brand mark via section
 * screenshots.
 *
 * Exported for unit testing — the empty-result invariant is the
 * security-relevant property worth pinning.
 */
export function materializeInlineSvgLogos(
  _picks: ReturnType<typeof pickInlineSvgLogos>,
  _domain: string,
): CrawledLogoAsset[] {
  return [];
}

function filenameFor(url: string, source: LogoCandidate["source"], index: number): string {
  let basename = `${source}-${index}`;
  try {
    const u = new URL(url);
    const last = u.pathname.split("/").filter(Boolean).pop() || "";
    const safe = last.replace(/[^a-zA-Z0-9._-]/g, "_");
    if (safe) basename = safe;
  } catch {
    // fall through to source-N name
  }
  if (!/\.[a-z0-9]{2,4}$/i.test(basename)) basename += ".bin";
  return basename;
}

async function captureSectionScreenshots(
  browser: Browser,
  policy: BrowserEgressPolicy,
  url: string,
  domain: string,
): Promise<CrawledSectionScreenshot[]> {
  const { context: tall, guard } = await openConfinedContext(browser, { viewport: TALL_VIEWPORT }, policy);
  const out: CrawledSectionScreenshot[] = [];
  try {
    const page = await tall.newPage();
    await gotoGuarded(page, url, { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS }, guard);
    await settle(page, POST_LOAD_SETTLE_MS);

    const totalHeight = await page.evaluate(() =>
      Math.max(
        document.body.scrollHeight,
        document.body.offsetHeight,
        document.documentElement.scrollHeight,
        document.documentElement.offsetHeight,
      ),
    );

    const slices = Math.min(Math.ceil(totalHeight / SECTION_SLICE_HEIGHT), MAX_SECTIONS);
    for (let i = 0; i < slices; i += 1) {
      const y = i * SECTION_SLICE_HEIGHT;
      const height = Math.min(SECTION_SLICE_HEIGHT, totalHeight - y);
      if (height <= 0) break;
      try {
        const buf = await page.screenshot({
          fullPage: false,
          type: "jpeg",
          quality: 80,
          clip: { x: 0, y, width: TALL_VIEWPORT.width, height },
        });
        out.push({
          index: i + 1,
          filename: `${domain}-section-${i + 1}.jpg`,
          bytes: new Uint8Array(buf),
        });
      } catch {
        // Skip a single bad slice rather than failing the whole crawl.
        // Cookie-consent overlays, JS-deferred sticky elements, and
        // tall-viewport quirks occasionally trigger Playwright's
        // "Clipped area is either empty or outside the resulting image"
        // — keep whatever sections we already captured and let the LLM
        // builder downstream work with a partial set.
        break;
      }
    }
    // The reload is a fresh page load; a redirect hop or rebound DNS answer
    // during it taints these slices even when the first load was clean.
    await guard.assertClean();
  } finally {
    await tall.close();
  }
  return out;
}

export async function crawlUrl(url: string, options: CrawlOptions = {}): Promise<CrawlResult> {
  if (!options.allowHttp) {
    await validateUrl(url);
  }

  // The imported page decides what else the browser loads (iframes, fetches,
  // later navigations), so the whole crawl runs in confined contexts. The
  // fixture mode admits only its own local origin.
  const policy: BrowserEgressPolicy = options.allowHttp ? { allowedInternalPrefixes: [`${new URL(url).origin}/`] } : {};
  const ownsBrowser = !options.browser;
  const browser = options.browser ?? (await launchHeadlessChromium());
  // Context creation must sit INSIDE the try: when it throws (a browser that died
  // between launch and first use), an outer-scope creation would skip the
  // cleanup below entirely and orphan this Chromium for the life of the worker.
  try {
    const { context, guard } = await openConfinedContext(browser, { viewport: DEFAULT_VIEWPORT }, policy);
    try {
      const page = await context.newPage();
      await gotoGuarded(
        page,
        url,
        { waitUntil: "domcontentloaded", timeout: options.timeoutMs ?? NAVIGATION_TIMEOUT_MS },
        guard,
      );
      await settle(page, POST_LOAD_SETTLE_MS);
      if (!options.allowHttp) {
        await validateResolvedUrl(page.url());
      }

      const finalUrl = page.url();
      const domain = new URL(finalUrl).hostname.replace(/[^a-z0-9.-]/gi, "_");

      const title = (await page.title()).trim();
      const metaDescription = (await readMetaDescription(page)) ?? "";

      let rawHtml = "";
      if (options.mode !== "brand") {
        rawHtml = await page.content();
        rawHtml = sanitizeHtml(rawHtml);
        if (Buffer.byteLength(rawHtml, "utf-8") > MAX_HTML_BYTES) {
          rawHtml = rawHtml.slice(0, MAX_HTML_BYTES);
        }
      }

      const cloneHtml = options.mode === "brand" ? "" : await extractCloneHtml(page);
      const designTokens = await evalDesignTokens(page);
      const sectionManifest = options.mode === "brand" ? { sections: [] } : await evalSectionManifest(page);
      const logoSnapshot = await extractLogoSnapshot(page);
      // Resolve PWA manifest icons before ranking — manifestIcons feeds
      // pickLogoCandidates as the manifest_icon source. Failures are
      // non-fatal: degrade to whatever sources fired.
      if (logoSnapshot.manifestUrl) {
        logoSnapshot.manifestIcons = await fetchManifestIcons(page, logoSnapshot.manifestUrl);
      }
      const candidates = pickLogoCandidates(logoSnapshot);
      const fetchedLogos = await downloadLogos(page, candidates);
      const inlineSvgLogos = materializeInlineSvgLogos(pickInlineSvgLogos(logoSnapshot), domain);
      const logoAssets = [...fetchedLogos, ...inlineSvgLogos];

      // Every read of the main page is done; seal it now so a tainted crawl
      // fails before it spends a second page load on section screenshots.
      await guard.assertClean();
      const sectionScreenshots =
        options.mode === "brand" ? [] : await captureSectionScreenshots(browser, policy, finalUrl, domain);

      return {
        finalUrl,
        domain,
        title,
        metaDescription,
        html: rawHtml,
        cloneHtml,
        designTokens,
        sectionManifest,
        sectionScreenshots,
        logoAssets,
      };
    } finally {
      // Nested so a throwing context close still reaches the browser close.
      // Both are logged rather than swallowed: a cleanup that silently fails
      // is how an orphan goes unnoticed until launches start timing out.
      try {
        await context.close();
      } catch (error) {
        log.warn("crawl context cleanup failed", { error: String(error) });
      }
    }
  } finally {
    if (ownsBrowser) {
      await browser.close().catch((error: unknown) => {
        log.warn("crawl browser cleanup failed", { error: String(error) });
      });
    }
  }
}
