import {
  type LazyPreviewAssetDefinition,
  type LazyPreviewAssetKind,
  lazyPreviewAssetBootstrapScript,
  PREVIEW_LAZY_ASSET_ATTRIBUTE_PREFIX,
  type PreparedAgentPreviewDocument,
} from "./agent-preview-lazy-assets";
import {
  collectUsedBareModuleSpecifiers,
  inlineAgentPreviewImportMaps,
  inlineModuleDependencies,
  parseAgentPreviewImportMaps,
} from "./agent-preview-modules";
import {
  type AgentPreviewAssetPreparationResult,
  AgentPreviewAssetUnavailableError,
  type AssetInlineConfig,
  applyBudgetDegradations,
  asPreviewError,
  assertNoParentCredentialInPreparedHtml,
  buildAssetInlineConfig,
  dropPreviewElement,
  escapeScriptRawText,
  escapeStyleRawText,
  fetchOptionalPreviewAssetDataUrl,
  fetchPreviewAssetText,
  fetchRequiredPreviewAssetDataUrl,
  finalizePreparedHtml,
  findPreviewSiteRoot,
  type InlineAgentPreviewImageAssetsOptions,
  isOptionalAssetUnavailable,
  isRequiredPrivateReference,
  isTransientAssetFailure,
  loaderAttributesFor,
  markDegradedPreview,
  PREVIEW_RESOURCE_BUDGET as PREVIEW_RESOURCE_LIMITS,
  type PreviewBudgetState,
  parseSrcSet,
  resolvePreviewAssetUrl,
  retryPreviewAssetText,
  SAFE_EMBED_URL,
  sanitizeNetworkUrlAttributes,
  sanitizePreviewRequestUrl,
  sanitizeUrlValue,
  serializeAndRevalidate,
  workspaceFontSheetUrl,
} from "./agent-preview-resource-policy";
import { containsJavaScriptModuleLoadSyntax, scanCssReferences } from "./agent-preview-source-parsers";
import { inlineAgentPreviewSvgSprites } from "./agent-preview-svg-sprites";
import { markPreviewDocumentLinks } from "./preview-link-relay";

export type {
  AgentPreviewAssetFetcher,
  AgentPreviewAssetPreparationResult,
  AgentPreviewAssetUnavailableReason,
  InlineAgentPreviewImageAssetsOptions,
  PreviewResourceBudget,
} from "./agent-preview-resource-policy";

export {
  AgentPreviewAssetUnavailableError,
  buildViewerPreviewFetchInit,
  isStudioCredentialParameter,
  PREVIEW_ASSET_FETCH_TIMEOUT_MS,
  PREVIEW_ASSET_MAX_INLINE_BYTES,
  PREVIEW_LAZY_ASSET_FETCH_TIMEOUT_MS,
  PREVIEW_LAZY_ASSET_MAX_BYTES,
  PREVIEW_LAZY_ASSET_MAX_CONCURRENT_FETCHES,
  PREVIEW_LAZY_ASSET_MAX_TOTAL_BYTES,
  PREVIEW_RESOURCE_BUDGET,
  previewUnavailableMessage,
} from "./agent-preview-resource-policy";
export { collectCssFontUrlReferences, replaceCssUrlReferences } from "./agent-preview-source-parsers";

// Marks a `<style>` the stylesheet pass already inlined against its own URL, so
// the page-CSS pass leaves it alone: re-reading it would resolve its lazy
// `somic-lazy-asset:` placeholders as page URLs and blank them to about:blank.
const PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE = "data-somic-preview-asset-url";

interface LazyPreviewAssetCollector {
  readonly assets: Map<string, LazyPreviewAssetDefinition>;
  /** The manifest ID, or null once the manifest is full and the reference degrades. */
  register(url: string, kind: LazyPreviewAssetKind): string | null;
}

/** Fetches root HTML and all private dependencies through the parent only. */
export async function loadPreparedAgentPreviewHtml(
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions & { sourceUrl?: string } = {},
): Promise<string> {
  return (await loadPreparedAgentPreviewDocumentInternal(previewUrl, options, false)).html;
}

