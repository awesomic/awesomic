import { loadPreparedAgentPreviewDocument, loadPreparedAgentPreviewHtml } from "../../../lib/agent-preview-assets";
import type { PreparedAgentPreviewDocument } from "../../../lib/agent-preview-lazy-assets";
import { authHeaders, buildFileUrl } from "./renderer-utils";

/**
 * The pair of URLs the preview pipeline needs. Both deliberately remain
 * credential-free: the parent fetch supplies Authorization/cookies, while the
 * iframe receives only inlined bytes and no credentialed base URL.
 */
export function resolvePreviewUrls(
  sessionId: string,
  path: string,
  refreshKey: number,
): { previewUrl: string; assetPreviewUrl: string } {
  const previewUrl = buildFileUrl(sessionId, path, refreshKey);
  return { previewUrl, assetPreviewUrl: previewUrl };
}

export function buildPreviewFetchInit(signal?: AbortSignal): RequestInit {
  return {
    cache: "no-store",
    credentials: "include",
    headers: authHeaders(),
    ...(signal ? { signal } : {}),
  };
}

/**
 * Fetch a session artifact and turn it into a reusable prepared document:
 * inline private assets and workspace fonts into a self-contained document.
 *
 * Shared by the full preview (`HtmlPreview`) and the slide filmstrip thumbnails
 * so the expensive preparation pipeline lives in exactly one place. Callers
 * inject their own runtime after cache lookup because thumbnails and the main
 * preview have different runtime behavior.
 *
 * `options.sourceUrl` overrides only WHERE the HTML body is fetched from (a
 * pinned historical version); assets still resolve against the live,
 * credential-free `assetPreviewUrl`, so a historical document resolves the
 * current session's assets. Defaults to `previewUrl`.
 */
export async function loadPreparedPreviewHtml(
  previewUrl: string,
  assetPreviewUrl: string,
  options: { fetchInit?: RequestInit; sourceUrl?: string } = {},
): Promise<string> {
  const fetchInit = options.fetchInit ?? buildPreviewFetchInit();
  return loadPreparedAgentPreviewHtml(assetPreviewUrl, { sourceUrl: options.sourceUrl ?? previewUrl, fetchInit });
}

/** Full-preview variant that defers private presentation media until srcDoc mounts. */
export async function loadPreparedPreviewDocument(
  previewUrl: string,
  assetPreviewUrl: string,
  options: { fetchInit?: RequestInit; sourceUrl?: string } = {},
): Promise<PreparedAgentPreviewDocument> {
  const fetchInit = options.fetchInit ?? buildPreviewFetchInit();
  return loadPreparedAgentPreviewDocument(assetPreviewUrl, {
    sourceUrl: options.sourceUrl ?? previewUrl,
    fetchInit,
  });
}
