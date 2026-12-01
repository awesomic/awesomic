import { TOOLKIT_SLUG_PATTERN } from "@/apps/app-wire.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";
import type { AuthContext } from "../middleware/auth.ts";
import { jsonResponse, readJsonBody } from "../utils.ts";
import { requireProjectEditorOrAdmin } from "./mcp-installation-ops.ts";

export const APPS_SCOPES_PATH = "/apps/scopes";

function parseScopeBody(raw: unknown): { toolkit: string; scopeType: "project" | "team"; scopeId: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("Invalid app scope");
  const body = raw as Record<string, unknown>;
  if (typeof body.toolkit !== "string" || !TOOLKIT_SLUG_PATTERN.test(body.toolkit)) {
    throw new ValidationError("toolkit must name an app");
  }
  if (body.scope_type !== "project" && body.scope_type !== "team") {
    throw new ValidationError("scope_type must be project or team");
  }
  if (typeof body.scope_id !== "string" || !isValidUUID(body.scope_id)) {
    throw new ValidationError("scope_id must be a UUID");
  }
  return { toolkit: body.toolkit, scopeType: body.scope_type, scopeId: body.scope_id };
}

export function createAppsScopesHandlers(deps: { pool: PgPool }) {
  return {
    async put(req: Request, ctx: AuthContext): Promise<Response> {
      const input = parseScopeBody(await readJsonBody<unknown>(req, { maxBytes: 1024 }));
      if (input.scopeType === "project") await requireProjectEditorOrAdmin(deps.pool, input.scopeId, ctx);
      else if (!ctx.teamId || ctx.teamId !== input.scopeId) {
        throw new ForbiddenError("You must belong to this team to share your app there");
      }
      // The newest live connection (a pending one first) of this app carries the scope.
      const result = await deps.pool.query(
        `INSERT INTO user_app_scopes (connection_id, user_id, toolkit, scope_type, scope_id)
         SELECT c.id, c.user_id, c.toolkit, $3, $4
           FROM user_app_connections c
          WHERE c.user_id = $1 AND c.toolkit = $2
            AND (c.status IN ('active', 'expired') OR (c.status = 'pending' AND c.expires_at > NOW()))
          ORDER BY (c.status = 'pending') DESC, c.created_at DESC
          LIMIT 1
         ON CONFLICT (connection_id) DO UPDATE
           SET scope_type = EXCLUDED.scope_type, scope_id = EXCLUDED.scope_id, updated_at = NOW()
         RETURNING id::text, connection_id::text, toolkit, scope_type, scope_id::text`,
        [ctx.userId, input.toolkit, input.scopeType, input.scopeId],
      );
      if (!result.rows[0]) throw new NotFoundError("app connection", input.toolkit);
      return jsonResponse({ scope: result.rows[0] });
    },

    async remove(_req: Request, ctx: AuthContext, id: string): Promise<Response> {
      const result = await deps.pool.query(`DELETE FROM user_app_scopes WHERE id = $1 AND user_id = $2`, [
        id,
        ctx.userId,
      ]);
      if ((result.rowCount ?? 0) === 0) throw new NotFoundError("app scope", id);
      return new Response(null, { status: 204 });
    },
  };
}
