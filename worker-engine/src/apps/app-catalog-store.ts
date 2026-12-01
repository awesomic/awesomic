import type { PgPool } from "@/db/pool.ts";
import type { ConnectableApp } from "./app-auth-config.ts";
import { appConnectsVia, CURATED_TOOLKITS, findCuratedApp } from "./app-catalog-curated.ts";
import {
  betaCapabilities,
  betaSignInLabel,
  COMING_SOON_APPS,
  FIRST_PARTY_APPS,
  findComingSoonApp,
  findVerifiedApp,
  normalizeAppQuery,
  synonymToolkits,
} from "./app-catalog-overlay.ts";
import {
  type AppEntry,
  appLogoPathSql,
  type ComingSoonApp,
  type ConnectKind,
  type Trust,
  type UnavailableReason,
} from "./app-wire.ts";

/**
 * `app_catalog` reads for the Apps page and the connect flow, and the sync's
 * writes. The sync never writes `auth_config_id`; only `ensureAuthConfig` does.
 */

/** One page holds the whole curated list, so browsing never needs Load more. */
const CATALOG_PAGE_SIZE = Math.max(50, CURATED_TOOLKITS.length);
const COMING_SOON_LIMIT = 12;
/** Awesomic's own MCP apps: curated entries with no `app_catalog` row, listed by `search` from code. */
const MCP_APPS: readonly AppEntry[] = FIRST_PARTY_APPS.filter((app) => app.connects_via === "mcp");
const MCP_APP_TOOLKITS: readonly string[] = MCP_APPS.map((app) => app.toolkit);
const CURATED_POSITION = new Map(CURATED_TOOLKITS.map((toolkit, index) => [toolkit, index]));

/** `textMatch` for an entry kept in code: the same fields, the same case-insensitive contains. */
function entryMatches(app: AppEntry, q: string | null): boolean {
  if (!q) return true;
  const compact = q.replaceAll(" ", "");
  return (
    app.name.toLowerCase().includes(q) ||
    app.description.toLowerCase().includes(q) ||
    app.toolkit.includes(compact) ||
    app.categories.join(" ").toLowerCase().includes(q) ||
    synonymToolkits(q).includes(app.toolkit)
  );
}

/** One row as the sync writes it (snake_case: it goes to Postgres as JSON). */
export interface CatalogRowWrite {
  toolkit: string;
  name: string;
  description: string;
  logo_url: string;
  categories: string[];
  tools_count: number;
  usage_rank: number | null;
  trust: Trust;
  connect_kind: ConnectKind;
  connectable: boolean;
  unavailable_reason: UnavailableReason | null;
  auth_scheme: string | null;
}

interface CatalogListRow {
  toolkit: string;
  name: string;
  description: string;
  logo_url: string;
  categories: string[];
  trust: Trust;
  connect_kind: ConnectKind;
}

/**
 * What an Apps tile shows. Verified rows take everything from the overlay
 * (capabilities, sign-in label, price chip); other curated rows take our name,
 * line, categories and use cases; the long tail gets a neutral line.
 */
function catalogEntry(row: CatalogListRow): AppEntry {
  const verified = findVerifiedApp(row.toolkit);
  if (verified) return verified;
  const curated = findCuratedApp(row.toolkit);
  const name = curated?.name ?? row.name;
  return {
    toolkit: row.toolkit,
    name,
    description: curated?.line ?? `Use ${name} from your chats`,
    logo_url: row.logo_url,
    categories: curated ? [...curated.categories] : row.categories,
    trust: "beta",
    connect_kind: row.connect_kind,
    connects_via: appConnectsVia(row.toolkit),
    sign_in_label: betaSignInLabel(row.toolkit, row.connect_kind),
    capabilities: betaCapabilities(name),
    spends_money: false,
    use_cases: curated ? [...curated.useCases] : [],
  };
}

const COMING_SOON_REASON: Partial<Record<UnavailableReason, (name: string) => string>> = {
  byo_oauth_only: (name) => `${name} needs our own developer app. We're setting it up.`,
  auth_config_fields: (name) => `${name} needs a setup step we don't support yet.`,
  unsupported_auth: (name) => `${name} signs in a way we don't support yet.`,
  instant_tool: (name) => `${name} is coming once we can bill its usage fairly.`,
};
/** Reasons a searcher sees as "Coming soon". Deprecated and removed apps are simply gone. */
const COMING_SOON_REASONS = Object.keys(COMING_SOON_REASON) as UnavailableReason[];

/** `%q%` for ILIKE, with LIKE's own wildcards escaped. */
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

interface CatalogSearch {
  q: string | null;
  category: string | null;
  connectKind: ConnectKind | null;
  offset: number;
}

