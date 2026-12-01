/**
 * Inline the SVG icon sprites a generated page references.
 *
 * A generated landing page routinely ships its icons as one sprite file and
 * points at them with `<use href="icons/sprite.svg#logo">`. That reference can
 * never load inside the preview: Chromium does not implement external `<use>`
 * references at all, and the preview's own CSP (`default-src 'none'`, see
 * `buildArtifactPreviewSrcDoc`) blocks the fetch even in the browsers that do.
 * The pipeline used to answer that by failing the whole document closed, so one
 * icon reference replaced an otherwise healthy page with an error card.
 *
 * This module resolves each sprite through the same private-asset resolver as
 * every other reference, imports the sprite's markup behind a strict SVG
 * allowlist, and rewrites the reference to the local `#id` form browsers do
 * support. A sprite that cannot be fetched, is not SVG, or does not contain the
 * referenced id degrades: the `<use>` element is dropped and the document is
 * marked degraded, which the in-iframe bootstrap already surfaces as a
 * "content unavailable" badge. It never blanks the document.
 *
 * Ordering matters: this runs BEFORE stylesheet, CSS, and element-asset
 * inlining, so whatever the imported markup itself references — `<image href>`,
 * `url()` inside a sprite `<style>` or a `style` attribute — is inlined by the
 * ordinary pipeline steps instead of surviving as a live network reference.
 */

import {
  type AssetInlineConfig,
  dropPreviewElement,
  fetchPreviewAssetText,
  isOptionalAssetUnavailable,
  loaderAttributesFor,
  markDegradedPreview,
  resolvePreviewAssetUrl,
} from "./agent-preview-resource-policy";

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
export const PREVIEW_SPRITE_CONTAINER_ATTRIBUTE = "data-somic-preview-sprites";
export const PREVIEW_SPRITE_DEGRADED_REASON = "icon_sprite_unavailable";

/**
 * Everything an icon sprite legitimately contains: shapes, the paint servers
 * and filters they reference, declarative SMIL, and the `<symbol>`/`<defs>`
 * wrappers. `script`, `foreignObject`, and every embedding element are absent
 * on purpose — an imported subtree must not be able to run code or open a
 * second document, and dropping them is safe because no icon needs them.
 */
const ALLOWED_SPRITE_ELEMENTS = new Set([
  "animate",
  "animatemotion",
  "animatetransform",
  "circle",
  "clippath",
  "defs",
  "desc",
  "ellipse",
  "feblend",
  "fecolormatrix",
  "fecomponenttransfer",
  "fecomposite",
  "feconvolvematrix",
  "fediffuselighting",
  "fedisplacementmap",
  "fedistantlight",
  "fedropshadow",
  "feflood",
  "fefunca",
  "fefuncb",
  "fefuncg",
  "fefuncr",
  "fegaussianblur",
  "feimage",
  "femerge",
  "femergenode",
  "femorphology",
  "feoffset",
  "fepointlight",
  "fespecularlighting",
  "fespotlight",
  "fetile",
  "feturbulence",
  "filter",
  "g",
  "image",
  "line",
  "lineargradient",
  "marker",
  "mask",
  "mpath",
  "path",
  "pattern",
  "polygon",
  "polyline",
  "radialgradient",
  "rect",
  "set",
  "stop",
  "style",
  "svg",
  "symbol",
  "text",
  "textpath",
  "title",
  "tspan",
  "use",
  "view",
]);

/** Attributes that can carry a `url(#id)` paint/filter reference into a sprite. */
const SPRITE_FRAGMENT_ATTRIBUTES = [
  "clip-path",
  "fill",
  "filter",
  "marker-end",
  "marker-mid",
  "marker-start",
  "mask",
  "stroke",
  "style",
];

interface SpriteUseReference {
  element: Element;
  attribute: string;
  assetUrl: string;
  fragment: string;
}

