/**
 * Studio's own provider API keys stored by a platform admin (migration 496,
 * `instance_provider_keys`): one encrypted row per provider.
 *
 * Encryption is the keychain envelope (`secrets/keychain.ts`): AES-256-GCM under
 * the `instance-provider-keys-v1` HKDF subkey of SOMIC_SECRET_ENC_KEY, with the
 * provider as associated data, so a ciphertext copied onto another provider's row
 * does not decrypt. Only the last four characters are kept in clear, for display.
 *
 * Every reader goes through `shared/server-provider-keys.ts`: the worker loads the
 * rows once at boot (`loadStoredServerProviderKeysAtBoot`) and the write route
 * updates that snapshot after each save or delete. Nothing here logs a key.
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import {
  isServerKeyProvider,
  replaceStoredServerProviderKeys,
  type ServerKeyProvider,
} from "@/shared/server-provider-keys.ts";

const ENVELOPE_PREFIX = "v1:";
export const INSTANCE_PROVIDER_KEYS_HKDF_INFO = "instance-provider-keys-v1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** How many trailing characters of a key are shown back to an admin. */
const MASKED_TAIL_LENGTH = 4;

type Queryable = Pick<PgPool, "query">;

/** A stored row as the API reads it: never the key, never the ciphertext. */
export interface InstanceProviderKeyRow {
  provider: ServerKeyProvider;
  maskedTail: string;
  updatedAt: Date;
}

export function maskedKeyTail(key: string): string {
  return key.slice(-MASKED_TAIL_LENGTH);
}

export function encryptInstanceProviderKey(provider: ServerKeyProvider, key: string): string {
  if (!key) throw new Error("encryptInstanceProviderKey: key must be non-empty");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", subkey(), iv);
  cipher.setAAD(associatedData(provider));
  const encrypted = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return `${ENVELOPE_PREFIX}${iv.toString("base64")}:${Buffer.concat([encrypted, cipher.getAuthTag()]).toString("base64")}`;
}

/** Throws when the envelope is malformed, the master key changed, or it belongs to another provider. */
export function decryptInstanceProviderKey(provider: ServerKeyProvider, envelope: string): string {
  if (!envelope.startsWith(ENVELOPE_PREFIX)) throw new Error("decryptInstanceProviderKey: unknown version prefix");
  const [ivB64, payloadB64] = envelope.slice(ENVELOPE_PREFIX.length).split(":");
  if (!ivB64 || !payloadB64) throw new Error("decryptInstanceProviderKey: malformed envelope");
  const iv = Buffer.from(ivB64, "base64");
  const payload = Buffer.from(payloadB64, "base64");
  if (iv.byteLength !== IV_BYTES || payload.byteLength <= TAG_BYTES) {
    throw new Error("decryptInstanceProviderKey: malformed envelope");
  }
  const decipher = createDecipheriv("aes-256-gcm", subkey(), iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(associatedData(provider));
  decipher.setAuthTag(payload.subarray(payload.byteLength - TAG_BYTES));
  const plain = Buffer.concat([decipher.update(payload.subarray(0, payload.byteLength - TAG_BYTES)), decipher.final()]);
  return plain.toString("utf8");
}

function subkey(): Buffer {
  return deriveSomicSecretSubkey(process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim(), INSTANCE_PROVIDER_KEYS_HKDF_INFO);
}

function associatedData(provider: ServerKeyProvider): Buffer {
  return Buffer.from(`instance-provider-key:${provider}`, "utf8");
}

interface StoredRow {
  provider: string;
  ciphertext: string;
  masked_tail: string;
  updated_at: Date | string;
}

function toRow(row: Pick<StoredRow, "provider" | "masked_tail" | "updated_at">): InstanceProviderKeyRow | null {
  if (!isServerKeyProvider(row.provider)) return null;
  return { provider: row.provider, maskedTail: row.masked_tail, updatedAt: new Date(row.updated_at) };
}

/** Every stored row's display facts. */
export async function readInstanceProviderKeyRows(db: Queryable): Promise<InstanceProviderKeyRow[]> {
  const result = await db.query<Pick<StoredRow, "provider" | "masked_tail" | "updated_at">>(
    `SELECT provider, masked_tail, updated_at FROM instance_provider_keys`,
  );
  return result.rows.map(toRow).filter((row): row is InstanceProviderKeyRow => row !== null);
}

/** Encrypt and save one provider's key, replacing any earlier one. */
export async function upsertInstanceProviderKey(
  db: Queryable,
  input: { provider: ServerKeyProvider; key: string; updatedBy: string | null },
): Promise<InstanceProviderKeyRow> {
  const result = await db.query<Pick<StoredRow, "provider" | "masked_tail" | "updated_at">>(
    `INSERT INTO instance_provider_keys (provider, ciphertext, masked_tail, updated_by, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (provider) DO UPDATE
       SET ciphertext = EXCLUDED.ciphertext,
           masked_tail = EXCLUDED.masked_tail,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at
     RETURNING provider, masked_tail, updated_at`,
    [input.provider, encryptInstanceProviderKey(input.provider, input.key), maskedKeyTail(input.key), input.updatedBy],
  );
  const row = result.rows[0] ? toRow(result.rows[0]) : null;
  if (!row) throw new Error("upsertInstanceProviderKey: no row returned");
  return row;
}

export async function deleteInstanceProviderKey(db: Queryable, provider: ServerKeyProvider): Promise<void> {
  await db.query(`DELETE FROM instance_provider_keys WHERE provider = $1`, [provider]);
}

export interface StoredKeysLoadResult {
  keys: Partial<Record<ServerKeyProvider, string>>;
  /** Providers whose row could not be opened (no master key, a changed one, or a damaged row). */
  unreadable: ServerKeyProvider[];
}

/** Decrypt every stored row; a row that does not open is reported, never thrown. */
export async function loadInstanceProviderKeys(db: Queryable): Promise<StoredKeysLoadResult> {
  const result = await db.query<Pick<StoredRow, "provider" | "ciphertext">>(
    `SELECT provider, ciphertext FROM instance_provider_keys`,
  );
  const keys: Partial<Record<ServerKeyProvider, string>> = {};
  const unreadable: ServerKeyProvider[] = [];
  for (const row of result.rows) {
    if (!isServerKeyProvider(row.provider)) continue;
    try {
      keys[row.provider] = decryptInstanceProviderKey(row.provider, row.ciphertext);
    } catch {
      unreadable.push(row.provider);
    }
  }
  return { keys, unreadable };
}

interface BootLogger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

/**
 * Boot: replace the in-memory snapshot with the stored keys. Fails open — a
 * worker without SOMIC_SECRET_ENC_KEY, with a changed one, or without the table
 * still boots; the affected providers read as not configured, and an admin can
 * save the key again. Logs provider names only.
 */
export async function loadStoredServerProviderKeysAtBoot(db: Queryable, log: BootLogger): Promise<void> {
  try {
    const { keys, unreadable } = await loadInstanceProviderKeys(db);
    replaceStoredServerProviderKeys(keys);
    if (unreadable.length > 0) {
      log.warn("Stored provider keys could not be opened; save them again in Settings → Models", {
        providers: unreadable,
        reason: process.env[SOMIC_SECRET_ENC_KEY_ENV]?.trim()
          ? "decrypt_failed"
          : `${SOMIC_SECRET_ENC_KEY_ENV}_missing`,
      });
    }
    const loaded = Object.keys(keys);
    if (loaded.length > 0) log.info("Stored provider keys loaded", { providers: loaded });
  } catch (error) {
    log.warn("Stored provider keys were not loaded", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