/** Fetches one preview text file through the same URL, auth, deadline, and byte-budget boundary as root HTML. */
export async function loadBoundedAgentPreviewText(
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions & { sourceUrl?: string } = {},
): Promise<string> {
  const cfg = buildAssetInlineConfig(options);
  try {
    const rootUrl = sanitizePreviewRequestUrl(options.sourceUrl ?? previewUrl, previewUrl);
    return await fetchPreviewAssetText(rootUrl, cfg, "html");
  } finally {
    cfg.budget.dispose();
  }
}

export async function loadPreparedAgentPreviewDocument(
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions & { sourceUrl?: string } = {},
): Promise<PreparedAgentPreviewDocument> {
  return loadPreparedAgentPreviewDocumentInternal(previewUrl, options, true);
}

async function loadPreparedAgentPreviewDocumentInternal(
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions & { sourceUrl?: string },
  lazyMedia: boolean,
): Promise<PreparedAgentPreviewDocument> {
  // A DOM parse/serialize pass is the security boundary for generated HTML.
  // Returning the fetched bytes when it is unavailable would hand the iframe
  // private URLs verbatim, so this intentionally fails closed.
  if (typeof DOMParser === "undefined") throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
  const cfg = buildAssetInlineConfig(options);
  const documentNonce = createPreviewDocumentNonce();
  const lazyAssets = createLazyPreviewAssetCollector(cfg.budget);
  try {
    const rootUrl = sanitizePreviewRequestUrl(options.sourceUrl ?? previewUrl, previewUrl);
    const raw = await fetchPreviewAssetText(rootUrl, cfg, "html");
    if (!isPreparedPreviewHtmlRoot(raw)) throw new AgentPreviewAssetUnavailableError("unsupported_dependency");
    const prepared = await prepareAgentPreviewAssetsInternal(
      raw,
      previewUrl,
      { ...options, resourceBudget: cfg.budget.limits },
      cfg.budget,
      lazyMedia ? lazyAssets : undefined,
    );
    if (prepared.status === "unavailable") throw prepared.error;
    const withFonts = await injectAgentPreviewWorkspaceFonts(
      prepared.html,
      previewUrl,
      { ...options, resourceBudget: cfg.budget.limits },
      cfg.budget,
    );
    const html = lazyMedia
      ? injectLazyPreviewAssetBootstrap(withFonts, previewUrl, cfg, documentNonce)
      : finalizePreparedHtml(withFonts, previewUrl, cfg);
    return { html, documentNonce, lazyAssets: lazyAssets.assets, documentUrl: previewUrl, source: raw };
  } finally {
    cfg.budget.dispose();
  }
}

function createPreviewDocumentNonce(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isPreparedPreviewHtmlRoot(value: string): boolean {
  const trimmed = value.trimStart();
  // Reject blank/auth-error payloads while retaining useful HTML fragments.
  // DOMParser safely supplies the missing document shell for fragments emitted
  // by older generators.
  if (!trimmed || trimmed.startsWith("{") || trimmed.startsWith("[")) return false;
  return /^(?:<!doctype\s+html|<[a-z][\s\S]*>)/i.test(trimmed);
}

function createLazyPreviewAssetCollector(budget: PreviewBudgetState): LazyPreviewAssetCollector {
  const assets = new Map<string, LazyPreviewAssetDefinition>();
  const idsByAsset = new Map<string, string>();
  return {
    assets,
    register(url, kind) {
      const key = `${kind}:${url}`;
      const existing = idsByAsset.get(key);
      if (existing) return existing;
      // Past the bound one more reference degrades, exactly as the eager path
      // does, instead of failing a page whose other media still fit.
      if (assets.size >= PREVIEW_RESOURCE_LIMITS.maxAssetCount) {
        budget.recordDegradation("resource_budget_exhausted");
        return null;
      }
      const id = `asset-${assets.size + 1}`;
      idsByAsset.set(key, id);
      assets.set(id, { url, kind });
      return id;
    },
  };
}

function injectLazyPreviewAssetBootstrap(
  html: string,
  previewUrl: string,
  cfg: AssetInlineConfig,
  documentNonce: string,
): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = doc.createElement("script");
  script.setAttribute("data-somic-preview-lazy-bootstrap", "");
  script.textContent = escapeScriptRawText(lazyPreviewAssetBootstrapScript(documentNonce));
  const head = doc.head ?? doc.documentElement;
  if (!head) throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
  head.insertBefore(script, head.firstChild);
  return serializeAndRevalidate(doc, previewUrl, cfg);
}

