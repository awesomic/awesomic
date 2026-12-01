import type { PgPool } from "@/db/pool.ts";
import type { WorkerConfig } from "@/shared/config.ts";
import { createLogger } from "@/shared/logger.ts";
import { deleteAppCallLogOlderThan } from "./app-call-log.ts";
import { appConnectsVia, CURATED_TOOLKITS, findCuratedApp } from "./app-catalog-curated.ts";
import {
  findComingSoonApp,
  isInstantToolToolkit,
  mapComposioCategories,
  VERIFIED_APPS,
} from "./app-catalog-overlay.ts";
import type { CatalogRowWrite } from "./app-catalog-store.ts";
import { createConfiguredComposioClient } from "./app-connection-revoke.ts";
import { type ConnectKind, partnerLogoSourceUrl, type UnavailableReason } from "./app-wire.ts";
import type { ComposioClient, ComposioToolkit } from "./composio-client.ts";

/**
 * The long-tail catalog: Composio's whole toolkit list, turned into
 * `app_catalog` rows at boot and then daily by whichever worker holds the
 * sync's advisory lock.
 *
 * Per toolkit the sync decides how a person signs in (`connect_kind`) and
 * whether they can connect it today. Verified apps come from the overlay
 * (name, description, categories, trust, sign-in); Composio only adds their
 * rank and tool count. `auth_config_id` is never written here.
 */

const log = createLogger("app-catalog-sync");

const APP_CATALOG_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** pg advisory lock key for the sync singleton (arbitrary, stable). */
export const APP_CATALOG_SYNC_LOCK_KEY = 874_512_325;
/** A runaway cursor must end: the whole catalog is about two pages of 1,000. */
const MAX_TOOLKIT_PAGES = 20;

/** Schemes Composio's own OAuth app signs in with (`use_composio_managed_auth`). */
const MANAGED_SIGN_IN_SCHEMES: readonly string[] = ["OAUTH2", "OAUTH1"];
/**
 * Schemes whose credentials the person types on Composio's hosted page, in the
 * order we prefer them; the auth config is `use_custom_auth` with that scheme
 * and empty credentials. Any other scheme fails closed (`unsupported_auth`).
 */
const KEY_SCHEMES: readonly string[] = ["API_KEY", "BEARER_TOKEN", "BASIC", "BASIC_WITH_JWT"];

interface Derivation {
  connectKind: ConnectKind;
  /** The scheme a key-based auth config is created with; null otherwise. */
  authScheme: string | null;
  unavailableReason: UnavailableReason | null;
}

function signInOf(toolkit: ComposioToolkit): Derivation {
  if (toolkit.noAuth) return { connectKind: "none", authScheme: null, unavailableReason: null };
  if (toolkit.managedAuthSchemes.some((scheme) => MANAGED_SIGN_IN_SCHEMES.includes(scheme))) {
    return { connectKind: "oauth", authScheme: null, unavailableReason: null };
  }
  const keySchemes = KEY_SCHEMES.filter((scheme) => toolkit.authSchemes.includes(scheme));
  const usable = keySchemes.find((scheme) => (toolkit.authConfigFields[scheme] ?? []).length === 0);
  if (usable) return { connectKind: "api_key", authScheme: usable, unavailableReason: null };
  if (keySchemes.length > 0) {
    return { connectKind: "api_key", authScheme: null, unavailableReason: "auth_config_fields" };
  }
  if (toolkit.authSchemes.some((scheme) => MANAGED_SIGN_IN_SCHEMES.includes(scheme))) {
    return { connectKind: "oauth", authScheme: null, unavailableReason: "byo_oauth_only" };
  }
  return { connectKind: "oauth", authScheme: null, unavailableReason: "unsupported_auth" };
}

/** How a person signs in to a Beta toolkit, and why they can't when they can't. */
export function deriveConnect(toolkit: ComposioToolkit): Derivation {
  const signIn = signInOf(toolkit);
  const heldBack: UnavailableReason | null = toolkit.deprecated
    ? "deprecated"
    : findComingSoonApp(toolkit.slug)
      ? "coming_soon"
      : isInstantToolToolkit(toolkit.slug)
        ? "instant_tool"
        : null;
  return { ...signIn, unavailableReason: heldBack ?? signIn.unavailableReason };
}

/**
 * One Beta row from a Composio toolkit at its position in the usage-ordered
 * list. A curated toolkit gets our name, line and categories; the long tail
 * keeps Composio's.
 */
function betaRow(toolkit: ComposioToolkit, usageRank: number): CatalogRowWrite {
  const derived = deriveConnect(toolkit);
  const curated = findCuratedApp(toolkit.slug);
  return {
    toolkit: toolkit.slug,
    name: curated?.name ?? toolkit.name,
    description: curated?.line ?? toolkit.description,
    logo_url: toolkit.logoUrl ?? partnerLogoSourceUrl(toolkit.slug),
    categories: curated ? [...curated.categories] : mapComposioCategories(toolkit.categories),
    tools_count: toolkit.toolsCount,
    usage_rank: usageRank,
    trust: "beta",
    connect_kind: derived.connectKind,
    connectable: derived.unavailableReason === null,
    unavailable_reason: derived.unavailableReason,
    auth_scheme: derived.authScheme,
  };
}

