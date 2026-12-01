import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { decodeSomicSecretEncryptionKey, SOMIC_SECRET_ENC_KEY_ENV } from "./key-material.ts";

const VERSION_PREFIX = "v1:";
const IV_BYTES = 12;
const TAG_BYTES = 16;

let cachedKey: Buffer | null = null;

export function _resetTeamSecretKeyCacheForTests(): void {
  cachedKey = null;
}

export function isTeamSecretCryptoConfigured(): boolean {
  try {
    getKey();
    return true;
  } catch {
    return false;
  }
}

export function encryptTeamSecret(plaintext: string): string {
  if (!plaintext) throw new Error("encryptTeamSecret: plaintext must be non-empty");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${VERSION_PREFIX}${iv.toString("base64")}:${Buffer.concat([encrypted, tag]).toString("base64")}`;
}

export function decryptTeamSecret(ciphertext: string): string {
  if (!ciphertext.startsWith(VERSION_PREFIX)) throw new Error("decryptTeamSecret: unknown version prefix");
  const [ivB64, payloadB64] = ciphertext.slice(VERSION_PREFIX.length).split(":");
  if (!ivB64 || !payloadB64) throw new Error("decryptTeamSecret: malformed payload");
  const iv = Buffer.from(ivB64, "base64");
  const payload = Buffer.from(payloadB64, "base64");
  if (iv.byteLength !== IV_BYTES) throw new Error("decryptTeamSecret: bad iv length");
  if (payload.byteLength < TAG_BYTES + 1) throw new Error("decryptTeamSecret: payload too short");
  const encrypted = payload.subarray(0, payload.byteLength - TAG_BYTES);
  const tag = payload.subarray(payload.byteLength - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", getKey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export function lastFourOfTeamSecret(plaintext: string): string {
  return plaintext.slice(-4);
}

function getKey(): Buffer {
  if (cachedKey) return cachedKey;
  cachedKey = decodeSomicSecretEncryptionKey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim());
  return cachedKey;
}