export async function prepareAgentPreviewAssets(
  html: string,
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions = {},
  existingBudget?: PreviewBudgetState,
): Promise<AgentPreviewAssetPreparationResult> {
  return prepareAgentPreviewAssetsInternal(html, previewUrl, options, existingBudget);
}

async function prepareAgentPreviewAssetsInternal(
  html: string,
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions = {},
  existingBudget?: PreviewBudgetState,
  lazyAssets?: LazyPreviewAssetCollector,
): Promise<AgentPreviewAssetPreparationResult> {
  if (typeof DOMParser === "undefined")
    return { status: "unavailable", error: new AgentPreviewAssetUnavailableError("malformed_or_unsafe") };
  try {
    const cfg = buildAssetInlineConfig(options, existingBudget);
    cfg.budget.checkHtmlBytes(new TextEncoder().encode(html).byteLength);
    assertNoParentCredentialInPreparedHtml(html, cfg.fetchInit);
    const doc = new DOMParser().parseFromString(html, "text/html");
    for (const base of Array.from(doc.querySelectorAll("base"))) base.remove();
    // Before the URL pass empties their `href`, so the frame can still relay which file a link names.
    markPreviewDocumentLinks(doc);
    await inlineAgentPreviewScripts(doc, previewUrl, cfg);
    // After the scripts on purpose: the site root serves a built page's styles
    // and images, while a root-path script stays unloaded as it always was. A
    // script the preview cannot carry fails the whole page, so a site's own
    // chunks must never become required by this lookup.
    const siteRoot = await findPreviewSiteRoot(doc, previewUrl, cfg);
    if (siteRoot) cfg.siteRoot = siteRoot;
    // Ahead of the stylesheet/CSS/asset passes on purpose: an imported sprite's
    // own `<image href>`, `<style>` and `style` references must go through them
    // rather than surviving as live network references.
    await inlineAgentPreviewSvgSprites(doc, previewUrl, cfg);
    // Only the stylesheet pass may set this marker; page or sprite markup carrying
    // it would skip CSS inlining. Strip it after sprites are imported, not before.
    for (const element of Array.from(doc.querySelectorAll(`[${PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE}]`))) {
      element.removeAttribute(PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE);
    }
    await inlineAgentPreviewStylesheets(doc, previewUrl, cfg, lazyAssets);
    await inlineAgentPreviewCss(doc, previewUrl, cfg, lazyAssets);
    // Fetch active dependencies before presentation-only media. If the shared
    // deadline or byte budget is exhausted by a large image/video graph, the
    // visual references degrade to about:blank without blanking safe HTML.
    await inlineAgentPreviewElementAssets(doc, previewUrl, cfg, lazyAssets);
    applyBudgetDegradations(doc, cfg.budget);
    doc.querySelectorAll(`[${PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE}], [data-somic-preview-asset]`).forEach((element) => {
      element.removeAttribute(PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE);
      element.removeAttribute("data-somic-preview-asset");
    });
    sanitizeNetworkUrlAttributes(doc, previewUrl);
    return { status: "ready", html: serializeAndRevalidate(doc, previewUrl, cfg) };
  } catch (error) {
    return { status: "unavailable", error: asPreviewError(error) };
  }
}

export async function inlineAgentPreviewAssets(
  html: string,
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions = {},
): Promise<string> {
  const result = await prepareAgentPreviewAssets(html, previewUrl, options);
  if (result.status === "unavailable") throw result.error;
  return result.html;
}

