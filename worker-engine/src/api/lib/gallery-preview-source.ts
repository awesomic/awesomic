const SHARE_AGENT_PREVIEW_PATH = /^\/share\/agent\/([^/]+)\/preview\/?$/;
const PARSE_BASE_ORIGIN = "https://studio.awesomic.com";

/** Parse a v2 share-preview URL into the owning session and entry file. */
export function parseAgentPreviewUrl(rawUrl: string | null | undefined): { sessionId: string; file: string } | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed, PARSE_BASE_ORIGIN);
  } catch {
    return null;
  }
  const match = parsed.pathname.match(SHARE_AGENT_PREVIEW_PATH);
  const sessionId = match?.[1] ? decodeURIComponent(match[1]).trim() : "";
  const file = parsed.searchParams.get("file")?.trim();
  return sessionId && file ? { sessionId, file } : null;
}

export type PreviewSource = { kind: "session"; sessionId: string; file: string } | { kind: "run"; runId: string };

/** Resolve a gallery item to its v2 share link or legacy run source. */
export function resolvePreviewSource(item: {
  runId?: string | null;
  submittedUrl?: string | null;
}): PreviewSource | null {
  const share = parseAgentPreviewUrl(item.submittedUrl);
  if (share) return { kind: "session", sessionId: share.sessionId, file: share.file };
  return item.runId ? { kind: "run", runId: item.runId } : null;
}
