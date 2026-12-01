/**
 * Signed token for the Claude Code handoff deep link.
 *
 * Format: `<base64url(payload)>.<base64url(hmac_sha256(payload))>`
 * Payload: JSON `{ runId, exportId, expiresAt }`
 *
 * Used by `claude-code://import?token=…` and `claude-code import <token>`.
 * The receiving CLI/IDE verifies the token before pulling the bundle so a
 * leaked URL becomes worthless after `expiresAt`.
 *
 * Secret: `EXPORT_HANDOFF_SECRET` env. The renderer validates the env is set
 * at signing time so a missing secret fails fast at export — not silently at
 * verify-time on the consumer side.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export const HANDOFF_TOKEN_TTL_MS = 15 * 60 * 1000;

export class HandoffSecretMissingError extends Error {
  readonly code = "handoff_secret_missing" as const;
  constructor() {
    super(
      "EXPORT_HANDOFF_SECRET env var is not set — Claude Code handoff requires a HMAC secret. Set it to any 32+ char random string.",
    );
    this.name = "HandoffSecretMissingError";
  }
}

export interface HandoffTokenPayload {
  runId: string;
  exportId: string;
  /** Unix epoch ms. */
  expiresAt: number;
}

function getSecret(): string {
  const secret = process.env.EXPORT_HANDOFF_SECRET;
  if (!secret || secret.length < 32) throw new HandoffSecretMissingError();
  return secret;
}

function base64url(bytes: Buffer): string {
  return bytes.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(s: string): Buffer {
  const pad = s.length % 4 === 0 ? 0 : 4 - (s.length % 4);
  const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(pad);
  return Buffer.from(padded, "base64");
}

export function signHandoffToken(payload: HandoffTokenPayload): string {
  const secret = getSecret();
  const json = JSON.stringify(payload);
  const payloadB64 = base64url(Buffer.from(json, "utf8"));
  const sig = createHmac("sha256", secret).update(payloadB64).digest();
  return `${payloadB64}.${base64url(sig)}`;
}

export type VerifyResult =
  | { ok: true; payload: HandoffTokenPayload }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" };

export function verifyHandoffToken(token: string): VerifyResult {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot === token.length - 1) return { ok: false, reason: "malformed" };

  const payloadB64 = token.slice(0, dot);
  const sigB64 = token.slice(dot + 1);

  let secret: string;
  try {
    secret = getSecret();
  } catch {
    // No secret configured ⇒ no token verifiable. Treat as bad signature so
    // callers don't leak server config state via a different code path.
    return { ok: false, reason: "bad_signature" };
  }

  const expected = createHmac("sha256", secret).update(payloadB64).digest();
  const provided = fromBase64url(sigB64);
  if (provided.byteLength !== expected.byteLength) return { ok: false, reason: "bad_signature" };
  if (!timingSafeEqual(provided, expected)) return { ok: false, reason: "bad_signature" };

  let payload: HandoffTokenPayload;
  try {
    payload = JSON.parse(fromBase64url(payloadB64).toString("utf8")) as HandoffTokenPayload;
  } catch {
    return { ok: false, reason: "malformed" };
  }

  if (
    typeof payload.runId !== "string" ||
    typeof payload.exportId !== "string" ||
    typeof payload.expiresAt !== "number"
  ) {
    return { ok: false, reason: "malformed" };
  }
  if (Date.now() > payload.expiresAt) return { ok: false, reason: "expired" };

  return { ok: true, payload };
}
