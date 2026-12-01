import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";

/**
 * Encryption for the browser tables (migration 379), a sibling of
 * `secrets/keychain.ts`: AES-256-GCM under its own HKDF subkey of
 * SOMIC_SECRET_ENC_KEY, authenticated against the row's identity so a
 * ciphertext copied onto another row does not decrypt.
 *
 * Envelope (bytea): 1 version byte, 12-byte IV, ciphertext, 16-byte tag.
 */

const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const BROWSER_PROFILE_HKDF_INFO = "browser-profile-v1";
const BROWSER_LOGIN_HKDF_INFO = "browser-login-v1";

/** A person's saved browser in one project. */
interface BrowserProfileCipherIdentity {
  projectId: string;
  userId: string;
}

/** One saved browser login row. */
interface BrowserLoginCipherIdentity {
  id: string;
  scopeType: string;
  scopeId: string;
  site: string;
}

export function encryptBrowserProfile(identity: BrowserProfileCipherIdentity, plaintext: Uint8Array): Buffer {
  return seal(BROWSER_PROFILE_HKDF_INFO, `${identity.projectId}:${identity.userId}`, plaintext);
}

/** Throws when the envelope is malformed, the key changed, or it belongs to another row. */
export function decryptBrowserProfile(identity: BrowserProfileCipherIdentity, envelope: Uint8Array): Buffer {
  return open(BROWSER_PROFILE_HKDF_INFO, `${identity.projectId}:${identity.userId}`, envelope);
}

export function encryptBrowserLogin(identity: BrowserLoginCipherIdentity, plaintext: Uint8Array): Buffer {
  return seal(BROWSER_LOGIN_HKDF_INFO, loginAad(identity), plaintext);
}

/** Throws when the envelope is malformed, the key changed, or it belongs to another row. */
export function decryptBrowserLogin(identity: BrowserLoginCipherIdentity, envelope: Uint8Array): Buffer {
  return open(BROWSER_LOGIN_HKDF_INFO, loginAad(identity), envelope);
}

function loginAad(identity: BrowserLoginCipherIdentity): string {
  return `${identity.id}:${identity.scopeType}:${identity.scopeId}:${identity.site}`;
}

function subkey(info: string): Buffer {
  return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), info);
}

function seal(info: string, aad: string, plaintext: Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", subkey(info), iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([Buffer.from([ENVELOPE_VERSION]), iv, encrypted, cipher.getAuthTag()]);
}

function open(info: string, aad: string, envelope: Uint8Array): Buffer {
  const bytes = Buffer.from(envelope);
  if (bytes.byteLength < 1 + IV_BYTES + TAG_BYTES || bytes[0] !== ENVELOPE_VERSION) {
    throw new Error("browser ciphertext: malformed envelope");
  }
  const iv = bytes.subarray(1, 1 + IV_BYTES);
  const tag = bytes.subarray(bytes.byteLength - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", subkey(info), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(bytes.subarray(1 + IV_BYTES, bytes.byteLength - TAG_BYTES)), decipher.final()]);
}
