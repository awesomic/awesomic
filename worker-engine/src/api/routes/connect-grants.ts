import { type AuthContext, createAuthMiddleware } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { jsonResponse } from "@/api/utils.ts";
import { listGrants, revokeGrant } from "@/connect/store.ts";
import type { PgPool } from "@/db/pool.ts";
import { IMPERSONATION_REFUSAL } from "@/marketplace/human-task-request.ts";
import { ForbiddenError, NotFoundError } from "@/shared/errors.ts";

export function createConnectGrantRoutes(pool: PgPool) {
  const handlers = {
    async list(_req: Request, ctx: AuthContext): Promise<Response> {
      return jsonResponse({ grants: await listGrants(pool, ctx.userId, "oauth") });
    },
    async revoke(req: Request, ctx: AuthContext): Promise<Response> {
      if (ctx.impersonatedByUserId) throw new ForbiddenError(IMPERSONATION_REFUSAL);
      const id = new URL(req.url).pathname.split("/").at(-1) ?? "";
      if (!(await revokeGrant(pool, ctx.userId, id, "oauth"))) throw new NotFoundError("Connect grant", id);
      return new Response(null, { status: 204 });
    },
  };
  const { withAuth } = createAuthMiddleware(pool);
  return {
    list: withErrorHandler(withAuth(handlers.list)),
    revoke: withErrorHandler(withAuth(handlers.revoke)),
  };
}
