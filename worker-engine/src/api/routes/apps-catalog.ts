import {
  APP_PRESETS,
  CATALOG_CATEGORIES,
  COMING_SOON_APPS,
  FIRST_PARTY_APPS,
  LISTED_CATEGORIES,
  VERIFIED_APPS,
} from "@/apps/app-catalog-overlay.ts";
import type { AppCatalogStore } from "@/apps/app-catalog-store.ts";
import { CONNECT_KINDS, type ConnectKind } from "@/apps/app-wire.ts";
import { ValidationError } from "@/shared/errors.ts";
import { jsonResponse } from "../utils.ts";
import { resolveConnectOrigins } from "./apps-connections.ts";

/**
 * `GET /api/apps/catalog?q=&category=&connect_kind=&cursor=`: the Verified
 * apps, the Google Workspace preset, and one 50-app page of All apps (Verified
 * first, then Composio's usage rank; `q` searches name, description, slug and
 * categories, with synonyms). `coming_soon` is the overlay's list without `q`,
 * and with `q` the apps matching it that can't be connected yet, so they show
 * only in search results. With Composio not configured it answers
 * `{ enabled: false }` and the Apps page keeps showing only team apps.
 * `ios_handoff_available` tells the iPhone app, before it starts anything,
 * whether a connect chain can leave the app for Safari (APPS_CONNECT_ORIGIN set
 * and different from the app's origin — the same rule as `open_externally`).
 * Already-connected apps are not filtered here; the page hides them. Public:
 * nothing here is per-user, and the system-browser connected page reads names
 * from it without a session.
 */

export const APPS_CATALOG_PATH = "/apps/catalog";

/** `GET /api/apps/catalog/names?toolkits=gmail,hackernews`: name and logo of each known app. */
export const APPS_CATALOG_NAMES_PATH = "/apps/catalog/names";
const MAX_NAME_LOOKUPS = 40;
const TOOLKIT_SLUG_RE = /^[a-z0-9_]{1,64}$/;

const MAX_QUERY_LENGTH = 100;
/** Paging past the whole catalog several times over is a broken client, not a reader. */
const MAX_CURSOR = 10_000;

export interface AppsCatalogDeps {
  enabled: boolean;
  connectOrigin: string | null;
  publicAppUrl: string;
  catalog: AppCatalogStore;
}

interface CatalogQuery {
  q: string | null;
  category: string | null;
  connectKind: ConnectKind | null;
  offset: number;
}

function parseCatalogQuery(url: URL): CatalogQuery {
  const q = url.searchParams.get("q")?.trim() || null;
  if (q && q.length > MAX_QUERY_LENGTH) throw new ValidationError(`q must be at most ${MAX_QUERY_LENGTH} characters`);
  const category = url.searchParams.get("category") || null;
  if (category && !CATALOG_CATEGORIES.includes(category as never)) throw new ValidationError("unknown category");
  const kind = url.searchParams.get("connect_kind") || null;
  if (kind && !CONNECT_KINDS.includes(kind as ConnectKind)) throw new ValidationError("unknown connect_kind");
  const cursor = url.searchParams.get("cursor") || "0";
  const offset = /^\d{1,5}$/.test(cursor) ? Number(cursor) : Number.NaN;
  if (!(offset >= 0 && offset <= MAX_CURSOR)) throw new ValidationError("bad cursor");
  return { q, category, connectKind: kind as ConnectKind | null, offset };
}

export function createAppsCatalogHandler(deps: AppsCatalogDeps) {
  return async function appsCatalog(req: Request): Promise<Response> {
    if (!deps.enabled) return jsonResponse({ enabled: false });
    const query = parseCatalogQuery(new URL(req.url));
    const [page, comingSoon] = await Promise.all([
      deps.catalog.search(query),
      query.q ? deps.catalog.searchComingSoon(query.q) : Promise.resolve(COMING_SOON_APPS),
    ]);
    return jsonResponse({
      enabled: true,
      ios_handoff_available: resolveConnectOrigins(req, deps.connectOrigin, deps.publicAppUrl).openExternally,
      verified: VERIFIED_APPS,
      first_party: FIRST_PARTY_APPS,
      presets: APP_PRESETS,
      coming_soon: comingSoon,
      connection_price_note: null,
      categories: LISTED_CATEGORIES,
      apps: page.apps,
      total: page.total,
      next_cursor: page.nextCursor,
    });
  };
}

/**
 * Names and logos for the apps a chat mentions (tool rows, used-app icons).
 * Public like the catalog: it reads only the shared catalog, never user data.
 */
export function createAppsCatalogNamesHandler(deps: Pick<AppsCatalogDeps, "enabled" | "catalog">) {
  return async function appsCatalogNames(req: Request): Promise<Response> {
    const raw = new URL(req.url).searchParams.get("toolkits") ?? "";
    const toolkits = [...new Set(raw.split(",").map((value) => value.trim().toLowerCase()))].filter(Boolean);
    if (toolkits.length > MAX_NAME_LOOKUPS) throw new ValidationError(`at most ${MAX_NAME_LOOKUPS} toolkits`);
    if (toolkits.some((toolkit) => !TOOLKIT_SLUG_RE.test(toolkit))) throw new ValidationError("bad toolkit");
    if (!deps.enabled || toolkits.length === 0) return jsonResponse({ apps: [] });
    return jsonResponse({ apps: await deps.catalog.identities(toolkits) });
  };
}
