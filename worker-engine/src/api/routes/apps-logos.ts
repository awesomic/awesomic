/**
 * `GET /api/apps/logos/:toolkit` — an app's logo, served by Studio so pages
 * never load anything from the connection partner (its name would show in the
 * page source and the network panel).
 *
 * Strict by construction, because the upstream request is made on the user's
 * behalf from the host:
 * - the toolkit must match the catalog slug shape AND be an app Studio knows
 *   (the overlay, or a row of `app_catalog`), so the route cannot be used to
 *   probe arbitrary names;
 * - the upstream is one fixed https host (`partnerLogoSourceUrl`); nothing in
 *   the request or the database chooses where the host connects;
 * - the body is read with a 256 KB cap and must be an image type we render;
 * - SVG is served with a script-free CSP sandbox and `nosniff`, so opening the
 *   URL directly cannot run anything on Studio's origin.
 *
 * Answers are cached in memory (a hit for a day, a miss for ten minutes) and
 * browsers may keep a hit for a day. Public: a logo is not user data, and an
 * `<img>` carries no session.
 */
import { appConnectsVia } from "@/apps/app-catalog-curated.ts";
import { COMING_SOON_APPS, VERIFIED_APPS } from "@/apps/app-catalog-overlay.ts";
import { APP_LOGOS_PATH, partnerLogoSourceUrl, TOOLKIT_SLUG_PATTERN } from "@/apps/app-wire.ts";
import { readCappedBytes } from "@/apps/composio-client.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";

export const APPS_LOGOS_PATH = APP_LOGOS_PATH;
export const APP_LOGO_MAX_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 5_000;
const HIT_TTL_MS = 24 * 60 * 60 * 1000;
const MISS_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 2_000;

/** Image types a logo may have; anything else (HTML, JSON, octet-stream) is refused. */
const LOGO_CONTENT_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/avif",
]);

/** Logo keys the overlay names directly (a coming-soon app may borrow another app's logo). */
const OVERLAY_LOGO_KEYS: ReadonlySet<string> = new Set(
  [...VERIFIED_APPS, ...COMING_SOON_APPS].map((app) => decodeURIComponent(app.logo_url.split("/").pop() ?? "")),
);

const log = createLogger("apps-logos");

type CachedLogo = { at: number; logo: { body: Uint8Array; contentType: string } | null };

export interface AppsLogoDeps {
  pool: Pick<PgPool, "query">;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function notFound(): Response {
  return new Response(null, { status: 404, headers: { "Cache-Control": "public, max-age=600" } });
}

export function createAppsLogoHandler(deps: AppsLogoDeps) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const cache = new Map<string, CachedLogo>();

  async function isKnownToolkit(toolkit: string): Promise<boolean> {
    // Awesomic's own MCP apps show the logo Studio ships; a partner app with the same slug is not theirs.
    if (appConnectsVia(toolkit) === "mcp") return false;
    if (OVERLAY_LOGO_KEYS.has(toolkit)) return true;
    const result = await deps.pool.query(`SELECT 1 FROM app_catalog WHERE toolkit = $1`, [toolkit]);
    return (result.rowCount ?? 0) > 0;
  }

  async function fetchLogo(toolkit: string): Promise<CachedLogo["logo"]> {
    try {
      const response = await fetchImpl(partnerLogoSourceUrl(toolkit), {
        redirect: "error",
        headers: { Accept: [...LOGO_CONTENT_TYPES].join(", ") },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (!response.ok || !LOGO_CONTENT_TYPES.has(contentType)) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      const body = await readCappedBytes(response, APP_LOGO_MAX_BYTES);
      return body && body.byteLength > 0 ? { body, contentType } : null;
    } catch (err) {
      log.warn("app logo fetch failed", { toolkit, error: err instanceof Error ? err.name : typeof err });
      return null;
    }
  }

  return async function handleAppLogo(req: Request): Promise<Response> {
    let toolkit: string;
    try {
      toolkit = decodeURIComponent(new URL(req.url).pathname.split("/").pop() ?? "");
    } catch {
      return notFound();
    }
    if (!TOOLKIT_SLUG_PATTERN.test(toolkit)) return notFound();
    let entry = cache.get(toolkit);
    if (!entry || now() - entry.at > (entry.logo ? HIT_TTL_MS : MISS_TTL_MS)) {
      if (!(await isKnownToolkit(toolkit))) return notFound();
      entry = { at: now(), logo: await fetchLogo(toolkit) };
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
      cache.set(toolkit, entry);
    }
    if (!entry.logo) return notFound();
    return new Response(entry.logo.body as Uint8Array<ArrayBuffer>, {
      status: 200,
      headers: {
        "Content-Type": entry.logo.contentType,
        "Cache-Control": "public, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        // An SVG opened directly is a document: no script, no plugins, no forms, isolated origin.
        "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
        "Cross-Origin-Resource-Policy": "cross-origin",
      },
    });
  };
}