export const inlineAgentPreviewImageAssets = inlineAgentPreviewAssets;

/** Workspace fonts are optional: an unsafe font sheet is omitted as a unit. */
export async function injectAgentPreviewWorkspaceFonts(
  html: string,
  previewUrl: string,
  options: InlineAgentPreviewImageAssetsOptions = {},
  existingBudget?: PreviewBudgetState,
): Promise<string> {
  if (typeof DOMParser === "undefined") throw new AgentPreviewAssetUnavailableError("malformed_or_unsafe");
  const sheetUrl = workspaceFontSheetUrl(previewUrl);
  if (!sheetUrl) return html;
  const cfg = buildAssetInlineConfig(options, existingBudget);
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    if (doc.querySelector("style[data-somic-fonts]")) return html;
    const css = await fetchPreviewAssetText(sheetUrl, cfg, "asset");
    const head = doc.head ?? doc.documentElement;
    if (!head) return html;
    const style = doc.createElement("style");
    style.setAttribute("data-somic-fonts", "");
    style.textContent = await inlineCssReferences(css, sheetUrl, cfg);
    head.insertBefore(style, head.firstChild);
    return serializeAndRevalidate(doc, previewUrl, cfg);
  } catch {
    return html;
  } finally {
    if (!existingBudget) cfg.budget.dispose();
  }
}

/**
 * Fetch a stylesheet, retrying once on a transient failure only. A stylesheet is
 * not an optional asset: losing it renders the document as unstyled default
 * block flow, and a deck's slides all share one sheet — linked or `@import`ed —
 * so a single transient miss strips every slide at once.
 */
async function fetchStylesheetText(url: string, cfg: AssetInlineConfig): Promise<string> {
  try {
    return await fetchPreviewAssetText(url, cfg, "asset");
  } catch (error) {
    if (!isTransientAssetFailure(error)) throw error;
    return await retryPreviewAssetText(url, cfg);
  }
}

async function inlineAgentPreviewStylesheets(
  doc: Document,
  previewUrl: string,
  cfg: AssetInlineConfig,
  lazyAssets?: LazyPreviewAssetCollector,
): Promise<void> {
  const links = Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]'));
  await Promise.all(
    links.map(async (link) => {
      const reference = link.getAttribute("href");
      const assetUrl = resolvePreviewAssetUrl(reference, previewUrl, cfg);
      if (!assetUrl) {
        // Unmatched by the resolver degrades exactly like the 404 below: the
        // link goes, the rest of the document still renders.
        if (isRequiredPrivateReference(reference, previewUrl)) {
          markDegradedPreview(doc, "stylesheet_unavailable");
          dropPreviewElement(doc, link);
        }
        return;
      }
      try {
        const css = await fetchStylesheetText(assetUrl, cfg);
        const style = doc.createElement("style");
        style.setAttribute(PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE, assetUrl);
        if (link.media) style.media = link.media;
        style.textContent = await inlineCssReferences(css, assetUrl, cfg, new Set(), lazyAssets);
        link.replaceWith(style);
      } catch (error) {
        if (!isOptionalAssetUnavailable(error)) throw error;
        markDegradedPreview(doc, "stylesheet_unavailable");
        link.remove();
      }
    }),
  );
}

/**
 * A script whose reference the preview cannot EXPRESS is removed. A script that
 * merely failed in transport — timeout, network, 404, exhausted budget — still
 * fails the document closed: that is what the preview's Retry is for, and a
 * silently script-less page can look finished while doing nothing.
 *
 * Removal, never leaving the element in place: a srcdoc iframe inherits the
 * parent document's base URL, so a surviving relative `import("./x.js")` would
 * resolve against the Studio origin and be requested with the viewer's cookies.
 * Removal keeps the guarantee that such code never runs; what changes is that
 * the rest of the document still renders, which is also what a browser does
 * with a script it cannot load.
 */