/**
 * Rewrite every external `<use>` reference in `doc` to a local `#id`, importing
 * the sprites it names. Mutates `doc`; resolves once every sprite has been
 * imported or degraded.
 */
export async function inlineAgentPreviewSvgSprites(
  doc: Document,
  previewUrl: string,
  cfg: AssetInlineConfig,
): Promise<void> {
  const references = collectSpriteReferences(doc, previewUrl, cfg);
  if (references.length === 0) return;

  // Distinct sprite files, fetched once each. `fetchPreviewResource` already
  // de-duplicates by URL, so a page with 40 icons from one sprite claims one
  // asset against the document budget rather than 40.
  const spriteUrls = [...new Set(references.map((reference) => reference.assetUrl))];
  const sprites = new Map<string, Element | null>();
  await Promise.all(
    spriteUrls.map(async (url) => {
      sprites.set(url, await loadSpriteRoot(url, cfg));
    }),
  );

  const imported = new Map<string, Map<string, string>>();
  for (const reference of references) {
    const root = sprites.get(reference.assetUrl) ?? null;
    if (!root) {
      dropUnavailableSpriteReference(doc, reference);
      continue;
    }
    let ids = imported.get(reference.assetUrl);
    if (!ids) {
      ids = importSprite(doc, root, imported.size);
      imported.set(reference.assetUrl, ids);
    }
    const localId = ids.get(reference.fragment);
    if (!localId) {
      dropUnavailableSpriteReference(doc, reference);
      continue;
    }
    reference.element.setAttribute(reference.attribute, `#${localId}`);
  }
}

/**
 * Every `<use>` whose reference names a private project asset. A same-document
 * `#id` reference already works and is left alone; a reference that resolves to
 * nothing is left for `sanitizeNetworkUrlAttributes` to neutralize, exactly as
 * before this module existed.
 */
function collectSpriteReferences(doc: Document, previewUrl: string, cfg: AssetInlineConfig): SpriteUseReference[] {
  const references: SpriteUseReference[] = [];
  for (const element of Array.from(doc.querySelectorAll("svg use"))) {
    for (const attribute of loaderAttributesFor(element)) {
      const raw = element.getAttribute(attribute);
      if (!raw || raw.trim().startsWith("#")) continue;
      const resolved = resolvePreviewAssetUrl(raw, previewUrl, cfg);
      if (!resolved) continue;
      const separator = raw.indexOf("#");
      references.push({
        element,
        attribute,
        assetUrl: withoutFragment(resolved),
        fragment: separator < 0 ? "" : raw.slice(separator + 1),
      });
    }
  }
  return references;
}

/**
 * The fragment identifies the symbol; the file identifies the bytes. Fetching
 * with the fragment attached would key the shared resource cache per icon and
 * spend one budget slot per icon for the same file.
 */
function withoutFragment(url: string): string {
  const separator = url.indexOf("#");
  return separator < 0 ? url : url.slice(0, separator);
}

/**
 * Fetch and parse one sprite. Returns `null` when the sprite is unavailable in
 * a way a page can survive — a 404, a timeout, an exhausted budget, or bytes
 * that are not SVG at all. A malformed or unsafe request path still throws,
 * because that is a statement about the document rather than about one icon.
 */
async function loadSpriteRoot(url: string, cfg: AssetInlineConfig): Promise<Element | null> {
  let source: string;
  try {
    source = await fetchPreviewAssetText(url, cfg, "asset");
  } catch (error) {
    if (!isOptionalAssetUnavailable(error)) throw error;
    return null;
  }
  // Lenient HTML parsing, like every other parse in this pipeline: a sprite
  // with one unclosed tag still yields its symbols, and an HTML error page
  // yields no <svg> and degrades.
  const parsed = new DOMParser().parseFromString(source, "text/html");
  return parsed.querySelector("svg");
}

/**
 * Import one sprite's markup into `doc` behind the allowlist and return the
 * map from the sprite's own ids to the ids they now carry in the document.
 */
