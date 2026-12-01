import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";

/**
 * What a team member sees of their teammates' work, set by their team group
 * (`team_groups.viewer_scope`, migration 368):
 * - `all` — everything in the team, private projects included (as a viewer);
 * - `team` — the team's shared work: what every member saw before groups;
 * - `own` — only their own work and what is shared with them directly.
 * A member outside any group is `team`. Owners, admins and platform admins see
 * the whole team whatever this says (see {@link seesWholeTeam}).
 */
export const VIEWER_SCOPES = ["all", "team", "own"] as const;
export type ViewerScope = (typeof VIEWER_SCOPES)[number];

export function isViewerScope(raw: unknown): raw is ViewerScope {
  return typeof raw === "string" && (VIEWER_SCOPES as readonly string[]).includes(raw);
}

/**
 * Reads a scope the database returned. Fails closed: a value this code does not
 * know (a scope added later) is read as `own`, never as more.
 */
export function parseViewerScope(raw: unknown): ViewerScope {
  return isViewerScope(raw) ? raw : "own";
}

/**
 * SQL text: the viewer scope of `userIdSql` in `teamIdSql` — their group's, or
 * `team` when they are in no group (or not in the team; callers gate membership
 * themselves). Both arguments are trusted SQL expressions (a column or `$n`),
 * never user input.
 */
export function viewerScopeSql(teamIdSql: string, userIdSql: string): string {
  return `COALESCE((
    SELECT scope_group.viewer_scope
      FROM memberships scope_member
      JOIN team_groups scope_group
        ON scope_group.id = scope_member.group_id AND scope_group.team_id = scope_member.team_id
     WHERE scope_member.team_id = ${teamIdSql}
       AND scope_member.user_id = ${userIdSql}
  ), 'team')`;
}

/** The people deriveProjectAccessRole makes owner of every project in their current team. */
export function seesWholeTeam(ctx: Pick<AuthContext, "userRole" | "teamRole">): boolean {
  return ctx.userRole === "admin" || ctx.teamRole === "owner" || ctx.teamRole === "admin";
}

/**
 * Whether the actor may see work a teammate made in `teamId` outside a project —
 * team chats with no project, video projects, schedules, the roster and pending
 * invites (project access already follows the scope in deriveProjectAccessRole).
 * Everyone may, except a member whose group sees only their own work.
 */
export async function canSeeTeammatesWork(
  pool: Pick<PgPool, "query">,
  teamId: string,
  ctx: Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">,
): Promise<boolean> {
  if (ctx.userRole === "admin") return true;
  if (ctx.teamId === teamId && seesWholeTeam(ctx)) return true;
  // Nobody signed in sees nobody's work.
  if (!ctx.userId) return false;
  const result = await pool.query<{ role: string | null; viewer_scope: string }>(
    `SELECT (SELECT m.role FROM memberships m WHERE m.team_id = $1 AND m.user_id = $2) AS role,
            ${viewerScopeSql("$1", "$2")} AS viewer_scope`,
    [teamId, ctx.userId],
  );
  const row = result.rows[0];
  if (row?.role === "owner" || row?.role === "admin") return true;
  return viewerScopeOf(row) !== "own";
}

/** Single-user form for paths that act on someone's behalf outside a request. */
export async function loadViewerScope(
  pool: Pick<PgPool, "query">,
  teamId: string,
  userId: string | null,
): Promise<ViewerScope> {
  // An unknown person gets the narrowest rule.
  if (!userId) return "own";
  const result = await pool.query<{ viewer_scope: string }>(`SELECT ${viewerScopeSql("$1", "$2")} AS viewer_scope`, [
    teamId,
    userId,
  ]);
  return viewerScopeOf(result.rows[0]);
}

/**
 * The scope a FROM-less `viewerScopeSql` select returned. Such a select always
 * returns its one row, with `team` for a person in no group; only a scope value
 * this code does not know fails closed (parseViewerScope).
 */
function viewerScopeOf(row: { viewer_scope: string } | undefined): ViewerScope {
  return row ? parseViewerScope(row.viewer_scope) : "team";
}