function dropUnsupportedScript(doc: Document, script: HTMLScriptElement): void {
  dropPreviewElement(doc, script);
  markDegradedPreview(doc, "script_unavailable");
}

async function inlineAgentPreviewScripts(doc: Document, previewUrl: string, cfg: AssetInlineConfig): Promise<void> {
  const scripts = Array.from(doc.querySelectorAll<HTMLScriptElement>("script"));
  const importMaps = parseAgentPreviewImportMaps(scripts);
  const bareSpecifiers = await collectUsedBareModuleSpecifiers(scripts, previewUrl, cfg, importMaps);
  await inlineAgentPreviewImportMaps(importMaps, previewUrl, cfg, bareSpecifiers);
  await Promise.all(
    scripts.map(async (script) => {
      const type = script.getAttribute("type")?.trim().toLowerCase() ?? "";
      if (type === "importmap") return;
      const source = script.getAttribute("src");
      if (type === "module") {
        const moduleUrl = source ? resolvePreviewAssetUrl(source, previewUrl, cfg) : previewUrl;
        if (!moduleUrl) {
          if (!source || isRequiredPrivateReference(source, previewUrl)) dropUnsupportedScript(doc, script);
          return;
        }
        const text = source ? await fetchPreviewAssetText(moduleUrl, cfg, "asset") : (script.textContent ?? "");
        script.removeAttribute("src");
        script.textContent = escapeScriptRawText(await inlineModuleDependencies(text, moduleUrl, cfg));
        return;
      }
      if (!source) {
        if (containsJavaScriptModuleLoadSyntax(script.textContent ?? "")) dropUnsupportedScript(doc, script);
        else script.textContent = escapeScriptRawText(script.textContent ?? "");
        return;
      }
      const assetUrl = resolvePreviewAssetUrl(source, previewUrl, cfg);
      if (!assetUrl) {
        if (isRequiredPrivateReference(source, previewUrl)) dropUnsupportedScript(doc, script);
        return;
      }
      const text = await fetchPreviewAssetText(assetUrl, cfg, "asset");
      if (containsJavaScriptModuleLoadSyntax(text)) {
        dropUnsupportedScript(doc, script);
        return;
      }
      script.removeAttribute("src");
      script.textContent = escapeScriptRawText(text);
    }),
  );
}

/** The `imports` tables of the document, in declaration order. */

/** The import-map target of one bare specifier: an exact key, else the longest prefix key. */