function importSprite(doc: Document, root: Element, index: number): Map<string, string> {
  const container = doc.createElementNS(SVG_NAMESPACE, "svg");
  container.setAttribute(PREVIEW_SPRITE_CONTAINER_ATTRIBUTE, "");
  container.setAttribute("aria-hidden", "true");
  container.setAttribute("focusable", "false");
  container.setAttribute("style", "position:absolute;width:0;height:0;overflow:hidden");
  container.innerHTML = root.innerHTML;
  sanitizeSpriteSubtree(container);

  const ids = new Map<string, string>();
  const owned = Array.from(container.querySelectorAll("[id]"));
  // Prefix only when the sprite would shadow an id the page already uses: an
  // unprefixed import keeps every intra-sprite `url(#gradient)` reference
  // working untouched, and shadowing is the only case that needs rewriting.
  const collides = owned.some((element) => {
    const id = element.getAttribute("id");
    return Boolean(id) && Boolean(doc.getElementById(id as string));
  });
  const prefix = collides ? `somic-sprite-${index + 1}-` : "";
  for (const element of owned) {
    const id = element.getAttribute("id");
    if (!id) continue;
    const next = `${prefix}${id}`;
    element.setAttribute("id", next);
    ids.set(id, next);
  }
  if (prefix) rewriteFragmentReferences(container, ids);

  (doc.body ?? doc.documentElement)?.appendChild(container);
  return ids;
}

/**
 * Drop every element the allowlist does not name, every event handler, and
 * every external `<use>` reference inside an imported sprite. Runs against the
 * nodes already inside the target document, so nothing unsanitized is ever
 * observable in the prepared HTML.
 */
function sanitizeSpriteSubtree(container: Element): void {
  for (const element of Array.from(container.querySelectorAll("*"))) {
    const tag = element.tagName.toLowerCase();
    if (!ALLOWED_SPRITE_ELEMENTS.has(tag)) {
      element.remove();
      continue;
    }
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name.toLowerCase();
      if (name.startsWith("on")) element.removeAttribute(attribute.name);
    }
    if (tag !== "use") continue;
    // A nested external `<use>` is the very thing this module exists to avoid
    // handing to the browser, and it cannot be resolved from inside an
    // imported subtree.
    for (const attribute of loaderAttributesFor(element)) {
      const value = element.getAttribute(attribute);
      if (value && !value.trim().startsWith("#")) element.remove();
    }
  }
}

/** Point intra-sprite `#id` and `url(#id)` references at their prefixed ids. */
function rewriteFragmentReferences(container: Element, ids: ReadonlyMap<string, string>): void {
  const rewrite = (value: string): string =>
    value.replace(/#([\w:.-]+)/g, (match, id: string) => {
      const next = ids.get(id);
      return next ? `#${next}` : match;
    });
  for (const element of Array.from(container.querySelectorAll("*"))) {
    for (const attribute of loaderAttributesFor(element)) {
      const value = element.getAttribute(attribute);
      if (value?.trim().startsWith("#")) element.setAttribute(attribute, rewrite(value));
    }
    for (const attribute of SPRITE_FRAGMENT_ATTRIBUTES) {
      const value = element.getAttribute(attribute);
      if (value?.includes("#")) element.setAttribute(attribute, rewrite(value));
    }
  }
  for (const style of Array.from(container.querySelectorAll("style"))) {
    if (style.textContent?.includes("#")) style.textContent = rewrite(style.textContent);
  }
}

/**
 * One icon the preview cannot deliver. The element goes rather than staying as
 * a live private reference, and the document carries the degraded marker so the
 * viewer is told something is missing instead of silently seeing a gap.
 */
function dropUnavailableSpriteReference(doc: Document, reference: SpriteUseReference): void {
  dropPreviewElement(doc, reference.element);
  markDegradedPreview(doc, PREVIEW_SPRITE_DEGRADED_REASON);
}