/**
 * Every row a sync writes: Composio's list in usage order, with the overlay's
 * Verified apps winning (and present even if Composio omits one).
 */
export function catalogRows(toolkits: readonly ComposioToolkit[]): CatalogRowWrite[] {
  const rows = new Map<string, CatalogRowWrite>();
  toolkits.forEach((toolkit, index) => {
    if (!rows.has(toolkit.slug)) rows.set(toolkit.slug, betaRow(toolkit, index + 1));
  });
  for (const app of VERIFIED_APPS) {
    const fromComposio = rows.get(app.toolkit);
    rows.set(app.toolkit, {
      toolkit: app.toolkit,
      name: app.name,
      description: app.description,
      logo_url: app.logo_url,
      categories: [...app.categories],
      tools_count: fromComposio?.tools_count ?? 0,
      usage_rank: fromComposio?.usage_rank ?? null,
      trust: "verified",
      connect_kind: app.connect_kind,
      connectable: true,
      unavailable_reason: null,
      auth_scheme: null,
    });
  }
  return [...rows.values()];
}

/** Curated slugs Composio's list lacks: their tile can't show until the slug is fixed or Composio lists it. */
export function missingCuratedToolkits(toolkits: readonly ComposioToolkit[]): string[] {
  const listed = new Set(toolkits.map((toolkit) => toolkit.slug));
  // Awesomic's own MCP apps are curated but never Composio's.
  return CURATED_TOOLKITS.filter((slug) => !listed.has(slug) && appConnectsVia(slug) !== "mcp");
}

async function fetchToolkitListing(
  client: ComposioClient,
  includeDeprecated: boolean,
): Promise<{ toolkits: ComposioToolkit[]; skipped: number }> {
  const toolkits: ComposioToolkit[] = [];
  let skipped = 0;
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (let page = 0; page < MAX_TOOLKIT_PAGES; page += 1) {
    const result = await client.listToolkits(cursor, { includeDeprecated });
    toolkits.push(...result.items);
    skipped += result.skipped;
    cursor = result.nextCursor;
    if (!cursor) return { toolkits, skipped };
    if (seen.has(cursor)) throw new Error("Composio toolkit cursor repeated");
    seen.add(cursor);
  }
  throw new Error(`Composio toolkit list did not end after ${MAX_TOOLKIT_PAGES} pages`);
}

/**
 * The whole catalog, retired toolkits included so they can be held back.
 * Composio marks nothing on a retired toolkit: it is the one the full listing
 * has and the live listing (without `include_deprecated`) does not.
 */
async function fetchAllToolkits(client: ComposioClient): Promise<{ toolkits: ComposioToolkit[]; skipped: number }> {
  const all = await fetchToolkitListing(client, true);
  const live = new Set((await fetchToolkitListing(client, false)).toolkits.map((toolkit) => toolkit.slug));
  return {
    toolkits: all.toolkits.map((toolkit) => ({ ...toolkit, deprecated: !live.has(toolkit.slug) })),
    skipped: all.skipped,
  };
}

const UPSERT_ROWS_SQL = `
  INSERT INTO app_catalog (toolkit, name, description, logo_url, categories, tools_count, usage_rank, trust,
                           connect_kind, connectable, unavailable_reason, auth_scheme, synced_at)
  SELECT r.toolkit, r.name, r.description, r.logo_url, r.categories, r.tools_count, r.usage_rank, r.trust,
         r.connect_kind, r.connectable, r.unavailable_reason, r.auth_scheme, NOW()
    FROM jsonb_to_recordset($1::jsonb) AS r(
      toolkit text, name text, description text, logo_url text, categories text[], tools_count int,
      usage_rank int, trust text, connect_kind text, connectable boolean, unavailable_reason text, auth_scheme text)
  ON CONFLICT (toolkit) DO UPDATE SET
    name = EXCLUDED.name, description = EXCLUDED.description, logo_url = EXCLUDED.logo_url,
    categories = EXCLUDED.categories, tools_count = EXCLUDED.tools_count, usage_rank = EXCLUDED.usage_rank,
    trust = EXCLUDED.trust, connect_kind = EXCLUDED.connect_kind, connectable = EXCLUDED.connectable,
    unavailable_reason = EXCLUDED.unavailable_reason, auth_scheme = EXCLUDED.auth_scheme,
    synced_at = EXCLUDED.synced_at, updated_at = NOW()`;

/** Apps Composio stopped listing can't be started any more; existing connections are untouched. */
const RETIRE_UNLISTED_SQL = `
  UPDATE app_catalog
     SET connectable = FALSE, unavailable_reason = 'removed', usage_rank = NULL, synced_at = NOW(), updated_at = NOW()
   WHERE NOT (toolkit = ANY($1::text[])) AND unavailable_reason IS DISTINCT FROM 'removed'`;