async function inlineAgentPreviewElementAssets(
  doc: Document,
  previewUrl: string,
  cfg: AssetInlineConfig,
  lazyAssets?: LazyPreviewAssetCollector,
): Promise<void> {
  const selectors = [
    "img[src]",
    "source[src]",
    "video[src]",
    "audio[src]",
    "track[src]",
    "video[poster]",
    "input[type='image'][src]",
    "svg image[href]",
    "svg image[xlink\\:href]",
    "svg feImage[href]",
    "svg feImage[xlink\\:href]",
  ].join(", ");
  const elements = Array.from(doc.querySelectorAll<HTMLElement>(selectors));
  await Promise.all(
    elements.map(async (element) => {
      for (const attribute of loaderAttributesFor(element)) {
        const assetUrl = resolvePreviewAssetUrl(element.getAttribute(attribute), previewUrl, cfg);
        if (assetUrl) {
          if (lazyAssets) {
            const id = lazyAssets.register(assetUrl, lazyAssetKindFor(element, attribute));
            if (id) {
              element.setAttribute(`${PREVIEW_LAZY_ASSET_ATTRIBUTE_PREFIX}${attribute}`, id);
              element.removeAttribute(attribute);
            } else {
              element.setAttribute(attribute, SAFE_EMBED_URL);
            }
            continue;
          }
          try {
            const inlined = await fetchOptionalPreviewAssetDataUrl(assetUrl, cfg);
            if (!inlined) {
              markDegradedPreview(doc, "resource_budget_exhausted");
              element.setAttribute(attribute, SAFE_EMBED_URL);
              continue;
            }
            element.setAttribute(attribute, inlined);
          } catch (error) {
            if (!isOptionalAssetUnavailable(error)) throw error;
            markDegradedPreview(doc, "media_unavailable");
            element.setAttribute(attribute, SAFE_EMBED_URL);
          }
        } else if (isRequiredPrivateReference(element.getAttribute(attribute), previewUrl)) {
          // Unmatched by the resolver degrades like the 404 path above: this one
          // asset is neutralized, the document still renders.
          markDegradedPreview(doc, "media_unavailable");
          element.setAttribute(attribute, SAFE_EMBED_URL);
        }
      }
    }),
  );
  const srcsetElements = Array.from(doc.querySelectorAll<HTMLElement>("img[srcset], source[srcset]"));
  await Promise.all(
    srcsetElements.map(async (element) => {
      if (lazyAssets) {
        const candidates = parseSrcSet(element.getAttribute("srcset"));
        const manifest = candidates.map(({ reference, descriptor }) => {
          const assetUrl = resolvePreviewAssetUrl(reference, previewUrl, cfg);
          if (!assetUrl && isRequiredPrivateReference(reference, previewUrl))
            markDegradedPreview(doc, "media_unavailable");
          const id = assetUrl ? lazyAssets.register(assetUrl, "image") : null;
          if (id) return { id, descriptor };
          return {
            reference: assetUrl ? SAFE_EMBED_URL : sanitizeUrlValue(reference, SAFE_EMBED_URL, previewUrl, false),
            descriptor,
          };
        });
        element.setAttribute("data-somic-preview-lazy-srcset", JSON.stringify(manifest));
        element.removeAttribute("srcset");
        return;
      }
      element.setAttribute(
        "srcset",
        await inlineAgentPreviewSrcSet(element.getAttribute("srcset"), previewUrl, cfg, doc),
      );
    }),
  );
  const svgPresentationAttributes = [
    "fill",
    "stroke",
    "filter",
    "clip-path",
    "mask",
    "marker-start",
    "marker-mid",
    "marker-end",
  ];
  for (const element of Array.from(doc.querySelectorAll<HTMLElement>("svg *"))) {
    for (const attribute of svgPresentationAttributes) {
      const value = element.getAttribute(attribute);
      if (value?.toLowerCase().includes("url"))
        element.setAttribute(attribute, await inlineCssReferences(value, previewUrl, cfg, new Set(), lazyAssets));
    }
  }
}

function lazyAssetKindFor(element: Element, attribute: string): LazyPreviewAssetKind {
  if (attribute === "poster") return "image";
  const tag = element.tagName.toLowerCase();
  if (tag === "img" || tag === "image" || tag === "feimage" || tag === "input") return "image";
  if (tag === "source" && element.parentElement?.tagName.toLowerCase() === "picture") return "image";
  return "media";
}

async function inlineAgentPreviewSrcSet(
  value: string | null,
  previewUrl: string,
  cfg: AssetInlineConfig,
  doc: Document,
): Promise<string> {
  const candidates = parseSrcSet(value);
  return (
    await Promise.all(
      candidates.map(async ({ reference, descriptor }) => {
        const assetUrl = resolvePreviewAssetUrl(reference, previewUrl, cfg);
        if (!assetUrl && isRequiredPrivateReference(reference, previewUrl))
          markDegradedPreview(doc, "media_unavailable");
        let next = sanitizeUrlValue(reference, SAFE_EMBED_URL, previewUrl, false);
        if (assetUrl) {
          try {
            const inlined = await fetchOptionalPreviewAssetDataUrl(assetUrl, cfg);
            if (inlined) next = inlined;
            else {
              markDegradedPreview(doc, "resource_budget_exhausted");
              next = SAFE_EMBED_URL;
            }
          } catch (error) {
            if (!isOptionalAssetUnavailable(error)) throw error;
            markDegradedPreview(doc, "media_unavailable");
            next = SAFE_EMBED_URL;
          }
        }
        return descriptor ? `${next} ${descriptor}` : next;
      }),
    )
  ).join(", ");
}

