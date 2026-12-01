import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { type ChatAccessSeed, canEditChat, groupManagementRights } from "@/projects/chat-access.ts";
import { getChatPushLevel } from "@/push/chat-push-level.ts";
import { NotFoundError } from "@/shared/errors.ts";
import type { ChatDetail } from "@/shared/types/chat-v1.ts";
import { loadChatForPerson } from "./messages.ts";
import { getChatSeen } from "./seen.ts";

type Database = Pick<PgPool, "query">;
/** Authorize the conversation before reading any title, member profile or project metadata. */
export async function getChatDetail(
  pool: Database,
  ctx: AuthContext,
  chatId: string,
  authorizedChat?: ChatAccessSeed,
): Promise<ChatDetail> {
  // `authorizedChat` is the route gate's `loadChatForPerson` result for this viewer; never pass another chat's row.
  if (authorizedChat && authorizedChat.id !== chatId.toLowerCase()) throw new NotFoundError("chat", chatId);
  const chat = authorizedChat ?? (await loadChatForPerson(pool, ctx, chatId));
  // Threads inherit their group's membership, rather than collecting a second roster.
  const membershipChatId = chat.kind === "thread" ? chat.parentTaskId : chatId;
  const [metadataResult, members, editable, rights, seen, push] = await Promise.all([
    pool.query<{
      title: string | null;
      project_id: string | null;
      project_name: string | null;
      parent_id: string | null;
      parent_title: string | null;
      root_message_id: string | null;
      last_activity_at: Date;
    }>(
      `SELECT t.title, t.last_activity_at, p.id AS project_id, p.name AS project_name,
            parent.id AS parent_id, parent.title AS parent_title, t.root_message_id
       FROM tasks t LEFT JOIN projects p ON p.id=t.project_id AND p.status='active'
       LEFT JOIN tasks parent ON parent.id=t.parent_task_id
      WHERE t.id=$1 AND t.archived_at IS NULL`,
      [chatId],
    ),
    pool.query<{
      id: string;
      name: string;
      avatar_url: string | null;
      job_title: string | null;
      role: "owner" | "member";
    }>(
      `SELECT u.id, COALESCE(u.name,'Former member') AS name, u.avatar_url, u.job_title, m.role
       FROM task_members m JOIN users u ON u.id=m.user_id
      WHERE m.task_id=$1 AND m.left_at IS NULL ORDER BY m.joined_at, u.id`,
      [membershipChatId],
    ),
    canEditChat(pool, chat, ctx),
    groupManagementRights(pool, chat, ctx),
    getChatSeen(pool, ctx, chatId, chat),
    getChatPushLevel(pool, ctx.userId, chatId),
  ]);
  const metadata = metadataResult.rows[0];
  if (!metadata) throw new NotFoundError("chat", chatId);
  const peer = chat.kind === "dm" ? members.rows.find((member) => member.id !== ctx.userId) : undefined;
  return {
    id: chat.id,
    kind: chat.kind as ChatDetail["kind"],
    title: metadata.title ?? "",
    team_id: chat.teamId,
    last_activity_at: new Date(metadata.last_activity_at).toISOString(),
    project:
      chat.kind !== "dm" && metadata.project_id ? { id: metadata.project_id, name: metadata.project_name ?? "" } : null,
    parent: metadata.parent_id ? { id: metadata.parent_id, title: metadata.parent_title ?? "" } : null,
    root_message_id: metadata.root_message_id,
    dm_peer: peer ? { id: peer.id, name: peer.name, avatar_url: peer.avatar_url, job_title: peer.job_title } : null,
    faces: members.rows.slice(0, 3).map(({ id, name, avatar_url }) => ({ id, name, avatar_url })),
    member_count: members.rows.length,
    my_role: members.rows.find((member) => member.id === ctx.userId)?.role ?? null,
    can_edit: editable,
    can_run_agents: chat.kind !== "dm" && editable,
    can_manage: rights.manage,
    can_moderate: rights.moderate,
    seen,
    notify: { level: push?.level ?? "all", is_default: push?.is_default ?? true },
  };
}
