import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  accessRoleAllows,
  authorizeProjectForActor,
  authorizeTaskAccess,
  effectiveCollaboratorSql,
  legacyCreatorTaskExistsSql,
  teamMembershipSql,
} from "./collaboration.ts";
import { viewerScopeSql } from "./viewer-scope.ts";

export const CHAT_ONLY_TASK_KINDS = ["dm", "group_chat", "thread"] as const;
export const CHAT_ACCESS_CODES = {
  VIEW_ONLY: "VIEW_ONLY",
  AGENT_NOT_ALLOWED: "AGENT_NOT_ALLOWED",
  NOT_A_MEMBER: "NOT_A_MEMBER",
  NOT_CONNECTED: "NOT_CONNECTED",
} as const;

export function legacyTaskKindSql(alias: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias)) throw new Error("Invalid task SQL alias");
  // Future task kinds remain board tasks; only these conversation kinds are excluded.
  return `${alias}.kind NOT IN ('dm','group_chat','thread')`;
}

export function requireLegacyTaskKind(task: { kind?: string }, options: { allowThread?: boolean } = {}): boolean {
  return (
    !CHAT_ONLY_TASK_KINDS.some((kind) => kind === task.kind) || (options.allowThread === true && task.kind === "thread")
  );
}

export interface ChatAccessSeed {
  id: string;
  kind: string;
  projectId: string | null;
  teamId: string | null;
  createdBy: string | null;
  parentTaskId: string | null;
}

type Actor = Pick<AuthContext, "userId" | "userRole" | "teamId" | "teamRole">;
type Database = Pick<PgPool, "query">;

async function activeMember(pool: Database, chatId: string, userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const result = await pool.query("SELECT 1 FROM task_members WHERE task_id=$1 AND user_id=$2 AND left_at IS NULL", [
    chatId,
    userId,
  ]);
  return result.rows.length > 0;
}

export async function canOpenChat(pool: Database, chat: ChatAccessSeed, me: Actor): Promise<boolean> {
  if (chat.kind === "agent") return authorizeTaskAccess(pool, chat, me);
  if (chat.kind === "dm") return activeMember(pool, chat.id, me.userId);
  if (chat.kind === "group_chat") {
    // A group belongs to its team: members of the group who are still in that team open it.
    // Its optional project gates only agent runs and files (canEditChat), never the conversation.
    if (!chat.teamId || !(await activeMember(pool, chat.id, me.userId))) return false;
    if (me.userRole === "admin") return true;
    const membership = await pool.query("SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2", [
      chat.teamId,
      me.userId,
    ]);
    return membership.rows.length > 0;
  }
  if (chat.kind === "thread" && chat.parentTaskId) {
    // A thread is an agent run inside a project: its files, transcript and artifacts are the
    // project's, so besides the group it needs view access to that project. The group itself
    // stays open to members who cannot see the project.
    if (!chat.projectId || !accessRoleAllows(await authorizeProjectForActor(pool, chat.projectId, me), "view"))
      return false;
    const parent = await pool.query<{
      id: string;
      kind: string;
      project_id: string | null;
      team_id: string | null;
      created_by: string | null;
    }>("SELECT id,kind,project_id,team_id,created_by FROM tasks WHERE id=$1 AND kind='group_chat'", [
      chat.parentTaskId,
    ]);
    const row = parent.rows[0];
    return row
      ? canOpenChat(
          pool,
          {
            id: row.id,
            kind: row.kind,
            projectId: row.project_id,
            teamId: row.team_id,
            createdBy: row.created_by,
            parentTaskId: null,
          },
          me,
        )
      : false;
  }
  return false;
}

export async function canEditChat(pool: Database, chat: ChatAccessSeed, me: Actor): Promise<boolean> {
  if (chat.kind === "agent") return authorizeTaskAccess(pool, chat, me, "edit");
  if (chat.kind === "dm" || !(await canOpenChat(pool, chat, me))) return false;
  // A thread keeps the project its run started in, even after its group connects another one.
  if (!chat.projectId) return false;
  return accessRoleAllows(await authorizeProjectForActor(pool, chat.projectId, me), "edit");
}

/**
 * The project a group's agents work in, or null: none connected, or the connected one was
 * deleted (projects are archived, not removed, so the id stays). An archived project counts as
 * none everywhere, so any member can connect a live one.
 */
