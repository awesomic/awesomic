import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { type ChatAccessSeed, groupManagementRights, liveGroupProjectId } from "@/projects/chat-access.ts";
import { accessRoleAllows, loadProjectAccessRoles, resolveProjectAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { isValidUUID } from "@/shared/validation.ts";

/** The two system lines a project change writes; migration 410 admits exactly these. */
export const GROUP_PROJECT_EVENTS = {
  Connected: "project_connected",
  Disconnected: "project_disconnected",
} as const;

interface GroupProjectChange {
  chatId: string;
  projectId: string | null;
  changed: boolean;
}

/**
 * Connects, changes or disconnects the project a group's agent runs work in. Any member
 * connects a project to a group without one; changing or disconnecting a connected project
 * takes the group owner or a team owner/admin. Whoever connects a project must be able to edit
 * it, and it must belong to the group's team. Existing threads keep the project their run
 * started in.
 */
export async function setGroupProject(
  pool: Pick<PgPool, "connect">,
  ctx: AuthContext,
  chatId: string,
  rawProjectId: unknown,
): Promise<GroupProjectChange> {
  if (!isValidUUID(chatId)) throw new ValidationError("chat id must be a UUID");
  if (rawProjectId !== null && (typeof rawProjectId !== "string" || !isValidUUID(rawProjectId)))
    throw new ValidationError("project_id must be a UUID or null");
  const projectId = rawProjectId as string | null;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const chat = (
      await client.query<ChatAccessSeed>(
        `SELECT id,kind,project_id AS "projectId",team_id AS "teamId",created_by AS "createdBy",parent_task_id AS "parentTaskId"
           FROM tasks WHERE id=$1 AND kind='group_chat' AND archived_at IS NULL FOR UPDATE`,
        [chatId],
      )
    ).rows[0];
    if (!chat) throw new NotFoundError("group chat", "not_found");
    const rights = await groupManagementRights(client, chat, ctx);
    if (!rights.manage) throw new NotFoundError("group chat", "not_found");
    // An archived project counts as none: any member may connect a live one in its place.
    const current = await liveGroupProjectId(client, chat);
    if (chat.projectId === projectId && (current !== null || projectId === null)) {
      await client.query("COMMIT");
      return { chatId, projectId, changed: false };
    }
    if (current !== null && !rights.moderate)
      throw new ForbiddenError("Only the group owner or a team admin can change the project");
    let projectName: string | null = null;
    if (projectId) {
      const access = await resolveProjectAccess(client, projectId, ctx);
      if (!access || access.role === "none" || access.teamId !== chat.teamId)
        throw new NotFoundError("project", "not_found");
      if (!accessRoleAllows(access.role, "edit")) throw new ForbiddenError("You can only view this project");
      const project = await client.query<{ name: string }>(
        "SELECT name FROM projects WHERE id=$1 AND status='active' FOR SHARE",
        [projectId],
      );
      if (!project.rows[0]) throw new NotFoundError("project", "not_found");
      projectName = project.rows[0].name;
    }
    await client.query("UPDATE tasks SET project_id=$2,updated_at=now() WHERE id=$1", [chatId, projectId]);
    await client.query(
      `INSERT INTO chat_messages(task_id,kind,metadata) VALUES($1,'system',
        jsonb_strip_nulls(jsonb_build_object('event',$2::text,'by',$3::text,'project_id',$4::text,'project_name',$5::text)))`,
      [
        chatId,
        projectId ? GROUP_PROJECT_EVENTS.Connected : GROUP_PROJECT_EVENTS.Disconnected,
        ctx.userId,
        projectId,
        projectName,
      ],
    );
    await client.query("COMMIT");
    return { chatId, projectId, changed: true };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The projects a member could connect to the group: active standard projects in the group's
 * team, newest first, that the viewer can edit. Read from the group rather than the viewer's
 * current team, so a group the viewer reaches from another team still lists its own projects.
 * `chat` comes from `loadChatForPerson`, which already proved the viewer may open it.
 */
export async function listConnectableGroupProjects(
  pool: Pick<PgPool, "query">,
  ctx: AuthContext,
  chat: ChatAccessSeed,
): Promise<{ id: string; name: string }[]> {
  if (chat.kind !== "group_chat" || !chat.teamId) throw new NotFoundError("group chat", "not_found");
  const { rows } = await pool.query<{ id: string; name: string }>(
    `SELECT id::text AS id, name FROM projects
      WHERE team_id=$1 AND status='active' AND kind='standard' ORDER BY updated_at DESC`,
    [chat.teamId],
  );
  const roles = await loadProjectAccessRoles(
    pool,
    rows.map((row) => row.id),
    ctx,
  );
  return rows.filter((row) => accessRoleAllows(roles.get(row.id) ?? "none", "edit"));
}