export interface AppCatalogSyncResult {
  /** Another worker held the lock; nothing was fetched. */
  locked: boolean;
  written: number;
  connectable: number;
  retired: number;
  /** Toolkits Composio listed that could not be parsed. */
  skipped: number;
}

/**
 * Pull the whole Composio catalog and write it in one transaction. Runs under
 * a session advisory lock so two workers never sync at once; the loser returns
 * `locked`. A failed fetch writes nothing (the previous catalog stays).
 * Toolkits missing from a complete, non-empty list are retired.
 */
export async function syncAppCatalog(deps: { pool: PgPool; client: ComposioClient }): Promise<AppCatalogSyncResult> {
  const result: AppCatalogSyncResult = { locked: false, written: 0, connectable: 0, retired: 0, skipped: 0 };
  const db = await deps.pool.connect();
  try {
    const lock = await db.query<{ locked: boolean }>("SELECT pg_try_advisory_lock($1) AS locked", [
      APP_CATALOG_SYNC_LOCK_KEY,
    ]);
    if (lock.rows[0]?.locked !== true) return { ...result, locked: true };
    try {
      const { toolkits, skipped } = await fetchAllToolkits(deps.client);
      const rows = catalogRows(toolkits);
      const missing = toolkits.length > 0 ? missingCuratedToolkits(toolkits) : [];
      if (missing.length > 0) log.warn("curated apps missing from Composio's toolkit list", { toolkits: missing });
      await db.query("BEGIN");
      try {
        await db.query(UPSERT_ROWS_SQL, [JSON.stringify(rows)]);
        if (toolkits.length > 0) {
          const retired = await db.query(RETIRE_UNLISTED_SQL, [rows.map((row) => row.toolkit)]);
          result.retired = retired.rowCount ?? 0;
        }
        await db.query("COMMIT");
      } catch (err) {
        await db.query("ROLLBACK").catch(() => {});
        throw err;
      }
      result.written = rows.length;
      result.connectable = rows.filter((row) => row.connectable).length;
      result.skipped = skipped;
      return result;
    } finally {
      await db.query("SELECT pg_advisory_unlock($1)", [APP_CATALOG_SYNC_LOCK_KEY]).catch(() => {});
    }
  } finally {
    db.release();
  }
}

export interface AppCatalogSyncDaemon {
  start(): void;
  stop(): void;
}

/** Minimal timer surface, injectable so tests drive ticks without real time. */
interface SyncScheduler {
  set(fn: () => void, ms: number): ReturnType<typeof setInterval>;
  clear(handle: ReturnType<typeof setInterval>): void;
}

const defaultScheduler: SyncScheduler = {
  set(fn, ms) {
    const handle = setInterval(fn, ms);
    handle.unref?.();
    return handle;
  },
  clear(handle) {
    clearInterval(handle);
  },
};

/**
 * Sync at boot, then every 24 h. Safe on every worker: the sync holds an
 * advisory lock. main.ts creates it only when Composio is configured.
 */
export function createAppCatalogSyncDaemon(
  deps: { pool: PgPool; client: ComposioClient },
  options: {
    intervalMs?: number;
    scheduler?: SyncScheduler;
    sync?: typeof syncAppCatalog;
    sweep?: typeof deleteAppCallLogOlderThan;
  } = {},
): AppCatalogSyncDaemon {
  const intervalMs = options.intervalMs ?? APP_CATALOG_SYNC_INTERVAL_MS;
  const scheduler = options.scheduler ?? defaultScheduler;
  const sync = options.sync ?? syncAppCatalog;
  const sweep = options.sweep ?? deleteAppCallLogOlderThan;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function tick(): Promise<void> {
    try {
      const result = await sync(deps);
      if (result.locked) return;
      log.info("app catalog synced", {
        written: result.written,
        connectable: result.connectable,
        retired: result.retired,
        skipped: result.skipped,
      });
    } catch (err) {
      log.error("app catalog sync failed; the previous catalog stays", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      const deleted = await sweep(deps.pool);
      if (deleted > 0) log.info("expired app activity deleted", { deleted });
    } catch (err) {
      log.error("app activity retention sweep failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    start(): void {
      if (timer) return;
      log.info("started", { interval_ms: intervalMs });
      void tick();
      timer = scheduler.set(() => {
        void tick();
      }, intervalMs);
    },
    stop(): void {
      if (!timer) return;
      scheduler.clear(timer);
      timer = null;
      log.info("stopped");
    },
  };
}

/** The worker's catalog sync, started; null (nothing runs) when Composio is not configured. */
export function startConfiguredAppCatalogSync(
  pool: PgPool,
  config: Partial<Pick<WorkerConfig, "composioApiKey" | "composioBaseUrl">>,
): AppCatalogSyncDaemon | null {
  const client = createConfiguredComposioClient(config);
  if (!client) return null;
  const daemon = createAppCatalogSyncDaemon({ pool, client });
  daemon.start();
  return daemon;
}
