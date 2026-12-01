import { hkdfSync } from "node:crypto";

export const SOMIC_SECRET_ENC_KEY_ENV = "SOMIC_SECRET_ENC_KEY";

const SOMIC_SECRET_KEY_BYTES = 32;
const STRICT_BASE64_32_BYTES = /^[A-Za-z0-9+/]{43}=$/;
const STRICT_HEX_32_BYTES = /^[0-9a-fA-F]{64}$/;

type StartupSecretKeyMaterial = { key: Buffer; error?: never } | { key?: never; error: Error };

const STARTUP_SECRET_KEY_MATERIAL: StartupSecretKeyMaterial = captureStartupSecretKeyMaterial();

export function decodeSomicSecretEncryptionKey(
  raw: string | undefined = process.env[SOMIC_SECRET_ENC_KEY_ENV],
): Buffer {
  if (raw === undefined || raw.length === 0) {
    throw new Error(`${SOMIC_SECRET_ENC_KEY_ENV} is not configured`);
  }
  if (STRICT_HEX_32_BYTES.test(raw)) return Buffer.from(raw, "hex");
  if (STRICT_BASE64_32_BYTES.test(raw)) {
    const decoded = Buffer.from(raw, "base64");
    if (decoded.byteLength === SOMIC_SECRET_KEY_BYTES && decoded.toString("base64") === raw) return decoded;
  }
  const rawBytes = Buffer.from(raw, "utf8");
  if (raw.length === SOMIC_SECRET_KEY_BYTES && rawBytes.byteLength === SOMIC_SECRET_KEY_BYTES) return rawBytes;
  throw new Error(
    `${SOMIC_SECRET_ENC_KEY_ENV} must be strict raw, hex, or base64 encoding of exactly ${SOMIC_SECRET_KEY_BYTES} bytes`,
  );
}

export function deriveSomicSecretSubkey(raw: string | undefined, info: string): Buffer {
  return deriveSomicSecretSubkeyFromKeyMaterial(decodeSomicSecretEncryptionKey(raw), info);
}

export function deriveSomicSecretSubkeyFromKeyMaterial(keyMaterial: Uint8Array, info: string): Buffer {
  if (!info || !/^[\x21-\x7e]+$/.test(info)) throw new Error("SOMIC secret subkey info must be printable ASCII");
  if (keyMaterial.byteLength !== SOMIC_SECRET_KEY_BYTES) {
    throw new Error(`SOMIC secret key material must be exactly ${SOMIC_SECRET_KEY_BYTES} bytes`);
  }
  return Buffer.from(
    hkdfSync("sha256", Buffer.from(keyMaterial), Buffer.alloc(0), Buffer.from(info, "utf8"), SOMIC_SECRET_KEY_BYTES),
  );
}

export function getSomicSecretEncryptionKeyStartupMaterial(): Buffer {
  if (STARTUP_SECRET_KEY_MATERIAL.error) throw STARTUP_SECRET_KEY_MATERIAL.error;
  return Buffer.from(STARTUP_SECRET_KEY_MATERIAL.key);
}

function captureStartupSecretKeyMaterial(): StartupSecretKeyMaterial {
  try {
    return { key: decodeSomicSecretEncryptionKey() };
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }
}
