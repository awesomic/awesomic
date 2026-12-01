import type { AuthContext } from "@/api/middleware/auth.ts";
import { CHAT_MESSAGE_ATTACHMENTS_KEY } from "@/chat/message-attachments.ts";
import type { PgPool } from "@/db/pool.ts";
import { readableAgentMessagePredicateSql } from "@/lib/readable-chat-message.ts";
import { chatVisibleToUserSql, projectVisibleToChatUserSql } from "@/projects/chat-access.ts";
import { chatPushLevelSql } from "@/push/chat-push-level.ts";
import type { Row } from "@/shared/types/chat-v1.ts";

type SidebarDbRow = {
  id: string;
  kind: Row["kind"];
  title: string | null;
  last_activity_at: Date | string;
  project_id: string | null;
  project_short: string | null;
  parent_id: string | null;
  parent_title: string | null;
  peer_id: string | null;
  peer_name: string | null;
  peer_avatar: string | null;
  unread: boolean;
  unread_count: number;
  muted: boolean;
  pinned: boolean;
  state: Row["state"];
  preview_author: string | null;
  preview_text: string | null;
  preview_files: number;
  provider: string | null;
  group_member_count: number | null;
  group_faces: { id: string; name: string; avatar_url: string | null }[] | null;
  group_agents: string[] | null;
  group_agent_state: Row["state"];
};
/** A files-only message previews as what was sent (a count, never file names). */
function previewText(body: string | null, files: number): string {
  if (body?.trim() || files <= 0) return body ?? "";
  return `sent ${files} ${files === 1 ? "file" : "files"}`;
}
/** The most unread replies a row counts: a count of this many means "this many or more", never an exact figure. */
const UNREAD_COUNT_CAP = 10;
/**
 * How many messages are new to the reader in a chat, counted past their receipt: other people's lines in
 * a group, DM or thread, plus the agent's replies in a thread, and an agent chat counts only the agent's replies.
 * A chat the receipt already covers reads 0;
 * a chat with no receipt (never opened, or marked unread, which deletes it) reads 1, so the history of an
 * old chat never turns "Mark as unread" into hundreds; and an unread chat is never below 1, so a section's
 * number cannot hide an unread row. A count stops at UNREAD_COUNT_CAP so a long chat costs the same as a short
 * one: each count reads at most that many replies, and a thread's two counts together are capped again.
 * Fixed identifiers only (`t` the chat, `rr` the receipt, `$1` the reader).
 */
const AGENT_REPLIES_PAST_RECEIPT_SQL = `(SELECT count(*) FROM (SELECT 1 FROM agent_sessions us JOIN agent_messages am ON am.session_id=us.id WHERE us.task_id=t.id AND us.status<>'archived' AND am.role='assistant' AND ${readableAgentMessagePredicateSql("am")} AND am.created_at > rr.last_read_activity_at LIMIT ${UNREAD_COUNT_CAP}) capped)`;
const PEOPLE_MESSAGES_PAST_RECEIPT_SQL = `(SELECT count(*) FROM (SELECT 1 FROM chat_messages cm WHERE cm.task_id=t.id AND cm.kind='message' AND cm.deleted_at IS NULL AND cm.author_user_id IS DISTINCT FROM $1 AND cm.created_at > rr.last_read_activity_at LIMIT ${UNREAD_COUNT_CAP}) capped)`;
const UNREAD_COUNT_SQL = `CASE
  WHEN COALESCE(rr.last_read_activity_at,'epoch') >= t.last_activity_at THEN 0
  WHEN rr.last_read_activity_at IS NULL THEN 1
  WHEN t.kind IN ('dm','group_chat','thread') THEN GREATEST(1, LEAST(${UNREAD_COUNT_CAP},
    ${PEOPLE_MESSAGES_PAST_RECEIPT_SQL}
    + CASE WHEN t.kind='thread' THEN ${AGENT_REPLIES_PAST_RECEIPT_SQL} ELSE 0 END))
  WHEN t.kind='agent' THEN GREATEST(1, ${AGENT_REPLIES_PAST_RECEIPT_SQL})
  ELSE 1 END`;
/**
 * One way a chat reaches a reader's sidebar: `scope` is the row test (the authority), `candidates` the
 * indexed lookup of the same chats by that relation. Kept as pairs so a scope branch cannot be added without
 * its candidate branch; the candidate set only narrows where the query starts, never what it lists.
 */
type SidebarScopeBranch = {
  scope: (t: string, user: string) => string;
  candidates: (user: string) => string;
};
const followingOf = (t: string, user: string) =>
  `EXISTS (SELECT 1 FROM task_notification_followers tf WHERE tf.task_id=${t}.id AND tf.user_id=${user} AND tf.following)`;