interface CatalogPage {
  apps: AppEntry[];
  total: number;
  nextCursor: string | null;
}

export type CatalogConnectLookup = ConnectableApp | "not_connectable" | null;

export function createAppCatalogStore(pool: PgPool) {
  /**
   * Shared WHERE for search: text over name/description/slug/categories, plus the query's synonyms.
   * `nameSql` is the name/slug part alone, so a name hit can rank above a description-only one.
   */
  function textMatch(q: string | null, first: number): { sql: string; nameSql: string | null; values: unknown[] } {
    if (!q) return { sql: "TRUE", nameSql: null, values: [] };
    const pattern = likePattern(q);
    const compact = likePattern(q.replaceAll(" ", ""));
    const nameSql = `(name ILIKE $${first} OR toolkit ILIKE $${first + 1})`;
    return {
      sql: `(${nameSql} OR description ILIKE $${first}
             OR array_to_string(categories, ' ') ILIKE $${first} OR toolkit = ANY($${first + 2}::text[]))`,
      nameSql,
      values: [pattern, compact, synonymToolkits(q)],
    };
  }

  return {
    /**
     * One page of connectable apps: browsing lists only the curated ones, a
     * search covers the whole catalog (an app's detail page looks itself up by
     * slug). Order when searching: an exact name/slug/synonym hit, then the
     * curated list's order, then the long tail — name or slug hits before
     * description-only ones, each by Composio's usage rank.
     */
    async search(input: CatalogSearch): Promise<CatalogPage> {
      const q = input.q ? normalizeAppQuery(input.q) : null;
      const text = textMatch(q || null, 6);
      // A partner row may share an MCP app's slug; that slug is Awesomic's, so the row stays out.
      const where = `connectable
          AND ($1::text IS NULL OR $1 = ANY(categories))
          AND ($2::text IS NULL OR connect_kind = $2)
          AND ($4 <> '' OR toolkit = ANY($3::text[]))
          AND NOT (toolkit = ANY($5::text[]))
          AND ${text.sql}`;
      const filterValues = [
        input.category,
        input.connectKind,
        CURATED_TOOLKITS,
        q ?? "",
        MCP_APP_TOOLKITS,
        ...text.values,
      ];
      const nextAt = filterValues.length + 1;
      const tailNameHitFirst = text.nameSql ? `${text.nameSql} DESC, ` : "";
      const synonyms = q ? synonymToolkits(q) : [];
      const [page, count] = await Promise.all([
        pool.query<CatalogListRow>(
          `SELECT toolkit, name, description, ${appLogoPathSql("toolkit")} AS logo_url, categories, trust, connect_kind
             FROM app_catalog
            WHERE ${where}
            ORDER BY (lower(name) = $4 OR toolkit = $4 OR toolkit = ANY($${nextAt}::text[])) DESC,
                     array_position($3::text[], toolkit) ASC NULLS LAST, ${tailNameHitFirst}usage_rank ASC NULLS LAST, lower(name), toolkit
            LIMIT $${nextAt + 1} OFFSET $${nextAt + 2}`,
          [...filterValues, synonyms, CATALOG_PAGE_SIZE, input.offset],
        ),
        pool.query<{ total: number }>(`SELECT COUNT(*)::int AS total FROM app_catalog WHERE ${where}`, filterValues),
      ]);
      const mcpApps = MCP_APPS.filter(
        (app) =>
          (!input.category || app.categories.includes(input.category)) &&
          (!input.connectKind || app.connect_kind === input.connectKind) &&
          entryMatches(app, q),
      );
      const rowsTotal = count.rows[0]?.total ?? 0;
      const end = input.offset + page.rows.length;
      // The cursor walks `app_catalog` rows only; the MCP apps join the first page at their place in
      // the SQL's order (an exact hit first, then the curated list, then the long tail), and the rows keep the SQL's order.
      // Ranked by the name the SQL compared, not the curated one a row is shown with.
      const rank = ({ name, toolkit }: { name: string; toolkit: string }) =>
        (q !== null && (name.toLowerCase() === q || toolkit === q || synonyms.includes(toolkit))
          ? 0
          : CURATED_TOOLKITS.length + 1) + (CURATED_POSITION.get(toolkit) ?? CURATED_TOOLKITS.length);
      const ranked: Array<{ rank: number; app: AppEntry }> = page.rows.map((row) => ({
        rank: rank(row),
        app: catalogEntry(row),
      }));
      if (input.offset === 0) {
        for (const app of mcpApps) {
          const at = ranked.findIndex((row) => row.rank > rank(app));
          ranked.splice(at === -1 ? ranked.length : at, 0, { rank: rank(app), app });
        }
      }
      const apps = ranked.map((row) => row.app);
      return { apps, total: rowsTotal + mcpApps.length, nextCursor: end < rowsTotal ? String(end) : null };
    },

    /**
     * Apps a searcher may want but cannot connect yet, for "Coming soon": the
     * overlay's list first, then catalog apps held back for a reason worth
     * waiting for. Only ever for a search; never in the default grid.
     */
    async searchComingSoon(rawQuery: string): Promise<ComingSoonApp[]> {
      const q = normalizeAppQuery(rawQuery);
      if (!q) return [];
      const synonyms = synonymToolkits(q);
      const overlay = COMING_SOON_APPS.filter(
        (app) => app.name.toLowerCase().includes(q) || app.toolkit.includes(q) || synonyms.includes(app.toolkit),
      );
      const text = textMatch(q, 2);
      const held = await pool.query<{ toolkit: string; name: string; logo_url: string; unavailable_reason: string }>(
        `SELECT toolkit, name, ${appLogoPathSql("toolkit")} AS logo_url, unavailable_reason
           FROM app_catalog
          WHERE NOT connectable AND unavailable_reason = ANY($1::text[]) AND ${text.sql}
          ORDER BY usage_rank ASC NULLS LAST, lower(name)
          LIMIT ${COMING_SOON_LIMIT}`,
        [COMING_SOON_REASONS, ...text.values],
      );
      const seen = new Set(overlay.map((app) => app.toolkit));
      const fromCatalog: ComingSoonApp[] = [];
      for (const row of held.rows) {
        const reason = COMING_SOON_REASON[row.unavailable_reason as UnavailableReason];
        if (seen.has(row.toolkit) || !reason || findComingSoonApp(row.toolkit)) continue;
        fromCatalog.push({ toolkit: row.toolkit, name: row.name, logo_url: row.logo_url, reason: reason(row.name) });
      }
      return [...overlay, ...fromCatalog].slice(0, COMING_SOON_LIMIT);
    },

    /**
     * What the connect flow may start for a toolkit: a Verified app from the
     * overlay, a connectable catalog app, "not_connectable" for one held back,
     * or null for a toolkit we don't know.
     */
    /**
     * Name and logo for each known toolkit, connectable or not, for chats that
     * show an app the agent used. Unknown toolkits are left out.
     */
    async identities(toolkits: readonly string[]): Promise<AppIdentity[]> {
      const found = new Map<string, AppIdentity>();
      const rest: string[] = [];
      for (const toolkit of new Set(toolkits)) {
        const known = findVerifiedApp(toolkit) ?? findComingSoonApp(toolkit);
        if (known) found.set(toolkit, { toolkit, name: known.name, logo_url: known.logo_url });
        else rest.push(toolkit);
      }
      if (rest.length > 0) {
        const result = await pool.query<AppIdentity>(
          `SELECT toolkit, name, ${appLogoPathSql("toolkit")} AS logo_url FROM app_catalog WHERE toolkit = ANY($1::text[])`,
          [rest],
        );
        for (const row of result.rows) found.set(row.toolkit, row);
      }
      return [...found.values()];
    },

    async findForConnect(toolkit: string): Promise<CatalogConnectLookup> {
      // Signed in through Awesomic itself (GitHub): never a Composio connection, Verified or not.
      if (appConnectsVia(toolkit) !== "partner") return "not_connectable";
      const verified = findVerifiedApp(toolkit);
      if (verified) {
        return {
          toolkit: verified.toolkit,
          name: verified.name,
          logoUrl: verified.logo_url,
          connectKind: verified.connect_kind,
        };
      }
      if (findComingSoonApp(toolkit)) return "not_connectable";
      const result = await pool.query<{
        name: string;
        logo_url: string;
        connect_kind: ConnectKind;
        connectable: boolean;
        auth_scheme: string | null;
      }>(
        `SELECT name, ${appLogoPathSql("toolkit")} AS logo_url, connect_kind, connectable, auth_scheme FROM app_catalog WHERE toolkit = $1`,
        [toolkit],
      );
      const row = result.rows[0];
      if (!row) return null;
      if (!row.connectable) return "not_connectable";
      return {
        toolkit,
        name: row.name,
        logoUrl: row.logo_url,
        connectKind: row.connect_kind,
        ...(row.auth_scheme ? { apiKeyScheme: row.auth_scheme } : {}),
      };
    },
  };
}

export type AppCatalogStore = ReturnType<typeof createAppCatalogStore>;

/** What a chat needs to show an app it mentions: its name and logo. */
export interface AppIdentity {
  toolkit: string;
  name: string;
  logo_url: string;
}
