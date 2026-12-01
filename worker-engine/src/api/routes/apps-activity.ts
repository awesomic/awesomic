import { listAppCallActivity } from "@/apps/app-call-log.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { jsonResponse } from "../utils.ts";

export const APPS_ACTIVITY_PATH = "/apps/connections";

export function createAppsActivityHandler(pool: PgPool) {
  return async (req: Request, ctx: AuthContext, connectionId: string): Promise<Response> => {
    const rawLimit = new URL(req.url).searchParams.get("limit");
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new ValidationError("limit must be an integer from 1 to 50");
    }
    const items = await listAppCallActivity(pool, ctx, connectionId, limit);
    if (!items) throw new NotFoundError("app connection", connectionId);
    return jsonResponse({ items });
  };
}
