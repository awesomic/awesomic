/**
 * Creator blocks (Apple App Review guideline 1.2): a signed-in viewer blocks
 * the creator of public work they see, and stops seeing that creator's work in
 * Trends and on their profile (`notBlockedByViewer`).
 *
 * POST   /user-blocks           — block the creator of a public target. (auth)
 * GET    /user-blocks           — the viewer's blocked creators. (auth)
 * DELETE /user-blocks/:userId   — unblock. (auth)
 *
 * Every block also files an open report ("Blocked this creator.") in the admin
 * review queue, so the team hears about it.
 *
 * The viewer names the work, never the creator: the creator is resolved here
 * from the same public target rows content reports use, so a creator with a
 * private profile can be blocked without exposing who they are.
 */

import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/index.ts";
import { isOneOf, PUBLIC_CONTENT_OWNER_SQL } from "./content-reports.ts";

const INPUT_FIELDS = new Set(["target_type", "target_id"]);
/** The note on the report a block files, so the team sees blocks in the same review queue. */
export const BLOCK_REPORT_NOTE = "Blocked this creator.";
const BLOCK_LIST_LIMIT = 500;
/**
 * Work that names exactly one creator. A shared agent preview is left out on
 * purpose: its share row belongs to the session, not to one collaborator.
 */
export const BLOCKABLE_TARGET_TYPES = ["gallery_item", "user_profile"] as const;
type BlockableTargetType = (typeof BLOCKABLE_TARGET_TYPES)[number];

export interface UserBlockInput {
  targetType: BlockableTargetType;
  targetId: string;
}

export function parseUserBlockInput(raw: Record<string, unknown>): UserBlockInput {
  const unknown = Object.keys(raw).find((key) => !INPUT_FIELDS.has(key));
  if (unknown) throw new ValidationError(`Unknown field: ${unknown}`, { [unknown]: "unknown field" });
  if (!isOneOf(BLOCKABLE_TARGET_TYPES, raw.target_type)) {
    throw new ValidationError("target_type is not blockable", { target_type: "invalid" });
  }
  if (typeof raw.target_id !== "string" || !isValidUUID(raw.target_id)) {
    throw new ValidationError("target_id must be a UUID", { target_id: "invalid" });
  }
  return { targetType: raw.target_type, targetId: raw.target_id.toLowerCase() };
}

export function createUserBlockHandlers(pool: PgPool) {
  async function create(req: Request, ctx: AuthContext): Promise<Response> {
    const input = parseUserBlockInput(await readJsonBody(req, { maxBytes: 1024 }));
    const target = await pool.query<{ owner_id: string | null }>(PUBLIC_CONTENT_OWNER_SQL[input.targetType], [
      input.targetId,
    ]);
    const creator = target.rows[0]?.owner_id;
    // Awesomic's own Trends items have no creator to block.
    if (!creator) throw new NotFoundError("creator", input.targetId);
    if (creator === ctx.userId) {
      throw new ValidationError("You can't block yourself", { target_id: "own content" });
    }
    // One statement: a new block and its open report for the admin review queue land
    // together, so every block notifies the team (App Review 1.2). The report is
    // written only from a newly inserted block, so a repeat block adds neither.
    const result = await pool.query<{ blocked: number }>(
      `WITH blocked AS (
         INSERT INTO user_blocks (blocker_id, blocked_id) VALUES ($1, $2)
         ON CONFLICT (blocker_id, blocked_id) DO NOTHING
         RETURNING 1
       ), reported AS (
         INSERT INTO content_reports (reporter_id, target_type, target_id, target_owner_id, reason, note)
         SELECT $1, $3, $4, $2, 'other', $5 FROM blocked
         ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open' DO NOTHING
       )
       SELECT COUNT(*)::int AS blocked FROM blocked`,
      [ctx.userId, creator, input.targetType, input.targetId, BLOCK_REPORT_NOTE],
    );
    return jsonResponse({ blocked: true }, result.rows[0]?.blocked ? 201 : 200);
  }

  async function list(_req: Request, ctx: AuthContext): Promise<Response> {
    // A private or disabled profile keeps its name private here too.
    const result = await pool.query(
      `SELECT ub.blocked_id AS user_id, ub.created_at,
              CASE WHEN u.profile_public = TRUE AND u.disabled = FALSE THEN u.name END AS name
         FROM user_blocks ub
         JOIN users u ON u.id = ub.blocked_id
        WHERE ub.blocker_id = $1
        ORDER BY ub.created_at DESC
        LIMIT $2`,
      [ctx.userId, BLOCK_LIST_LIMIT],
    );
    return jsonResponse({ blocks: result.rows });
  }

  async function remove(_req: Request, ctx: AuthContext, blockedId: string): Promise<Response> {
    await pool.query(`DELETE FROM user_blocks WHERE blocker_id = $1 AND blocked_id = $2`, [ctx.userId, blockedId]);
    return jsonResponse({ blocked: false });
  }

  return { create, list, remove };
}

export function createUserBlockRouteEntries(deps: {
  pool: PgPool;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}): RouteEntry<AuthContext>[] {
  const handlers = createUserBlockHandlers(deps.pool);
  const auth = (handler: AuthHandler) => withErrorHandler(deps.withAuth(handler));
  return [
    { id: "user-blocks.create", method: "POST", path: "/user-blocks", access: "auth", handler: auth(handlers.create) },
    { id: "user-blocks.list", method: "GET", path: "/user-blocks", access: "auth", handler: auth(handlers.list) },
    {
      id: "user-blocks.remove",
      method: "DELETE",
      path: "/user-blocks/:userId(uuid)",
      access: "auth",
      handler: (req, routeCtx) =>
        auth((authedReq, ctx) => handlers.remove(authedReq, ctx, routeCtx.params.userId ?? ""))(req),
    },
  ];
}