export const SIDEBAR_SCOPE_BRANCHES: readonly SidebarScopeBranch[] = [
  {
    scope: (t, user) =>
      `(${t}.kind IN ('group_chat','dm') AND EXISTS (SELECT 1 FROM task_members lm WHERE lm.task_id=${t}.id AND lm.user_id=${user} AND lm.left_at IS NULL))`,
    candidates: (user) => `SELECT task_id id FROM task_members WHERE user_id=${user} AND left_at IS NULL`,
  },
  {
    scope: (t, user) => `(${t}.kind='thread' AND ${followingOf(t, user)})`,
    candidates: (user) => `SELECT task_id id FROM task_notification_followers WHERE user_id=${user} AND following`,
  },
  {
    scope: (t, user) => `(${t}.kind='agent' AND ${t}.created_by=${user})`,
    candidates: (user) => `SELECT id FROM tasks WHERE created_by=${user} AND archived_at IS NULL`,
  },
  {
    scope: (t, user) => `(${t}.kind='agent' AND ${t}.assigned_to=${user})`,
    candidates: (user) => `SELECT id FROM tasks WHERE assigned_to=${user} AND archived_at IS NULL`,
  },
  {
    // An agent chat is also in scope when followed; the follower lookup above already yields it.
    scope: (t, user) => `(${t}.kind='agent' AND ${followingOf(t, user)})`,
    candidates: (user) => `SELECT task_id id FROM task_notification_followers WHERE user_id=${user} AND following`,
  },
];
/** The chats a reader's sidebar lists: groups and DMs they belong to, threads they follow, agent chats they own or follow. */
export function chatSidebarScopeSql(t: string, user: string): string {
  return `(${SIDEBAR_SCOPE_BRANCHES.map((branch) => branch.scope(t, user)).join(" OR ")})`;
}
/**
 * The ids of the chats the reader could see in the sidebar: every scope branch's relation, plus their pins.
 * The list starts here rather than at every task on the platform; visibility and scope still decide each row.
 */
