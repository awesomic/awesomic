import type { ConnectScope } from "@/components/connect/ScopeSplitButton";
import { STORAGE_KEYS } from "./storage-keys";

const PENDING_APP_CONNECT_SCOPE_KEY = "somic.pending_app_connect_scope";
const TTL_MS = 60 * 60 * 1000;
export const SITE_ACCESS_HANDSHAKE_PUBLIC_PATH = "/api/sites/access";
const SITE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface StoredConnectReturnTo {
  path: string;
  expiresAt: number;
}

/** Allow only the hosted consent URL as an auth resume target. */
export function normalizeConnectReturnTo(value: string | null | undefined): string {
  if (
    !value ||
    value.includes("\\") ||
    [...value].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    })
  )
    return "/";
  if (value.startsWith("//")) return "/";
  if (value === "/oauth/authorize" || value.startsWith("/oauth/authorize?")) return value;
  if (!value.startsWith(`${SITE_ACCESS_HANDSHAKE_PUBLIC_PATH}?`)) return "/";
  const query = value.slice(`${SITE_ACCESS_HANDSHAKE_PUBLIC_PATH}?`.length);
  const params = new URLSearchParams(query);
  if (
    [...params.keys()].length !== 2 ||
    !params.has("site") ||
    !params.has("return") ||
    !SITE_ID_PATTERN.test(params.get("site") ?? "")
  ) {
    return "/";
  }
  const returnPath = params.get("return") ?? "";
  if (
    !returnPath.startsWith("/") ||
    returnPath.startsWith("//") ||
    returnPath.includes("\\") ||
    returnPath.includes("#") ||
    [...returnPath].some((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    })
  )
    return "/";
  return value;
}

export function isSiteAccessHandshakeReturnTo(value: string | null | undefined): boolean {
  return normalizeConnectReturnTo(value) !== "/" && value?.startsWith(`${SITE_ACCESS_HANDSHAKE_PUBLIC_PATH}?`) === true;
}

/**
 * True for the paths the connect flow owns. A refused connect handoff stays
 * refused: no other flow may rescue it as a plain in-app path.
 */
export function isConnectOwnedPath(value: string | null | undefined): boolean {
  if (!value) return false;
  return value.startsWith("/oauth/authorize") || value.startsWith(SITE_ACCESS_HANDSHAKE_PUBLIC_PATH);
}

export function isConnectReturnTo(value: string | null | undefined): boolean {
  return normalizeConnectReturnTo(value) !== "/";
}

export function stashConnectReturnTo(value: string | null | undefined): void {
  const safeValue = normalizeConnectReturnTo(value);
  if (safeValue === "/") return;
  try {
    const payload: StoredConnectReturnTo = { path: safeValue, expiresAt: Date.now() + TTL_MS };
    localStorage.setItem(STORAGE_KEYS.connectReturnToIntent, JSON.stringify(payload));
  } catch {
    // Storage may be unavailable in private/embedded contexts.
  }
}

export function consumeConnectReturnTo(): string | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEYS.connectReturnToIntent);
    localStorage.removeItem(STORAGE_KEYS.connectReturnToIntent);
  } catch {
    return null;
  }
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredConnectReturnTo>;
    if (typeof parsed.path !== "string" || typeof parsed.expiresAt !== "number" || parsed.expiresAt < Date.now())
      return null;
    const safeValue = normalizeConnectReturnTo(parsed.path);
    return safeValue === "/" ? null : safeValue;
  } catch {
    return null;
  }
}

export interface PendingAppConnectScope {
  toolkit: string;
  scope: ConnectScope;
}

export function writePendingAppConnectScope(
  toolkit: string,
  scope: ConnectScope,
  storage: Pick<Storage, "setItem"> = sessionStorage,
): void {
  storage.setItem(PENDING_APP_CONNECT_SCOPE_KEY, JSON.stringify({ toolkit, scope, createdAt: Date.now() }));
}

export function readPendingAppConnectScope(
  storage: Pick<Storage, "getItem"> = sessionStorage,
): PendingAppConnectScope | null {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(PENDING_APP_CONNECT_SCOPE_KEY) ?? "null");
    if (!parsed || typeof parsed !== "object") return null;
    const value = parsed as { toolkit?: unknown; scope?: unknown; createdAt?: unknown };
    if (
      typeof value.toolkit !== "string" ||
      value.toolkit.length === 0 ||
      !value.scope ||
      typeof value.scope !== "object" ||
      typeof value.createdAt !== "number" ||
      Date.now() - value.createdAt > TTL_MS
    ) {
      return null;
    }
    const scope = value.scope as { type?: unknown; id?: unknown; name?: unknown };
    if (scope.type === "user" || scope.type === "team") return { toolkit: value.toolkit, scope: { type: scope.type } };
    if (scope.type === "project" && typeof scope.id === "string" && typeof scope.name === "string") {
      return { toolkit: value.toolkit, scope: { type: "project", id: scope.id, name: scope.name } };
    }
  } catch {
    return null;
  }
  return null;
}

export function clearPendingAppConnectScope(storage: Pick<Storage, "removeItem"> = sessionStorage): void {
  storage.removeItem(PENDING_APP_CONNECT_SCOPE_KEY);
}
