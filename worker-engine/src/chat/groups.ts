import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { groupManagementRights } from "@/projects/chat-access.ts";
import { accessRoleAllows, resolveProjectAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import { loadChatForPerson } from "./messages.ts";
import { teamPeopleForChat } from "./people.ts";

export interface MemberChangeEvent {
  chat_id: string;
  user_id: string;
  op: "add" | "remove";
}
export interface GroupHooks {
  onMemberChange?: (event: MemberChangeEvent) => Promise<void>;
}
const log = createLogger("chat-groups");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function validateMemberIds(ids: readonly string[]): string[] {
  if (!Array.isArray(ids) || ids.length > 50 || ids.some((id) => typeof id !== "string" || !UUID.test(id))) {
    throw new ValidationError("member ids must contain at most 50 user UUIDs");
  }
  return [...new Set(ids)];
}
export class GroupMembersNotInTeamError extends WorkerError {
  constructor(public readonly not_in_team: string[]) {
    super("Some people are not in this team", "NOT_IN_TEAM", 409);
  }
  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), not_in_team: this.not_in_team };
  }
}
/** Hints run only after commit; a lost hint must not turn a successful write into a failed request. */
export async function emitGroupChanges(hooks: GroupHooks, events: readonly MemberChangeEvent[]): Promise<void> {
  for (const event of events) {
    try {
      await hooks.onMemberChange?.(event);
    } catch {
      log.warn("group member hint failed", { chat_id: event.chat_id });
    }
  }
}
export interface GroupChat {
  id: string;
  kind: "group_chat";
  title: string;
  projectId: string | null;
}
function groupTitle(title: unknown): string {
  if (typeof title !== "string" || !title.trim() || [...title.trim()].length > 80) {
    throw new ValidationError("title must contain 1 to 80 characters");
  }
  return title.trim();
}

/** Any group member renames it for everyone (the chat header, the Recents row menu and Peek). */
export async function renameGroupChat(
  pool: PgPool,
  ctx: AuthContext,
  chatId: string,
  title: unknown,
): Promise<{ id: string; title: string }> {
  const next = groupTitle(title);
  const chat = await loadChatForPerson(pool, ctx, chatId);
  if (chat.kind !== "group_chat") throw new ValidationError("Only a group chat can be renamed here");
  if (!(await groupManagementRights(pool, chat, ctx)).manage) throw new ForbiddenError("You can only view this chat");
  await pool.query("UPDATE tasks SET title=$2,updated_at=now() WHERE id=$1 AND kind='group_chat'", [chatId, next]);
  return { id: chatId, title: next };
}

/**
 * A group belongs to the creator's current team and starts with at least one other team member.
 * A project is optional: it is usually connected later, when someone first calls an agent.
 */
export async function createGroupChat(
  pool: Pick<PgPool, "connect">,
  ctx: AuthContext,
  input: { title: string; projectId?: string | null; memberIds?: readonly string[] },
  hooks: GroupHooks = {},
): Promise<{ chat: GroupChat; created: true }> {
  const title = groupTitle(input.title);
  const projectId = input.projectId ?? null;
  if (projectId !== null && !UUID.test(projectId)) throw new ValidationError("project_id must be a UUID");
  const memberIds = validateMemberIds(input.memberIds ?? []).filter((id) => id !== ctx.userId);
  if (memberIds.length === 0) throw new ValidationError("Add at least one person to the group");
  if (!ctx.teamId) throw new ForbiddenError("Join a team to create a group");
  const teamId = ctx.teamId;
  const client = await pool.connect();
  let chat: GroupChat;
  let allMembers: string[] = [];
  try {
    await client.query("BEGIN");
    const ownMembership = await client.query("SELECT 1 FROM memberships WHERE team_id=$1 AND user_id=$2 FOR SHARE", [
      teamId,
      ctx.userId,
    ]);
    if (!ownMembership.rows[0]) throw new ForbiddenError("You are no longer a member of this team");
    if (projectId) {
      const access = await resolveProjectAccess(client, projectId, ctx);
      if (!access || access.role === "none" || access.teamId !== teamId)
        throw new NotFoundError("project", "not_found");
      if (!accessRoleAllows(access.role, "edit")) throw new ForbiddenError("You can only view this project");
    }
    const eligible = new Set((await teamPeopleForChat(client, teamId, memberIds, true)).map((p) => p.id));
    const denied = memberIds.filter((id) => !eligible.has(id));
    if (denied.length) throw new GroupMembersNotInTeamError(denied);
    const inserted = await client.query<{ id: string; last_activity_at: Date }>(
      "INSERT INTO tasks(kind,title,team_id,project_id,created_by) VALUES('group_chat',$1,$2,$3,$4) RETURNING id,last_activity_at",
      [title, teamId, projectId, ctx.userId],
    );
    const id = inserted.rows[0]?.id;
    if (!id) throw new Error("Group creation did not return a chat");
    await client.query(
      "INSERT INTO chat_messages(task_id,kind,metadata) VALUES($1,'system',jsonb_build_object('event','created','by',$2::text))",
      [id, ctx.userId],
    );
    allMembers = [ctx.userId, ...memberIds];
    for (const userId of allMembers) {
      await client.query("INSERT INTO task_members(task_id,user_id,role,invited_by) VALUES($1,$2,$3,$4)", [
        id,
        userId,
        userId === ctx.userId ? "owner" : "member",
        userId === ctx.userId ? null : ctx.userId,
      ]);
    }
    // The creator has seen everything in a group they just made; without this it opens as unread.
    await client.query(
      "INSERT INTO chat_read_receipts(user_id,task_id,last_read_activity_at,viewed_at) VALUES($1,$2,$3,now())",
      [ctx.userId, id, inserted.rows[0]?.last_activity_at],
    );
    chat = { id, kind: "group_chat", title, projectId };
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  await emitGroupChanges(
    hooks,
    allMembers.map((userId) => ({ chat_id: chat.id, user_id: userId, op: "add" })),
  );
  return { chat, created: true };
}