export function chatSidebarCandidatesSql(user: string): string {
  const pinned = `SELECT task_id id FROM chat_pins WHERE user_id=${user}`;
  return [...new Set(SIDEBAR_SCOPE_BRANCHES.map((branch) => branch.candidates(user))), pinned].join(" UNION ");
}
/** The whole sidebar query; `$1` is the reader. Exported so a test can read its plan. */
export function chatSidebarListSql(): string {
  const visible = chatVisibleToUserSql("t", "$1");
  // A group's agents come from its threads; one in a project the reader cannot view shows nothing, as in the feed.
  const threadReadable = `th.project_id IS NOT NULL AND ${projectVisibleToChatUserSql("th.project_id", "$1")}`;
  return `SELECT (${chatPushLevelSql("t", "$1")}='off') AS muted,(cp.task_id IS NOT NULL) AS pinned,CASE WHEN t.kind IN ('agent','thread') THEN (SELECT s.provider FROM agent_sessions s WHERE s.task_id=t.id ORDER BY s.created_at DESC LIMIT 1) END AS provider,rs.status AS state,t.id,t.kind,t.title,t.last_activity_at,p.id project_id,p.name project_short, parent.id parent_id,parent.title parent_title, peer.id peer_id,peer.name peer_name,peer.avatar_url peer_avatar, (COALESCE(rr.last_read_activity_at,'epoch') < t.last_activity_at) unread, ${UNREAD_COUNT_SQL} unread_count, latest.author_name preview_author,latest.body preview_text,COALESCE(latest.files,0)::int preview_files,grp.member_count group_member_count,grp.faces group_faces,ga.providers group_agents,ga.state group_agent_state FROM (${chatSidebarCandidatesSql("$1")}) cand JOIN tasks t ON t.id=cand.id LEFT JOIN chat_run_summaries rs ON rs.task_id=t.id LEFT JOIN projects p ON p.id=t.project_id LEFT JOIN tasks parent ON parent.id=t.parent_task_id LEFT JOIN LATERAL (SELECT u.id,u.name,u.avatar_url FROM task_members tm JOIN users u ON u.id=tm.user_id WHERE tm.task_id=t.id AND tm.user_id<>$1 AND tm.left_at IS NULL LIMIT 1) peer ON true LEFT JOIN LATERAL (SELECT count(*)::int member_count,COALESCE((SELECT jsonb_agg(jsonb_build_object('id',f.id,'name',f.name,'avatar_url',f.avatar_url) ORDER BY f.joined_at,f.id) FROM (SELECT gu.id,COALESCE(gu.name,'Former member') name,gu.avatar_url,gm.joined_at FROM task_members gm JOIN users gu ON gu.id=gm.user_id WHERE gm.task_id=t.id AND gm.left_at IS NULL AND gm.user_id<>$1 ORDER BY gm.joined_at,gu.id LIMIT 3) f),'[]'::jsonb) faces FROM task_members gc WHERE gc.task_id=t.id AND gc.left_at IS NULL) grp ON t.kind='group_chat' LEFT JOIN LATERAL (SELECT COALESCE(jsonb_agg(a.provider ORDER BY a.first_at,a.provider),'[]'::jsonb) providers,CASE WHEN bool_or(a.asked_you) THEN 'needs_input' WHEN bool_or(a.working) THEN 'working' END state FROM (SELECT trs.agent_provider provider,min(th.created_at) first_at,bool_or(trs.status='needs_input' AND (trs.turn_author_id=$1 OR th.created_by=$1)) asked_you,bool_or(trs.status='working') working FROM tasks th JOIN chat_run_summaries trs ON trs.task_id=th.id WHERE th.parent_task_id=t.id AND th.kind='thread' AND th.archived_at IS NULL AND ${threadReadable} GROUP BY trs.agent_provider) a) ga ON t.kind='group_chat' LEFT JOIN chat_pins cp ON cp.task_id=t.id AND cp.user_id=$1 LEFT JOIN chat_read_receipts rr ON rr.task_id=t.id AND rr.user_id=$1 LEFT JOIN LATERAL (SELECT line.author_name,line.body,line.files FROM (
      (SELECT COALESCE(u.name,'') author_name, cm.body,cm.created_at,cm.id,
             CASE WHEN jsonb_typeof(cm.metadata->'${CHAT_MESSAGE_ATTACHMENTS_KEY}')='array' THEN jsonb_array_length(cm.metadata->'${CHAT_MESSAGE_ATTACHMENTS_KEY}') ELSE 0 END files
        FROM chat_messages cm LEFT JOIN users u ON u.id=cm.author_user_id
       WHERE cm.task_id=t.id AND cm.kind='message' AND cm.deleted_at IS NULL
       ORDER BY cm.created_at DESC,cm.id DESC LIMIT 1)
      UNION ALL
      (SELECT CASE WHEN am.role='assistant' THEN s.provider ELSE COALESCE(am.content->'author'->>'name',author.name,'') END,
             am.content->>'text',am.created_at,am.id,0
        FROM agent_sessions s
        CROSS JOIN LATERAL (SELECT am0.role,am0.content,am0.created_at,am0.id FROM agent_messages am0
          WHERE am0.session_id=s.id AND ${readableAgentMessagePredicateSql("am0")}
          ORDER BY am0.created_at DESC,am0.id DESC LIMIT 1) am
        LEFT JOIN users author ON author.id=t.created_by
       WHERE s.task_id=t.id AND s.status<>'archived' AND t.kind IN ('agent','thread')
       ORDER BY am.created_at DESC,am.id DESC LIMIT 1)
    ) line ORDER BY line.created_at DESC,line.id DESC LIMIT 1) latest ON true WHERE t.archived_at IS NULL AND ${visible} AND (${chatSidebarScopeSql("t", "$1")} OR cp.task_id IS NOT NULL) ORDER BY t.last_activity_at DESC, t.id DESC`;
}
export async function listChatSidebar(
  pool: Pick<PgPool, "query">,
  ctx: AuthContext,
): Promise<{ agents: Row[]; groups: Row[]; direct: Row[] }> {
  const r = await pool.query<SidebarDbRow>(chatSidebarListSql(), [ctx.userId]);
  const rows: Row[] = r.rows.map((x) => ({
    id: x.id,
    kind: x.kind,
    title: x.title ?? (x.kind === "dm" ? (x.peer_name ?? "") : ""),
    project: x.project_id ? { id: x.project_id, short: x.project_short ?? "" } : null,
    parent: x.parent_id ? { id: x.parent_id, title: x.parent_title ?? "" } : null,
    peer:
      x.kind === "dm" && x.peer_id ? { id: x.peer_id, name: x.peer_name ?? "", avatar_url: x.peer_avatar } : undefined,
    // A group has no run of its own: its agents' threads speak for it (working, or asking the reader).
    state: x.state ?? x.group_agent_state ?? null,
    unread: x.unread,
    unread_count: Number(x.unread_count),
    last_activity_at: new Date(x.last_activity_at).toISOString(),
    preview: { author_name: x.preview_author ?? "", text: previewText(x.preview_text, x.preview_files) },
    task: null,
    muted: x.muted,
    pinned: x.pinned,
    ...(x.provider ? { provider: x.provider } : {}),
    ...(x.kind === "group_chat" && x.group_member_count !== null
      ? { member_count: x.group_member_count, faces: x.group_faces ?? [], agents: x.group_agents ?? [] }
      : {}),
  }));
  return {
    agents: rows.filter((x) => x.kind === "agent" || x.kind === "thread"),
    groups: rows.filter((x) => x.kind === "group_chat"),
    direct: rows.filter((x) => x.kind === "dm"),
  };
}
