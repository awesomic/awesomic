/**
 * Web grab URL extractor — Fix-D commit 20.
 *
 * Surfaces the `payload.captured_url` of every `web_grab` import row to the
 * researcher's MANDATORY FIRST ACTION block, so any attached `web_grab`
 * URL is browsed via `browse_url(url, save_dir: "../reference")` the same
 * way URLs in the brief are. The reference artifacts (screenshot,
 * design tokens, section manifest, clone HTML) land under
 * `<run>/reference/{domain}-*` — the same surface `pushUiDesignerReferenceBlock`
 * already consumes.
 *
 * `_upstream.imports` is shaped by `step-supervisor.flattenContext`. We only
 * read fields we need (type + payload.captured_url) and tolerate missing /
 * malformed entries — defence-in-depth, since this runs inside prompt
 * assembly where a throw silently fails the run.
 *
 * AGENTS.md § Large-file rule: pure helper, registered in helpers-registry.
 */

const URL_TRAILING_PUNCT = /[.,;:!?)]+$/;

interface UpstreamLike {
  imports?: unknown;
}

/**
 * Pull `https?://...` URLs out of `_upstream.imports[]` for any row whose
 * `type === "web_grab"`. Strips trailing punctuation (matches the brief
 * URL-match path) and dedupes the input shape — but the caller still
 * dedupes the merged URL set, so any near-duplicates are fine to emit.
 */
export function extractWebGrabImportUrls(upstream: unknown): string[] {
  if (!upstream || typeof upstream !== "object") return [];
  const importsRaw = (upstream as UpstreamLike).imports;
  if (!Array.isArray(importsRaw)) return [];

  const urls: string[] = [];
  for (const entry of importsRaw) {
    if (!entry || typeof entry !== "object") continue;
    const row = entry as Record<string, unknown>;
    if (row.type !== "web_grab") continue;
    const payload = row.payload;
    if (!payload || typeof payload !== "object") continue;
    const url = (payload as Record<string, unknown>).captured_url;
    if (typeof url !== "string") continue;
    const cleaned = url.replace(URL_TRAILING_PUNCT, "").trim();
    if (cleaned.length === 0) continue;
    urls.push(cleaned);
  }
  return urls;
}
