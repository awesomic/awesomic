import { STORAGE_KEYS } from "../../../lib/storage-keys";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

export interface PreviewRendererProps {
  sessionId: string;
  path: string;
}

export function buildFileUrl(sessionId: string, path: string, cacheBust?: number): string {
  const encoded = path
    .split("/")
    .filter((s) => s.length > 0)
    .map(encodeURIComponent)
    .join("/");
  const u = new URL(
    `${API_BASE}/agent/sessions/${encodeURIComponent(sessionId)}/files/${encoded}`,
    window.location.origin,
  );
  if (cacheBust != null && cacheBust > 0) u.searchParams.set("k", String(cacheBust));
  return u.toString();
}

export function readStoredToken(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEYS.authToken);
  } catch {
    return null;
  }
}

export function authHeaders(): HeadersInit {
  const token = readStoredToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}
