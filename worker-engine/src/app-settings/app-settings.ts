/**
 * Admin-editable app settings, one `app_settings` row per key (migration 495). Keys, defaults and validators
 * live in `registry.ts`. Never env: production changes these without a deploy.
 */

import type { PgPool } from "@/db/pool.ts";
import { ValidationError } from "@/shared/errors.ts";
import {
  APP_SETTING_KEYS,
  APP_SETTINGS,
  type AppSettingKey,
  type AppSettingValue,
  type AppSettingValues,
  isAppSettingKey,
} from "./registry.ts";

type Queryable = Pick<PgPool, "query">;

export interface AppSettingsSnapshot {
  values: AppSettingValues;
  updatedAt: Date | null;
  updatedBy: string | null;
}

/** How long a reader reuses the last read; an admin edit reaches every process within this. */
export const APP_SETTINGS_CACHE_MS = 60_000;

interface SettingRow {
  key: string;
  value: unknown;
  updated_by: string | null;
  updated_at: Date;
}

function defaults(): AppSettingValues {
  return Object.fromEntries(APP_SETTING_KEYS.map((key) => [key, APP_SETTINGS[key].default])) as AppSettingValues;
}

/** Every registered setting: the stored value when it still validates, else the registry default. */
export async function readAppSettings(pool: Queryable): Promise<AppSettingsSnapshot> {
  const { rows } = await pool.query<SettingRow>(
    "SELECT key, value, updated_by, updated_at FROM app_settings WHERE key = ANY($1::text[])",
    [APP_SETTING_KEYS],
  );
  const values = defaults() as Record<AppSettingKey, unknown>;
  let latest: SettingRow | null = null;
  for (const row of rows) {
    if (!isAppSettingKey(row.key)) continue;
    const parsed = APP_SETTINGS[row.key].parse(row.value);
    if (parsed.ok) values[row.key] = parsed.value;
    if (!latest || row.updated_at > latest.updated_at) latest = row;
  }
  return {
    values: values as AppSettingValues,
    updatedAt: latest?.updated_at ?? null,
    updatedBy: latest?.updated_by ?? null,
  };
}

/** Validates an admin patch: known keys only, each value passing its validator. */
export function parseAppSettingsPatch(body: unknown): Partial<AppSettingValues> {
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw new ValidationError("Expected an object of settings");
  const errors: Record<string, string> = {};
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (!isAppSettingKey(key)) {
      errors[key] = "is not a known setting";
      continue;
    }
    const parsed = APP_SETTINGS[key].parse(value);
    if (parsed.ok) patch[key] = parsed.value;
    else errors[key] = parsed.error;
  }
  if (Object.keys(errors).length > 0) throw new ValidationError("Some settings are invalid", errors);
  if (Object.keys(patch).length === 0) throw new ValidationError("No settings to change");
  return patch as Partial<AppSettingValues>;
}

export async function writeAppSettings(
  pool: Queryable,
  patch: Partial<AppSettingValues>,
  updatedBy: string,
): Promise<AppSettingsSnapshot> {
  const entries = Object.entries(patch);
  await pool.query(
    `INSERT INTO app_settings (key, value, updated_by, updated_at)
     SELECT k, v, $3::uuid, now() FROM unnest($1::text[], $2::jsonb[]) AS t(k, v)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [entries.map(([key]) => key), entries.map(([, value]) => JSON.stringify(value)), updatedBy],
  );
  invalidateAppSettings();
  return readAppSettings(pool);
}

// --- Cached runtime reads ---

let boundPool: Queryable | null = null;
let cached: { values: AppSettingValues; at: number } | null = null;
/** Bumped by every invalidation; a read that started before one never caches its older values. */
let generation = 0;

/** Bound once at worker boot, like `bindStudioProviderSpendLedger`, so code with no pool in hand can read settings. */
export function bindAppSettings(pool: Queryable | null): void {
  boundPool = pool;
  invalidateAppSettings();
}

export function invalidateAppSettings(): void {
  cached = null;
  generation += 1;
}

/** One setting's current value. Unbound (a script or test with no worker pool) reads the registry default. */
export async function getAppSetting<K extends AppSettingKey>(
  key: K,
  now: number = Date.now(),
): Promise<AppSettingValue<K>> {
  if (!boundPool) return APP_SETTINGS[key].default;
  if (cached && now - cached.at < APP_SETTINGS_CACHE_MS) return cached.values[key];
  const readGeneration = generation;
  const { values } = await readAppSettings(boundPool);
  if (readGeneration === generation) cached = { values, at: now };
  return values[key];
}