export async function liveGroupProjectId(pool: Database, chat: ChatAccessSeed): Promise<string | null> {
  if (!chat.projectId) return null;
  const live = await pool.query("SELECT 1 FROM projects WHERE id=$1 AND status='active'", [chat.projectId]);
  return live.rows.length ? chat.projectId : null;
}

/**
 * Group housekeeping, separate from canEditChat: any member renames the group, adds
 * people and connects a project; only the group owner or a team owner/admin removes
 * someone else or changes a connected project. Only group chats have these rights; a thread
 * gets none of its own.
 */
type GroupManagementRights = { manage: boolean; moderate: boolean };
const NO_GROUP_RIGHTS: GroupManagementRights = { manage: false, moderate: false };
export async function groupManagementRights(
  pool: Database,
  chat: ChatAccessSeed,
  me: Actor,
): Promise<GroupManagementRights> {
  if (chat.kind !== "group_chat" || !(await canOpenChat(pool, chat, me))) return NO_GROUP_RIGHTS;
  const row = (
    await pool.query<{ group_role: string | null; team_role: string | null }>(
      `SELECT (SELECT role FROM task_members WHERE task_id=$1 AND user_id=$2 AND left_at IS NULL) AS group_role,
              (SELECT role FROM memberships WHERE team_id=$3 AND user_id=$2) AS team_role`,
      [chat.id, me.userId, chat.teamId],
    )
  ).rows[0];
  const moderate =
    me.userRole === "admin" || row?.group_role === "owner" || row?.team_role === "owner" || row?.team_role === "admin";
  return { manage: true, moderate };
}

/** SQL twin of canOpenChat for set-based feeds; userParam must be a bind parameter. */
export function chatVisibleToUserSql(alias: string, userParam: string, knownKind?: string): string {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(alias) || !/^\$[1-9][0-9]*$/.test(userParam)) {
    throw new Error("Chat visibility requires a trusted alias and bound user parameter");
  }
  const projectView = (project: string) => projectVisibleToChatUserSql(project, userParam);
  const member = (task: string) =>
    `EXISTS (SELECT 1 FROM task_members cv_member WHERE cv_member.task_id=${task} AND cv_member.user_id=${userParam} AND cv_member.left_at IS NULL)`;
  const teamMember = (team: string) =>
    `EXISTS (SELECT 1 FROM users cv_gu WHERE cv_gu.id=${userParam} AND (cv_gu.role='admin' OR EXISTS (SELECT 1 FROM memberships cv_gm WHERE cv_gm.team_id=${team} AND cv_gm.user_id=cv_gu.id)))`;
  const group = (task: string, team: string) => `(${member(task)} AND ${teamMember(team)})`;
  const branches: Record<string, string> = {
    dm: `${member(`${alias}.id`)}`,
    group_chat: `${group(`${alias}.id`, `${alias}.team_id`)}`,
    thread: `(${alias}.project_id IS NOT NULL AND ${projectView(`${alias}.project_id`)} AND EXISTS (SELECT 1 FROM tasks cv_parent WHERE cv_parent.id=${alias}.parent_task_id AND cv_parent.kind='group_chat' AND ${group("cv_parent.id", "cv_parent.team_id")}))`,
    agent: `EXISTS (SELECT 1 FROM users cv_actor WHERE cv_actor.id=${userParam} AND (
      cv_actor.role='admin'
      OR (${alias}.project_id IS NOT NULL AND ${projectView(`${alias}.project_id`)})
      OR (${alias}.project_id IS NULL AND (
        (${alias}.team_id=cv_actor.team_id AND EXISTS (SELECT 1 FROM memberships cv_team WHERE cv_team.team_id=${alias}.team_id AND cv_team.user_id=cv_actor.id AND (${alias}.created_by=cv_actor.id OR cv_team.role IN ('owner','admin') OR ${viewerScopeSql(`${alias}.team_id`, "cv_actor.id")} <> 'own')))
        OR (${alias}.created_by=cv_actor.id AND (${alias}.team_id IS NULL OR ${teamMembershipSql(`${alias}.team_id`, "cv_actor.id")}))
      ))
    ))`,
  };
  // Every specialized expression still checks the row kind: an outdated seed fails closed.
  const selected =
    knownKind === undefined
      ? Object.entries(branches)
      : Object.entries(branches).filter(([kind]) => kind === knownKind);
  return `(CASE ${alias}.kind ${selected.map(([kind, sql]) => `WHEN '${kind}' THEN ${sql}`).join(" ")} ELSE false END)`;
}

