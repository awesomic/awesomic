import { preAuthClientIp } from "@/api/pre-auth-mutation-rate-limit.ts";
import { TOOLKIT_SLUG_PATTERN } from "@/apps/app-wire.ts";
import { type ComposioClient, ComposioError } from "@/apps/composio-client.ts";
import type { ComposioDetailCache, ComposioToolkitDetail } from "@/apps/composio-detail-cache.ts";
import type { PgPool } from "@/db/pool.ts";
import { ExternalServiceError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import type { AuthContext } from "../middleware/auth.ts";
import type { RateLimiter } from "../middleware/rate-limit.ts";
import { jsonResponse } from "../utils.ts";

export const APPS_CATALOG_DETAIL_PATH = "/apps/catalog";

export interface AppsCatalogDetailDeps {
  pool: PgPool;
  client: ComposioClient | null;
  cache: ComposioDetailCache;
  anonymousRateLimiter?: RateLimiter;
}

function toolkitOf(req: Request): string {
  const segments = new URL(req.url).pathname.split("/").filter(Boolean);
  const toolkit = segments.at(-2) ?? "";
  if (!TOOLKIT_SLUG_PATTERN.test(toolkit)) throw new ValidationError("toolkit must name an app");
  return toolkit;
}

export function createAppsCatalogDetailHandler(deps: AppsCatalogDetailDeps) {
  return async (req: Request, ctx: AuthContext): Promise<Response> => {
    if (!ctx.userId) {
      const limited = await deps.anonymousRateLimiter?.check(preAuthClientIp(req));
      if (limited) return limited;
    }
    const toolkit = toolkitOf(req);
    const exists = await deps.pool.query(`SELECT 1 FROM app_catalog WHERE toolkit = $1`, [toolkit]);
    if ((exists.rowCount ?? 0) === 0) throw new NotFoundError("app", toolkit);
    const cached = deps.cache.get(toolkit);
    if (cached) return jsonResponse(cached);
    if (!deps.client) throw new NotFoundError("route", APPS_CATALOG_DETAIL_PATH);

    let actions: ComposioToolkitDetail["actions"];
    let triggers: ComposioToolkitDetail["triggers"];
    try {
      [actions, triggers] = await Promise.all([
        deps.client.listImportantTools(toolkit),
        deps.client.listTriggerTypes(toolkit),
      ]);
    } catch (err) {
      // A Composio timeout or refusal is the app provider's answer, not a Studio
      // crash: it reaches the caller as a 502 instead of an unexplained 500.
      if (err instanceof ComposioError) {
        // No usable answer, a rate limit or a provider 5xx clears up on its own;
        // any other status is a definite refusal a retry will not change.
        const retryable = err.status === 0 || err.status === 429 || err.status >= 500;
        const reason = retryable
          ? "the app provider did not answer; try again shortly"
          : "the app provider refused the request";
        throw new ExternalServiceError("composio", reason, err);
      }
      throw err;
    }
    const detail: ComposioToolkitDetail = { toolkit, actions, triggers };
    deps.cache.set(toolkit, detail);
    return jsonResponse(detail);
  };
}
