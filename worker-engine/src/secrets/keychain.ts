import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";

/**
 * Encryption for keychain values (migration 319). AES-256-GCM under its own
 * HKDF subkey of SOMIC_SECRET_ENC_KEY, authenticated against the row's identity
 * — id, scope and name — so a ciphertext copied onto another row, scope or name
 * does not decrypt. Same envelope as `user-github-connection.ts`.
 */

const ENVELOPE_PREFIX = "v1:";
const HKDF_INFO = "somic-keychain-v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The row identity a ciphertext is bound to. */
export interface KeychainCipherIdentity {
  id: string;
  scopeType: string;
  scopeId: string;
  name: string;
}

export function encryptKeychainValue(identity: KeychainCipherIdentity, value: string): string {
  if (!value) throw new Error("encryptKeychainValue: value must be non-empty");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", subkey(), iv);
  cipher.setAAD(associatedData(identity));
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `${ENVELOPE_PREFIX}${iv.toString("base64")}:${Buffer.concat([encrypted, cipher.getAuthTag()]).toString("base64")}`;
}

/** Throws when the envelope is malformed, the key changed, or it belongs to another row. */
export function decryptKeychainValue(identity: KeychainCipherIdentity, envelope: string): string {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) throw new Error("decryptKeychainValue: unknown version prefix");
  const [ivB64, payloadB64] = envelope.slice(ENVELOPE_PREFIX.length).split(":");
  if (!ivB64 || !payloadB64) throw new Error("decryptKeychainValue: malformed envelope");
  const iv = Buffer.from(ivB64, "base64");
  const payload = Buffer.from(payloadB64, "base64");
  if (iv.byteLength !== IV_BYTES || payload.byteLength <= TAG_BYTES) {
    throw new Error("decryptKeychainValue: malformed envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", subkey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(associatedData(identity));
  decipher.setAuthTag(payload.subarray(payload.byteLength - TAG_BYTES));
  const plain = Buffer.concat([decipher.update(payload.subarray(0, payload.byteLength - TAG_BYTES)), decipher.final()]);
  return plain.toString("utf8");
}

function subkey(): Buffer {
  return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), HKDF_INFO);
}

function associatedData(identity: KeychainCipherIdentity): Buffer {
  return Buffer.from(`keychain:${identity.id}:${identity.scopeType}:${identity.scopeId}:${identity.name}`, "utf8");
}
