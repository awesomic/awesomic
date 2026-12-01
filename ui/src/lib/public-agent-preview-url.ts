export function buildPublicAgentPreviewUrl(
  origin: string,
  sessionId: string | null,
  filePath: string | null,
): string | null {
  const normalizedSessionId = sessionId?.trim();
  const normalizedFilePath = filePath?.trim();
  if (!normalizedSessionId || !normalizedFilePath) return null;

  const url = new URL(`/share/agent/${encodeURIComponent(normalizedSessionId)}/preview`, origin);
  url.searchParams.set("file", normalizedFilePath);
  return url.toString();
}

export interface ParsedPublicAgentPreviewUrl {
  sessionId: string;
  file: string;
}

const SHARE_AGENT_PREVIEW_PATH = /^\/share\/agent\/([^/]+)\/preview\/?$/;
const PARSE_BASE_ORIGIN = "https://studio.awesomic.com";

/** Inverse of {@link buildPublicAgentPreviewUrl}: pull sessionId + file out of a
 * `/share/agent/{sessionId}/preview?file=…` link (absolute or relative). */
export function parsePublicAgentPreviewUrl(rawUrl: string | null | undefined): ParsedPublicAgentPreviewUrl | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed, PARSE_BASE_ORIGIN);
  } catch {
    return null;
  }

  const match = parsed.pathname.match(SHARE_AGENT_PREVIEW_PATH);
  const rawSessionId = match?.[1];
  if (!rawSessionId) return null;

  const sessionId = decodeURIComponent(rawSessionId).trim();
  const file = parsed.searchParams.get("file")?.trim();
  if (!sessionId || !file) return null;

  return { sessionId, file };
}
