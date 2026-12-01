import { legacyTaskKindSql } from "@/projects/chat-access.ts";

/**
 * Team groups (migration 368): the team owner splits members into groups and
 * gives each group its rules — what its members see of teammates' work
 * (`viewer_scope`, enforced in projects/viewer-scope.ts), its own signup link,
 * and the budget its newcomers start with. A group's Codex route
 * (`codex_route`) is a platform admin's alone.
 *
 * Owners and admins see the whole team whatever a group says, so only members
 * are grouped (the table's CHECK), and a group with people in it cannot be
 * deleted: deleting must never widen what they see.
 */

import {
  CODEX_ROUTE_ADMIN_ONLY_MESSAGE,
  CODEX_ROUTES,
  type CodexRoute,
  codexRouteOnWire,
} from "@/agent/provider-auth/managed-codex-route.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { canManageTeamSettings, parseMoneyOrNull, parseNewMemberBudget } from "@/api/routes/team-settings.ts";
import { jsonResponse } from "@/api/utils.ts";
import { refuseCanary } from "@/auth/canary.ts";
import { type InternalAdmissionMode, requirePublicAdmission } from "@/auth/internal-admission.ts";
import type { PgPool } from "@/db/pool.ts";
import { isViewerScope, VIEWER_SCOPES, type ViewerScope } from "@/projects/viewer-scope.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/shared/index.ts";
import { isValidUUID } from "@/shared/validation.ts";

export const TEAM_GROUP_CODEX_ROUTES = CODEX_ROUTES;
export type TeamGroupCodexRoute = CodexRoute;

const GROUP_NAME_MAX_LENGTH = 60;

export { CODEX_ROUTE_ADMIN_ONLY_MESSAGE };

interface TeamGroupRow {
  id: string;
  name: string;
  viewer_scope: string;
  join_code: string | null;
  new_member_budget_usd: string | number | null;
  codex_route: string;
  member_count: number;
}

const TEAM_GROUP_COLUMNS_SQL = `g.id::text, g.name, g.viewer_scope, g.join_code::text, g.new_member_budget_usd,
       g.codex_route,
       (SELECT COUNT(*)::integer FROM memberships gm WHERE gm.group_id = g.id) AS member_count`;

function toGroupWire(row: TeamGroupRow) {
  return {
    id: row.id,
    name: row.name,
    viewer_scope: row.viewer_scope,
    join_code: row.join_code,
    new_member_budget_usd: parseMoneyOrNull(row.new_member_budget_usd),
    codex_route: codexRouteOnWire(row.codex_route),
    member_count: row.member_count,
  };
}

function requireGroupManager(ctx: AuthContext): string {
  if (!canManageTeamSettings(ctx) || !ctx.teamId) throw new ForbiddenError("Only the team owner manages groups");
  return ctx.teamId;
}

function parseName(raw: unknown): string {
  const name = typeof raw === "string" ? raw.trim() : "";
  if (!name || name.length > GROUP_NAME_MAX_LENGTH) {
    throw new ValidationError(`name must be 1 to ${GROUP_NAME_MAX_LENGTH} characters`, { name: "invalid" });
  }
  return name;
}

function parseScope(raw: unknown): ViewerScope {
  if (!isViewerScope(raw)) {
    throw new ValidationError(`viewer_scope must be one of: ${VIEWER_SCOPES.join(", ")}`, { viewer_scope: "invalid" });
  }
  return raw;
}

function parseCodexRoute(raw: unknown, ctx: AuthContext): TeamGroupCodexRoute {
  if (!TEAM_GROUP_CODEX_ROUTES.some((route) => route === raw)) {
    throw new ValidationError(`codex_route must be ${TEAM_GROUP_CODEX_ROUTES.join(" or ")}`, {
      codex_route: "invalid",
    });
  }
  if (ctx.userRole !== "admin") throw new ForbiddenError(CODEX_ROUTE_ADMIN_ONLY_MESSAGE);
  return raw as TeamGroupCodexRoute;
}

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("Request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "23505";
}

