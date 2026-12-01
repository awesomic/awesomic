const API_BASE = import.meta.env.VITE_API_URL || "/api";

export function buildAgentSessionFileUrl(sessionId: string, path: string): string {
  const encoded = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join("/");
  return `${API_BASE}/agent/sessions/${encodeURIComponent(sessionId)}/files/${encoded}`;
}

export function appendPreviewVersion(url: string, version: string | null | undefined): string {
  const trimmed = version?.trim();
  if (!trimmed) return url;

  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}v=${encodeURIComponent(trimmed)}`;
}