async function inlineAgentPreviewCss(
  doc: Document,
  previewUrl: string,
  cfg: AssetInlineConfig,
  lazyAssets?: LazyPreviewAssetCollector,
): Promise<void> {
  await Promise.all(
    Array.from(doc.querySelectorAll<HTMLStyleElement>(`style:not([${PREVIEW_STYLESHEET_SOURCE_ATTRIBUTE}])`)).map(
      async (style) => {
        style.textContent = await inlineCssReferences(style.textContent ?? "", previewUrl, cfg, new Set(), lazyAssets);
      },
    ),
  );
  await Promise.all(
    Array.from(doc.querySelectorAll<HTMLElement>("[style]")).map(async (element) => {
      element.setAttribute(
        "style",
        await inlineCssReferences(element.getAttribute("style") ?? "", previewUrl, cfg, new Set(), lazyAssets),
      );
    }),
  );
}

async function inlineCssReferences(
  css: string,
  baseUrl: string,
  cfg: AssetInlineConfig,
  ancestry: ReadonlySet<string> = new Set(),
  lazyAssets?: LazyPreviewAssetCollector,
): Promise<string> {
  const normalizedBase = sanitizePreviewRequestUrl(baseUrl, baseUrl);
  // An @import cycle drops the repeated sheet, which is what a browser does,
  // instead of blanking the document.
  if (ancestry.has(normalizedBase)) {
    cfg.budget.recordDegradation("stylesheet_unavailable");
    return "";
  }
  const nextAncestry = new Set(ancestry);
  nextAncestry.add(normalizedBase);
  const refs = scanCssReferences(css);
  const chunks: string[] = [];
  let cursor = 0;
  for (const reference of refs) {
    chunks.push(css.slice(cursor, reference.start));
    // A fragment-only reference points inside this very document: an SVG
    // gradient, filter, clip-path, or mask. Resolving it against the page URL
    // makes it look like a private asset, and `url(#grad)` comes back as a data
    // URL of the page itself — so it is carried through exactly as written.
    if (reference.value.trim().startsWith("#")) {
      chunks.push(css.slice(reference.start, reference.end));
      cursor = reference.end;
      continue;
    }
    const assetUrl = resolvePreviewAssetUrl(reference.value, baseUrl, cfg);
    if (reference.kind === "import") {
      if (assetUrl)
        try {
          chunks.push(
            await inlineCssReferences(
              await fetchStylesheetText(assetUrl, cfg),
              assetUrl,
              cfg,
              nextAncestry,
              lazyAssets,
            ),
          );
        } catch (error) {
          if (!isOptionalAssetUnavailable(error)) throw error;
          chunks.push("");
        }
      else if (isRequiredPrivateReference(reference.value, baseUrl)) {
        cfg.budget.recordDegradation("stylesheet_unavailable");
        chunks.push("");
      } else {
        const safe = sanitizeUrlValue(reference.value, "", baseUrl, false);
        chunks.push(safe ? `@import url("${safe}");` : "");
      }
    } else if (assetUrl && lazyAssets) {
      const id = lazyAssets.register(assetUrl, "style");
      chunks.push(id ? `url("somic-lazy-asset:${id}")` : `url("${SAFE_EMBED_URL}")`);
    } else if (assetUrl) {
      try {
        chunks.push(`url("${await fetchRequiredPreviewAssetDataUrl(assetUrl, cfg)}")`);
      } catch (error) {
        if (!isOptionalAssetUnavailable(error)) throw error;
        chunks.push(`url("${SAFE_EMBED_URL}")`);
      }
    } else {
      if (isRequiredPrivateReference(reference.value, baseUrl)) cfg.budget.recordDegradation("media_unavailable");
      chunks.push(`url("${sanitizeUrlValue(reference.value, SAFE_EMBED_URL, baseUrl, false)}")`);
    }
    cursor = reference.end;
  }
  chunks.push(css.slice(cursor));
  return escapeStyleRawText(chunks.join(""));
}
