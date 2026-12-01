import type { PgPool } from "@/db/pool.ts";
import { findVerifiedApp } from "./app-catalog-overlay.ts";
import type { ConnectKind } from "./app-wire.ts";
import type { ComposioAuthConfig, ComposioClient } from "./composio-client.ts";

/** The facts the connect flow needs about one app, whatever catalog it came from. */
export interface ConnectableApp {
  toolkit: string;
  name: string;
  logoUrl: string;
  connectKind: ConnectKind;
  /** Composio auth scheme for a key-based app (e.g. `API_KEY`); required when `connectKind` is `api_key`. */
  apiKeyScheme?: string;
}

/**
 * Make sure each app being connected has its `app_catalog` row with current
 * display columns (a Verified app may be connected before the first catalog
 * sync has run, so trust comes from the overlay). `auth_config_id` is never
 * touched here.
 */
export async function upsertAppCatalogRows(
  pool: Pick<PgPool, "query">,
  apps: readonly ConnectableApp[],
): Promise<void> {
  if (apps.length === 0) return;
  await pool.query(
    `INSERT INTO app_catalog (toolkit, name, logo_url, connect_kind, trust)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::text[], $4::text[], $5::text[])
     ON CONFLICT (toolkit) DO UPDATE
       SET name = EXCLUDED.name, logo_url = EXCLUDED.logo_url,
           connect_kind = EXCLUDED.connect_kind, trust = EXCLUDED.trust, updated_at = NOW()
     WHERE (app_catalog.name, app_catalog.logo_url, app_catalog.connect_kind, app_catalog.trust)
           IS DISTINCT FROM (EXCLUDED.name, EXCLUDED.logo_url, EXCLUDED.connect_kind, EXCLUDED.trust)`,
    [
      apps.map((a) => a.toolkit),
      apps.map((a) => a.name),
      apps.map((a) => a.logoUrl),
      apps.map((a) => a.connectKind),
      apps.map((a) => (findVerifiedApp(a.toolkit) ? "verified" : "beta")),
    ],
  );
}

function reusable(app: ConnectableApp, config: ComposioAuthConfig): boolean {
  if (config.toolkitSlug !== app.toolkit) return false;
  if (config.status !== null && config.status.toUpperCase() !== "ENABLED") return false;
  if (app.connectKind === "oauth") return config.isComposioManaged;
  return !config.isComposioManaged && config.authScheme === app.apiKeyScheme;
}

async function findExisting(client: ComposioClient, app: ConnectableApp, goneId?: string): Promise<string | null> {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const page = await client.listAuthConfigs(app.toolkit, cursor);
    const match = page.items.find((config) => config.id !== goneId && reusable(app, config));
    if (match) return match.id;
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) return null; // a cursor loop must not spin forever
    if (cursor) seen.add(cursor);
  } while (cursor);
  return null;
}

/**
 * The Composio auth config every connection of `app` uses. Under a transaction
 * advisory lock keyed by the toolkit, so two people connecting the same app for
 * the first time at once end with one config: read our stored id; else adopt an
 * existing matching config at Composio (a previous run may have created it and
 * crashed before storing); else create one. Stored once and never overwritten,
 * except when Composio no longer has it: a caller that got "auth config not
 * found" passes that id as `goneId`, and only that exact stored id is replaced.
 */
export async function ensureAuthConfig(
  pool: PgPool,
  client: ComposioClient,
  app: ConnectableApp,
  goneId?: string,
): Promise<string> {
  if (app.connectKind === "none") throw new Error(`${app.toolkit} signs in without an auth config`);
  if (app.connectKind === "api_key" && !app.apiKeyScheme) throw new Error(`${app.toolkit} has no key scheme`);
  const stored = await pool.query<{ auth_config_id: string | null }>(
    "SELECT auth_config_id FROM app_catalog WHERE toolkit = $1",
    [app.toolkit],
  );
  const known = stored.rows[0]?.auth_config_id;
  if (known && known !== goneId) return known;

  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(hashtext('app_catalog.auth_config'), hashtext($1))", [app.toolkit]);
    const locked = await db.query<{ auth_config_id: string | null }>(
      "SELECT auth_config_id FROM app_catalog WHERE toolkit = $1",
      [app.toolkit],
    );
    if (!locked.rows[0]) throw new Error(`app_catalog has no row for ${app.toolkit}`);
    let id = locked.rows[0].auth_config_id;
    if (!id || id === goneId) {
      const previous = id;
      id =
        (await findExisting(client, app, goneId)) ??
        (
          await client.createAuthConfig(
            app.toolkit,
            app.connectKind === "oauth"
              ? { type: "use_composio_managed_auth" }
              : { type: "use_custom_auth", authScheme: app.apiKeyScheme as string },
          )
        ).id;
      await db.query(
        `UPDATE app_catalog SET auth_config_id = $2, updated_at = NOW()
          WHERE toolkit = $1 AND auth_config_id IS NOT DISTINCT FROM $3`,
        [app.toolkit, id, previous],
      );
    }
    await db.query("COMMIT");
    return id;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}
