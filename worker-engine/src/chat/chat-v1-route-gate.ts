import type { AuthHandler } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { EFFECTIVE_TEAM_FEATURE_FLAGS_SQL } from "@/marketplace/human-match-flag.ts";
import { NotFoundError } from "@/shared/errors.ts";
import { isChatV1Enabled } from "./chat-v1-flag.ts";
/** Wrap before withAuth; evaluate the owning team when the route resolves one. */
export function withChatV1Flag(
  pool: Pick<PgPool, "query">,
  handler: AuthHandler,
  resolveTeam: (req: Request, ctx: Parameters<AuthHandler>[1]) => Promise<string | null> = async (_req, ctx) =>
    ctx.teamId,
): AuthHandler {
  return async (req, ctx) => {
    const teamId = await resolveTeam(req, ctx);
    if (!teamId) throw new NotFoundError("chat", "not_found");
    const flags = await pool.query<{ feature_flags: unknown }>(
      `SELECT ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags FROM teams WHERE id=$1`,
      [teamId],
    );
    if (!isChatV1Enabled(flags.rows[0]?.feature_flags)) throw new NotFoundError("chat", "not_found");
    return handler(req, ctx);
  };
}