export type ChatDenialCode = (typeof CHAT_ACCESS_CODES)[keyof typeof CHAT_ACCESS_CODES];
export type ChatAccessDecision = { ok: true } | { ok: false; code: ChatDenialCode };

/** Canonical people-send denial expression, shared by authorization and the atomic send loader. */
export function chatSendDenialSql(alias: string, userParam: string, knownKind?: string): string {
  const visible = chatVisibleToUserSql(alias, userParam, knownKind);
  if (knownKind !== undefined && knownKind !== "dm") return `CASE WHEN ${visible} THEN NULL ELSE 'NOT_A_MEMBER' END`;
  return `CASE WHEN NOT ${visible} THEN 'NOT_A_MEMBER'
    WHEN ${alias}.kind='dm' AND NOT EXISTS (
      SELECT 1 FROM task_members peer WHERE peer.task_id=${alias}.id AND peer.user_id<>${userParam} AND peer.left_at IS NULL
      AND (EXISTS(SELECT 1 FROM memberships mine JOIN memberships theirs ON theirs.team_id=mine.team_id WHERE mine.user_id=${userParam} AND theirs.user_id=peer.user_id)
        OR EXISTS(SELECT 1 FROM projects cv_common WHERE cv_common.status='active'
          AND ${projectVisibleToChatUserSql("cv_common.id", userParam)} AND ${projectVisibleToChatUserSql("cv_common.id", "peer.user_id")}))
    ) THEN 'NOT_CONNECTED' ELSE NULL END`;
}
/** People-message permission is separate from canEditChat, which gates agent execution. */
export async function canSendChat(pool: Database, chat: ChatAccessSeed, me: Actor): Promise<ChatAccessDecision> {
  const row = (
    await pool.query<{ denial: ChatDenialCode | null }>(
      `SELECT ${chatSendDenialSql("chat", "$2", chat.kind)} AS denial FROM tasks chat WHERE chat.id=$1 AND chat.archived_at IS NULL`,
      [chat.id, me.userId],
    )
  ).rows[0];
  return !row
    ? { ok: false, code: CHAT_ACCESS_CODES.NOT_A_MEMBER }
    : row.denial
      ? { ok: false, code: row.denial }
      : { ok: true };
}

export async function chatEditDecision(pool: Database, chat: ChatAccessSeed, me: Actor): Promise<ChatAccessDecision> {
  if (!(await canOpenChat(pool, chat, me))) return { ok: false, code: CHAT_ACCESS_CODES.NOT_A_MEMBER };
  if (!(await canEditChat(pool, chat, me))) return { ok: false, code: CHAT_ACCESS_CODES.VIEW_ONLY };
  return { ok: true };
}

/** Internal trusted SQL expressions; mirrors deriveProjectAccessRole for set queries. */
export function projectVisibleToChatUserSql(project: string, userParam: string): string {
  return `EXISTS (
    SELECT 1 FROM projects cv_p
    JOIN users cv_u ON cv_u.id=${userParam}
    LEFT JOIN memberships cv_m ON cv_m.team_id=cv_p.team_id AND cv_m.user_id=cv_u.id
    LEFT JOIN project_collaborators cv_pc ON cv_pc.project_id=cv_p.id AND cv_pc.user_id=cv_u.id
      AND ${effectiveCollaboratorSql("cv_pc", "cv_u.id")}
    WHERE cv_p.id=${project} AND cv_p.status='active' AND (
      cv_u.role='admin' OR (cv_m.user_id IS NOT NULL AND (
        cv_p.created_by=cv_u.id OR cv_pc.user_id IS NOT NULL
        OR (cv_u.team_id=cv_p.team_id AND (
          cv_m.role IN ('owner','admin') OR (
            ${viewerScopeSql("cv_p.team_id", "cv_u.id")} <> 'own'
            AND (cv_p.visibility='team' OR ${viewerScopeSql("cv_p.team_id", "cv_u.id")}='all')
          )
        )) OR (cv_u.team_id IS DISTINCT FROM cv_p.team_id AND ${legacyCreatorTaskExistsSql("cv_p.id", "cv_u.id")})
      ))
    ))`;
}
