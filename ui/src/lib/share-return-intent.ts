import { STORAGE_KEYS } from "./storage-keys";

const TTL_MS = 60 * 60 * 1000;

interface StoredShareReturn {
  path: string;
  expiresAt: number;
}

export function isSafeInternalReturnPath(path: string): boolean {
  return path.startsWith("/") && !path.startsWith("//") && !path.startsWith("/\\");
}

export function stashShareReturn(path: string): void {
  if (!isSafeInternalReturnPath(path)) return;
  try {
    const payload: StoredShareReturn = { path, expiresAt: Date.now() + TTL_MS };
    localStorage.setItem(STORAGE_KEYS.shareReturnIntent, JSON.stringify(payload));
  } catch {
    // Storage may be unavailable in private/embedded contexts.
  }
}

export function consumeShareReturn(): string | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEYS.shareReturnIntent);
    localStorage.removeItem(STORAGE_KEYS.shareReturnIntent);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredShareReturn;
    if (
      !parsed?.path ||
      typeof parsed.expiresAt !== "number" ||
      parsed.expiresAt < Date.now() ||
      !isSafeInternalReturnPath(parsed.path)
    ) {
      return null;
    }
    return parsed.path;
  } catch {
    return null;
  }
}