export function createTeamGroupHandlers(pool: PgPool, internalAdmissionMode: InternalAdmissionMode = "public") {
  async function loadGroup(teamId: string, groupId: string): Promise<TeamGroupRow> {
    if (!isValidUUID(groupId)) throw new NotFoundError("Group", groupId);
    const result = await pool.query<TeamGroupRow>(
      `SELECT ${TEAM_GROUP_COLUMNS_SQL} FROM team_groups g WHERE g.id = $1 AND g.team_id = $2`,
      [groupId, teamId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundError("Group", groupId);
    return row;
  }

  /** GET /teams/groups */
  async function handleList(_req: Request, ctx: AuthContext): Promise<Response> {
    const teamId = requireGroupManager(ctx);
    const result = await pool.query<TeamGroupRow>(
      `SELECT ${TEAM_GROUP_COLUMNS_SQL} FROM team_groups g WHERE g.team_id = $1 ORDER BY lower(g.name), g.id`,
      [teamId],
    );
    return jsonResponse({ groups: result.rows.map(toGroupWire) });
  }

  /** POST /teams/groups */
  async function handleCreate(req: Request, ctx: AuthContext): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    const teamId = requireGroupManager(ctx);
    const body = await readBody(req);
    const name = parseName(body.name);
    const viewerScope = body.viewer_scope === undefined ? "team" : parseScope(body.viewer_scope);
    const budget = body.new_member_budget_usd === undefined ? null : parseNewMemberBudget(body.new_member_budget_usd);
    const codexRoute = body.codex_route === undefined ? "standard" : parseCodexRoute(body.codex_route, ctx);
    try {
      const inserted = await pool.query<{ id: string }>(
        `INSERT INTO team_groups (team_id, name, viewer_scope, new_member_budget_usd, codex_route)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id::text`,
        [teamId, name, viewerScope, budget, codexRoute],
      );
      const id = inserted.rows[0]?.id;
      if (!id) throw new Error("team group insert returned no row");
      return jsonResponse({ group: toGroupWire(await loadGroup(teamId, id)) }, 201);
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError("A group with this name already exists");
      throw error;
    }
  }

  /** PATCH /teams/groups/:id — any of name, viewer_scope, new_member_budget_usd, codex_route. */
  async function handleUpdate(req: Request, ctx: AuthContext, groupId: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    const teamId = requireGroupManager(ctx);
    await loadGroup(teamId, groupId);
    const body = await readBody(req);
    const sets: string[] = [];
    const params: unknown[] = [groupId, teamId];
    const set = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (body.name !== undefined) set("name", parseName(body.name));
    if (body.viewer_scope !== undefined) set("viewer_scope", parseScope(body.viewer_scope));
    if (body.new_member_budget_usd !== undefined) {
      set("new_member_budget_usd", parseNewMemberBudget(body.new_member_budget_usd));
    }
    if (body.codex_route !== undefined) set("codex_route", parseCodexRoute(body.codex_route, ctx));
    if (sets.length === 0) throw new ValidationError("Nothing to change");
    try {
      await pool.query(
        `UPDATE team_groups SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $1 AND team_id = $2`,
        params,
      );
    } catch (error) {
      if (isUniqueViolation(error)) throw new ConflictError("A group with this name already exists");
      throw error;
    }
    return jsonResponse({ group: toGroupWire(await loadGroup(teamId, groupId)) });
  }

  /** DELETE /teams/groups/:id — only an empty group: deleting must never widen what its members see. */
  async function handleDelete(_req: Request, ctx: AuthContext, groupId: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    const teamId = requireGroupManager(ctx);
    const group = await loadGroup(teamId, groupId);
    if (group.member_count > 0) {
      throw new ConflictError(
        `Move its ${group.member_count} ${group.member_count === 1 ? "member" : "members"} first`,
      );
    }
    try {
      await pool.query(`DELETE FROM team_groups WHERE id = $1 AND team_id = $2`, [groupId, teamId]);
    } catch (error) {
      // A member joined between the count and the delete (the foreign key restricts).
      if ((error as { code?: string } | null)?.code === "23503") throw new ConflictError("Move its members first");
      throw error;
    }
    return new Response(null, { status: 204 });
  }

  /** POST /teams/groups/:id/join-code — a new signup link; the old one stops working. */
  async function handleGenerateJoinCode(_req: Request, ctx: AuthContext, groupId: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    requirePublicAdmission(internalAdmissionMode);
    const teamId = requireGroupManager(ctx);
    await loadGroup(teamId, groupId);
    const result = await pool.query<{ join_code: string }>(
      `UPDATE team_groups SET join_code = gen_random_uuid(), updated_at = NOW()
        WHERE id = $1 AND team_id = $2
        RETURNING join_code::text`,
      [groupId, teamId],
    );
    return jsonResponse({ joinCode: result.rows[0]?.join_code ?? null });
  }

  /** DELETE /teams/groups/:id/join-code */
  async function handleDeleteJoinCode(_req: Request, ctx: AuthContext, groupId: string): Promise<Response> {
    refuseCanary(ctx, "manage_team");
    const teamId = requireGroupManager(ctx);
    await loadGroup(teamId, groupId);
    await pool.query(`UPDATE team_groups SET join_code = NULL, updated_at = NOW() WHERE id = $1 AND team_id = $2`, [
      groupId,
      teamId,
    ]);
    return jsonResponse({ message: "Join code deleted" });
  }

  return {
    handleList,
    handleCreate,
    handleUpdate,
    handleDelete,
    handleGenerateJoinCode,
    handleDeleteJoinCode,
  };
}

/** The team and group a signup link opens: the team's own link, or one of its groups'. */
export interface JoinCodeTarget {
  teamId: string;
  teamName: string;
  groupId: string | null;
  groupName: string | null;
}

export async function resolveJoinCode(pool: Pick<PgPool, "query">, joinCode: string): Promise<JoinCodeTarget | null> {
  // Every link is a UUID; anything else opens nothing (and never reaches the uuid columns).
  if (!isValidUUID(joinCode)) return null;
  // The team's own link first, then a group's.
  const team = await pool.query<{ id: string; name: string }>(`SELECT id::text, name FROM teams WHERE join_code = $1`, [
    joinCode,
  ]);
  const teamRow = team.rows[0];
  if (teamRow) return { teamId: teamRow.id, teamName: teamRow.name, groupId: null, groupName: null };
  const group = await pool.query<{ team_id: string; team_name: string; group_id: string; group_name: string }>(
    `SELECT t.id::text AS team_id, t.name AS team_name, g.id::text AS group_id, g.name AS group_name
       FROM team_groups g JOIN teams t ON t.id = g.team_id
      WHERE g.join_code = $1::uuid`,
    [joinCode],
  );
  const row = group.rows[0];
  return row
    ? { teamId: row.team_id, teamName: row.team_name, groupId: row.group_id, groupName: row.group_name }
    : null;
}

/**
 * PATCH /teams/members/:userId with `group_id` (alone): move a member into a
 * group, or out of every group with null. Only members are grouped. A member
 * with no spending limit takes the group's starting budget, the same rule as
 * joining through the group's link. The answer counts the member's own chats in
 * the Default Project, which a group that sees only their own work hides from them.
 */
export async function moveMemberToGroup(
  pool: PgPool,
  ctx: AuthContext,
  targetUserId: string,
  rawGroupId: unknown,
): Promise<Response> {
  refuseCanary(ctx, "manage_team");
  const teamId = requireGroupManager(ctx);
  if (rawGroupId !== null && (typeof rawGroupId !== "string" || !isValidUUID(rawGroupId))) {
    throw new ValidationError("group_id must be a group id or null", { group_id: "invalid" });
  }
  const groupId = rawGroupId as string | null;
  const target = await pool.query<{ role: string }>(
    `SELECT role FROM memberships WHERE user_id = $1 AND team_id = $2`,
    [targetUserId, teamId],
  );
  const role = target.rows[0]?.role;
  if (!role) throw new NotFoundError("Member", targetUserId);
  if (role !== "member" && groupId !== null) {
    throw new ValidationError("Owners and admins see the whole team, so only members join a group");
  }
  const group = groupId
    ? (
        await pool.query<{ viewer_scope: string }>(
          `SELECT viewer_scope FROM team_groups WHERE id = $1 AND team_id = $2`,
          [groupId, teamId],
        )
      ).rows[0]
    : null;
  if (groupId && !group) throw new NotFoundError("Group", groupId);

  // A moved member's starting budget counts from now, like a limit set by hand:
  // what they spent before the move is not held against it. (A link joiner's
  // counts from the team's start, migration 356, so leaving and rejoining does
  // not refill it.) The role is checked again here: a promotion racing this move
  // must not end in a grouped owner.
  const moved = await pool.query<{ spend_limit_usd: string | null }>(
    `UPDATE memberships m
        SET group_id = $3::uuid,
            spend_limit_usd = COALESCE(m.spend_limit_usd, g.new_member_budget_usd),
            spend_limit_since = CASE
              WHEN m.spend_limit_usd IS NULL AND g.new_member_budget_usd IS NOT NULL THEN NOW()
              ELSE m.spend_limit_since
            END
       FROM (SELECT 1) one
       LEFT JOIN team_groups g ON g.id = $3::uuid AND g.team_id = $2
      WHERE m.user_id = $1 AND m.team_id = $2 AND ($3::uuid IS NULL OR m.role = 'member')
      RETURNING m.spend_limit_usd::text`,
    [targetUserId, teamId, groupId],
  );
  if ((moved.rowCount ?? 0) === 0) {
    const still = await pool.query(`SELECT 1 FROM memberships WHERE user_id = $1 AND team_id = $2`, [
      targetUserId,
      teamId,
    ]);
    if ((still.rowCount ?? 0) === 0) throw new NotFoundError("Member", targetUserId);
    throw new ValidationError("Owners and admins see the whole team, so only members join a group");
  }

  const hidden =
    group?.viewer_scope === "own"
      ? ((
          await pool.query<{ count: number }>(
            `SELECT COUNT(*)::integer AS count
               FROM (SELECT * FROM tasks t WHERE ${legacyTaskKindSql("t")}) t
               JOIN projects p ON p.id = t.project_id AND p.kind = 'inbox'
              WHERE t.team_id = $1 AND t.created_by = $2 AND p.created_by IS DISTINCT FROM $2`,
            [teamId, targetUserId],
          )
        ).rows[0]?.count ?? 0)
      : 0;
  // The limit as it stands after the move, so the member's card can show a starting
  // budget the move just gave them (it counts from now, so nothing is spent yet).
  return jsonResponse({
    group_id: groupId,
    hidden_default_project_chats: hidden,
    spend_limit_usd: parseMoneyOrNull(moved.rows[0]?.spend_limit_usd ?? null),
  });
}
