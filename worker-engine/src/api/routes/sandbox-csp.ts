import { singleMimeEssence } from "@/api/routes/files-helpers.ts";

/**
 * The response-header twin of an iframe `sandbox` attribute WITHOUT
 * `allow-same-origin`: whatever the body is, a browser that renders it as a
 * document runs it in an opaque origin, so it can never read Studio's cookies or
 * token, call `/api` as the viewer, or touch the parent frame.
 */
export const ARTIFACT_SANDBOX_CSP = "sandbox allow-scripts; base-uri 'none'; object-src 'none'; form-action 'none'";

/**
 * The ONLY content types Studio serves on its own origin WITHOUT the sandbox.
 *
 * The sandbox is fail-closed: every other value — a missing type, an unknown
 * type, a malformed or comma-joined header, and every HTML/XHTML/SVG/XML/XSLT/
 * feed type — gets it. CSP on a response the browser does not render as a
 * document (an `<img>`, a stylesheet, a font, a `fetch()`) is ignored, so the
 * default costs nothing. Admit a member here only when the sandbox would break
 * its legitimate rendering AND no browser runs script from it with the page's
 * origin.
 *
 * - `application/pdf`: rendered by the browser's built-in viewer, whose PDF
 *   scripting never gets the page origin. Chromium renders it under the sandbox
 *   (checked top-level and in `<object>`), but WebKit — the iOS app — and
 *   Firefox are unchecked and hand PDFs to a plugin-style viewer, so PDF keeps
 *   today's unsandboxed behavior rather than risk a blank preview.
 */
export const SANDBOX_CSP_EXEMPT_MIME_TYPES: ReadonlySet<string> = new Set(["application/pdf"]);

/**
 * The sandbox CSP for a response served on Studio's origin with this
 * `Content-Type`, or `null` only for a member of `SANDBOX_CSP_EXEMPT_MIME_TYPES`.
 * `policy` lets a surface with a different sandbox token set (the runtime
 * preview keeps forms/popups/modals for a running app) share the same
 * fail-closed decision.
 */
export function sandboxCspFor(
  contentType: string | null | undefined,
  policy: string = ARTIFACT_SANDBOX_CSP,
): string | null {
  const essence = singleMimeEssence(contentType);
  return essence !== null && SANDBOX_CSP_EXEMPT_MIME_TYPES.has(essence) ? null : policy;
}

/** The Fetch Metadata request header that names what the response will become. */
export const FETCH_DEST_HEADER = "Sec-Fetch-Dest";
/** `Sec-Fetch-Dest` of a top-level page visit (address bar, link, new tab or window); frames send `iframe`/`frame`. */
export const TOP_LEVEL_DOCUMENT_FETCH_DEST = "document";

/** Exact types, beyond the media families below, that a browser shows in its own viewer. */
const TOP_LEVEL_INERT_MIME_TYPES: ReadonlySet<string> = new Set(["application/pdf", "text/plain"]);
/**
 * Every `image/`, `audio/` and `video/` type opens in the browser's media
 * viewer. SVG is the one image type that is a document (it lays out text,
 * links and script), so it is excluded by name; no audio or video type renders
 * markup.
 */
const TOP_LEVEL_INERT_MIME_FAMILIES = ["image/", "audio/", "video/"] as const;
const SVG_MIME = "image/svg+xml";

/** A top-level page visit, as opposed to a frame, `<img>`, `fetch()`, or a client without Fetch Metadata. */
export function isTopLevelDocumentRequest(req: Request): boolean {
  return req.headers.get(FETCH_DEST_HEADER)?.toLowerCase() === TOP_LEVEL_DOCUMENT_FETCH_DEST;
}

/** True only for ONE well-formed type the browser shows in its own viewer; everything else fails closed. */
export function rendersInertAsTopLevelPage(contentType: string | null | undefined): boolean {
  const essence = singleMimeEssence(contentType);
  if (essence === null || essence === SVG_MIME) return false;
  return (
    TOP_LEVEL_INERT_MIME_TYPES.has(essence) ||
    TOP_LEVEL_INERT_MIME_FAMILIES.some((family) => essence.startsWith(family))
  );
}

/**
 * The sandbox keeps user bytes out of Studio's origin, but a page visited
 * directly still shows Studio's domain in the address bar, so a shared fake
 * "sign in to Studio" page there reads as the real one. A top-level visit to
 * anything but an inert media type is therefore answered as a download; frames,
 * `<img>` and `fetch()` — every in-app preview — keep the inline bytes. `Vary`
 * stops a cache from replaying one answer for the other.
 */
export function topLevelPageHeaders(req: Request, contentType: string | null | undefined): Record<string, string> {
  const download = isTopLevelDocumentRequest(req) && !rendersInertAsTopLevelPage(contentType);
  return { Vary: FETCH_DEST_HEADER, ...(download ? { "Content-Disposition": "attachment" } : {}) };
}

/**
 * `nosniff`, the fail-closed sandbox CSP and the top-level page rule, as a
 * plain header record to spread into a `Response` that serves agent-, tenant-,
 * import- or user-controlled bytes on Studio's origin. A route that names its
 * own `Content-Disposition` (a download with a filename) spreads this first so
 * its value wins.
 */
export function sandboxedResponseHeaders(contentType: string | null | undefined, req: Request): Record<string, string> {
  const csp = sandboxCspFor(contentType);
  return {
    "X-Content-Type-Options": "nosniff",
    ...(csp ? { "Content-Security-Policy": csp } : {}),
    ...topLevelPageHeaders(req, contentType),
  };
}
