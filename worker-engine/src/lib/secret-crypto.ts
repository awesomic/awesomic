/**
 * AES-256-GCM at-rest secret encryption — minimal helper for storing
 * third-party PATs (Figma, future integrations) in the DB without
 * adding a new dependency.
 *
 * Key sourcing: `FIGMA_PAT_ENC_KEY` env (32 raw bytes encoded as base64
 * OR hex OR a 32-char ASCII passphrase). Decode order: base64 → hex →
 * ASCII bytes. Reject anything that doesn't decode to exactly 32 bytes.
 *
 * Wire format: `v1:<base64(iv)>:<base64(ciphertext+tag)>` — version
 * prefix lets us rotate the cipher later without breaking already-stored
 * rows. Decrypt rejects anything not starting with `v1:`.
 *
 * Why GCM: authenticated encryption — a tampered ciphertext fails to
 * decrypt, so a malicious DB write can't silently inject a forged token.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION_PREFIX = "v1:";
const KEY_BYTES = 32; // AES-256
const IV_BYTES = 12; // GCM standard
const TAG_BYTES = 16;

function decodeKey(raw: string): Buffer {
  const trimmed = raw.trim();
  // base64 first — most likely shape for "generate me a 32-byte key" outputs
  if (/^[A-Za-z0-9+/=]+$/.test(trimmed) && trimmed.length >= 43 && trimmed.length <= 48) {
    const buf = Buffer.from(trimmed, "base64");
    if (buf.byteLength === KEY_BYTES) return buf;
  }
  // hex
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  // raw ASCII fallback — only if exactly 32 chars
  if (trimmed.length === KEY_BYTES) {
    return Buffer.from(trimmed, "utf8");
  }
  throw new Error(
    `FIGMA_PAT_ENC_KEY must decode to ${KEY_BYTES} bytes (base64, hex, or 32-char ASCII); got ${trimmed.length} chars`,
  );
}

let cachedKey: Buffer | null = null;

function getKey(): Buffer {
  if (cachedKey) return cachedKey;
  const raw = process.env.FIGMA_PAT_ENC_KEY;
  if (!raw) {
    throw new Error("FIGMA_PAT_ENC_KEY is not set — refusing to encrypt/decrypt secrets");
  }
  cachedKey = decodeKey(raw);
  return cachedKey;
}

/**
 * Test-only — reset the cached key so tests can swap FIGMA_PAT_ENC_KEY
 * between cases. Never call this from production code.
 */
export function _resetKeyCacheForTests(): void {
  cachedKey = null;
}

export function isSecretCryptoConfigured(): boolean {
  try {
    getKey();
    return true;
  } catch {
    return false;
  }
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) throw new Error("encryptSecret: plaintext must be non-empty");
  const key = getKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([encrypted, tag]);
  return `${VERSION_PREFIX}${iv.toString("base64")}:${payload.toString("base64")}`;
}

export function decryptSecret(ciphertext: string): string {
  if (!ciphertext.startsWith(VERSION_PREFIX)) {
    throw new Error("decryptSecret: unknown version prefix");
  }
  const body = ciphertext.slice(VERSION_PREFIX.length);
  const [ivB64, payloadB64] = body.split(":");
  if (!ivB64 || !payloadB64) throw new Error("decryptSecret: malformed payload");
  const iv = Buffer.from(ivB64, "base64");
  const payload = Buffer.from(payloadB64, "base64");
  if (iv.byteLength !== IV_BYTES) throw new Error("decryptSecret: bad iv length");
  if (payload.byteLength < TAG_BYTES + 1) throw new Error("decryptSecret: payload too short");
  const tag = payload.subarray(payload.byteLength - TAG_BYTES);
  const encrypted = payload.subarray(0, payload.byteLength - TAG_BYTES);
  // Pin authTagLength to 16 bytes — without it, Node would accept any tag
  // length up to 16, opening a truncated-tag forgery vector (semgrep rule
  // gcm-no-tag-length).
  const decipher = createDecipheriv("aes-256-gcm", getKey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
  return decrypted.toString("utf8");
}

/**
 * Last-4 chars of a secret for "is this the right token?" UI hints.
 * Always exposed to the UI; never the full plaintext.
 */
export function lastFourOf(plaintext: string): string {
  return plaintext.slice(-4);
}
