import { createHash, randomBytes } from "node:crypto";

type ConnectTokenKind = "key" | "access" | "refresh" | "code";
const PREFIX: Record<ConnectTokenKind, string> = { key: "awsk_", access: "awat_", refresh: "awrt_", code: "awac_" };

export function mintConnectToken(kind: ConnectTokenKind): string {
  return `${PREFIX[kind]}${randomBytes(32).toString("base64url")}`;
}

export function hashConnectToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function tokenLast4(token: string): string {
  return token.slice(-4);
}

export function isConnectToken(token: string): boolean {
  return /^(?:awsk_|awat_|awrt_|awac_)[A-Za-z0-9_-]{20,}$/.test(token);
}

/** Prefix-only check for rejecting connect credentials before session lookup. */
export function hasConnectTokenPrefix(token: string): boolean {
  return /^(?:awsk_|awat_|awrt_|awac_)/.test(token);
}
