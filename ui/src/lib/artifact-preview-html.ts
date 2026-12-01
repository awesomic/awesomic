import { ARTIFACT_MEASURE_INTERVALS_MS, PREVIEW_HEIGHT_MESSAGE_TYPE } from "./preview-constants";
import { PREVIEW_LINK_RELAY_SOURCE } from "./preview-link-relay";

export interface BuildArtifactPreviewSrcDocOptions {
  // Inject the ResizeObserver + postMessage height reporter. Only the
  // auto-sizing GeneratedArtifactPreview consumer reads
  // `somic:artifact-preview-height`; fixed-scale Recents cards/rows ignore it,
  // so default OFF to avoid running the script (ResizeObserver + 4 setTimeouts)
  // in every preview iframe.
  heightReporter?: boolean;
  // Interactive previews run the generated page's own scripts (default).
  // Fixed-scale card/row thumbnails pass `false`: a thumbnail never needs JS,
  // and blocking scripts + neutralizing continuously-running CSS effects keeps
  // each live preview from pinning the GPU (Recents mounts hundreds at once).
  interactive?: boolean;
}

// Static-thumbnail neutralizer: block the page's own animation/blur so a tiny,
// off-focus preview costs one paint instead of continuous GPU compositing.
// Appended last so it wins the cascade. `opacity:1` on html/body defends
// against whole-page fade-in kept invisible once its animation is disabled.
const STATIC_PREVIEW_NEUTRALIZER_STYLE =
  "*,*::before,*::after{animation:none!important;-webkit-animation:none!important;" +
  "transition:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important}" +
  "html,body{opacity:1!important}";

export function buildArtifactPreviewSrcDoc(
  html: string,
  _url: string,
  { heightReporter = false, interactive = true }: BuildArtifactPreviewSrcDocOptions = {},
): string {
  if (typeof DOMParser === "undefined") throw new Error("preview_dom_parser_unavailable");
  const parentOrigin = typeof window !== "undefined" ? (window.location?.origin ?? "") : "";
  const assetSource = parentOrigin ? escapeAttribute(parentOrigin) : "'self'";
  const scriptSrc = interactive ? `${assetSource} 'unsafe-inline' 'unsafe-eval'` : "'none'";
  const csp =
    "default-src 'none'; " +
    `img-src ${assetSource} data: blob:; ` +
    // Generated landing pages almost always load Google Fonts (CSS from
    // fonts.googleapis.com, font files from fonts.gstatic.com). Without these
    // the srcDoc preview falls back to system fonts and self-verification
    // screenshots judge the wrong typography. Scoped to the preview iframe only.
    `style-src ${assetSource} https://fonts.googleapis.com 'unsafe-inline'; ` +
    `script-src ${scriptSrc}; ` +
    // `blob:` admits the fonts and media the lazy-asset bootstrap mints inside
    // the frame from bytes the parent already fetched and allowlisted.
    `font-src ${assetSource} https://fonts.gstatic.com data: blob:; ` +
    `media-src ${assetSource} blob:; ` +
    "connect-src 'none'; " +
    "form-action 'none';";
  const doc = new DOMParser().parseFromString(html, "text/html");
  const head = doc.head ?? doc.documentElement.appendChild(doc.createElement("head"));
  const meta = doc.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = csp;
  head.insertBefore(meta, head.firstChild);
  if (heightReporter) {
    const reporter = doc.createElement("script");
    reporter.textContent = buildHeightReporterScript(parentOrigin);
    head.insertBefore(reporter, meta.nextSibling);
  }
  if (interactive) {
    const linkRelay = doc.createElement("script");
    linkRelay.textContent = PREVIEW_LINK_RELAY_SOURCE;
    (doc.body ?? doc.documentElement).appendChild(linkRelay);
  }
  if (!interactive) {
    const neutralizer = doc.createElement("style");
    neutralizer.textContent = STATIC_PREVIEW_NEUTRALIZER_STYLE;
    (doc.body ?? doc.documentElement).appendChild(neutralizer);
  }
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

export function buildArtifactPreviewFetchInit(token: string | null): RequestInit {
  if (!token) return { credentials: "include" };
  return { credentials: "include", headers: { Authorization: `Bearer ${token}` } };
}

function escapeAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function buildHeightReporterScript(parentOrigin: string): string {
  const targetOrigin = parentOrigin || "*";
  return `
(() => {
  const targetOrigin = ${JSON.stringify(targetOrigin)};
  const report = () => {
    const body = document.body;
    const root = document.documentElement;
    const height = Math.max(
      body?.scrollHeight ?? 0,
      body?.offsetHeight ?? 0,
      root?.clientHeight ?? 0,
      root?.scrollHeight ?? 0,
      root?.offsetHeight ?? 0
    );
    if (height > 0) {
      window.parent.postMessage({ type: ${JSON.stringify(PREVIEW_HEIGHT_MESSAGE_TYPE)}, height }, targetOrigin);
    }
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", report, { once: true });
  }
  window.addEventListener("load", report);
  if ("ResizeObserver" in window) {
    const observe = () => {
      const observer = new ResizeObserver(report);
      if (document.documentElement) observer.observe(document.documentElement);
      if (document.body) observer.observe(document.body);
      report();
    };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", observe, { once: true });
    else observe();
  }
  ${JSON.stringify(ARTIFACT_MEASURE_INTERVALS_MS)}.forEach((ms) => window.setTimeout(report, ms));
})();
`;
}
