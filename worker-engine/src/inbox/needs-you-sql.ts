import { chatSidebarScopeSql } from "@/chat/sidebar-feed.ts";
import {
  CHAT_CONTENT_AT,
  CHAT_MESSAGE_JOINS,
  collapsedTextSql,
  readableAgentMessagePredicateSql,
  readableAgentMessageTextSql,
  readableTaskMessagePredicateSql,
} from "@/lib/readable-chat-message.ts";
import { chatVisibleToUserSql } from "@/projects/chat-access.ts";
import { chatPushLevelSql } from "@/push/chat-push-level.ts";

/** Row reasons, most important first: one chat shows once, under its first reason here. */
export const NEEDS_YOU_TYPES = ["question", "mention", "assigned", "dm", "unread"] as const;
export type NeedsYouType = (typeof NEEDS_YOU_TYPES)[number];
const PRIORITY_SQL = `array_position(ARRAY[${NEEDS_YOU_TYPES.map((t) => `'${t}'`).join(",")}]::text[],type)`;

/** Touched since the reader's receipt: the cheap gate before the content clock is read. */
const TOUCHED_SINCE_READ = `t.last_activity_at>COALESCE(r.last_read_activity_at,'-infinity')`;
/**
 * When the chat last held something new to read: the rail and Recents clock (`isTaskUnread`) plus the
 * people's own lines in `chat_messages`, which that clock does not read — without them a thread with
 * agent output, or a group, would hide a teammate's reply. `last_activity_at` only when neither has a row.
 */
const UNREAD_AT = `COALESCE(GREATEST(${CHAT_CONTENT_AT},last_chat_message.created_at),t.last_activity_at)`;
const AUTHOR_UUID = `'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`;

/**
 * The single derived definition for both the badge and grouped Recents rows. Mute ('off') hides only a
 * plain unread chat; a question, mention, DM or assignment still needs the reader.
 */
export const NEEDS_YOU_SQL = `WITH candidates AS MATERIALIZED (
 SELECT task_id AS id FROM task_members WHERE user_id=$1 AND left_at IS NULL
 UNION SELECT id FROM tasks WHERE assigned_to=$1
 UNION SELECT link.chat_id FROM work_item_chats link JOIN work_items w ON w.id=link.work_item_id
 WHERE w.assignee_user_id=$1 AND w.archived_at IS NULL AND link.role='primary' AND link.unlinked_at IS NULL
 UNION SELECT task_id FROM chat_messages WHERE mentioned_user_ids @> ARRAY[$1]::uuid[] AND kind='message' AND deleted_at IS NULL
 UNION SELECT q.task_id FROM pending_agent_questions q JOIN tasks t ON t.id=q.task_id
 LEFT JOIN chat_run_summaries c ON c.task_id=q.task_id
 WHERE q.status='pending' AND (c.turn_author_id=$1 OR t.created_by=$1)
 -- Owned and followed chats only ever surface as unread, so only touched-since-read ones are candidates.
 UNION SELECT t.id FROM tasks t LEFT JOIN chat_read_receipts r ON r.task_id=t.id AND r.user_id=$1
 WHERE t.created_by=$1 AND t.kind='agent' AND t.archived_at IS NULL AND ${TOUCHED_SINCE_READ}
 UNION SELECT t.id FROM task_notification_followers f JOIN tasks t ON t.id=f.task_id
 LEFT JOIN chat_read_receipts r ON r.task_id=t.id AND r.user_id=$1
 WHERE f.user_id=$1 AND f.following AND t.kind IN ('agent','thread') AND t.archived_at IS NULL AND ${TOUCHED_SINCE_READ}
), visible AS MATERIALIZED (
 SELECT t.* FROM candidates candidate JOIN tasks t ON t.id=candidate.id WHERE t.archived_at IS NULL AND ${chatVisibleToUserSql("t", "$1")}
), needs AS (
 SELECT 'question'::text AS type,q.id,q.task_id AS chat_id,q.created_at,q.header AS sub,
 NULL::uuid AS actor_id,c.agent_provider AS provider,c.agent_model AS model
 FROM pending_agent_questions q JOIN visible t ON t.id=q.task_id
 LEFT JOIN chat_run_summaries c ON c.task_id=q.task_id
 WHERE q.status='pending' AND (c.turn_author_id=$1 OR t.created_by=$1)
 UNION ALL
 SELECT 'mention',m.id,m.task_id,m.created_at,LEFT(m.body,120),m.author_user_id,NULL,NULL
 FROM chat_messages m JOIN visible t ON t.id=m.task_id
 LEFT JOIN chat_read_receipts r ON r.task_id=m.task_id AND r.user_id=$1
 WHERE t.kind<>'dm' AND m.mentioned_user_ids @> ARRAY[$1]::uuid[] AND m.kind='message' AND m.deleted_at IS NULL
 AND m.author_user_id IS DISTINCT FROM $1 AND m.created_at>COALESCE(r.last_read_activity_at,'-infinity')
 UNION ALL
 SELECT 'dm',t.id,t.id,t.last_activity_at,
 COALESCE(last_message.body,''),COALESCE(last_message.author_user_id,(SELECT peer.user_id FROM task_members peer WHERE peer.task_id=t.id AND peer.user_id<>$1 AND peer.left_at IS NULL LIMIT 1)),NULL,NULL
 FROM visible t LEFT JOIN chat_read_receipts r ON r.task_id=t.id AND r.user_id=$1
 LEFT JOIN LATERAL (SELECT LEFT(m.body,120) AS body,m.author_user_id FROM chat_messages m
 WHERE m.task_id=t.id AND m.kind='message' AND m.deleted_at IS NULL ORDER BY m.created_at DESC,m.id DESC LIMIT 1) last_message ON true
 WHERE t.kind='dm' AND ${TOUCHED_SINCE_READ}
 UNION ALL
 SELECT 'assigned',t.id,t.id,t.last_activity_at,LEFT(COALESCE(w.description,t.title,''),120),t.created_by,NULL,NULL
 FROM visible t LEFT JOIN chat_read_receipts r ON r.task_id=t.id AND r.user_id=$1
 LEFT JOIN work_item_chats link ON link.chat_id=t.id AND link.role='primary' AND link.unlinked_at IS NULL
 LEFT JOIN work_items w ON w.id=link.work_item_id AND w.archived_at IS NULL
 WHERE t.kind='agent' AND (t.assigned_to=$1 OR w.assignee_user_id=$1) AND ${TOUCHED_SINCE_READ}
 UNION ALL
 -- Every other chat of the reader's sidebar with content past their receipt, however old. Not one
 -- they unfollowed (Recents hides those too) and not a muted one.
 SELECT 'unread',t.id,t.id,${UNREAD_AT},NULL,NULL,NULL,NULL
 FROM visible t LEFT JOIN chat_read_receipts r ON r.task_id=t.id AND r.user_id=$1
 ${CHAT_MESSAGE_JOINS}
 LEFT JOIN LATERAL (SELECT m.created_at FROM chat_messages m WHERE m.task_id=t.id AND m.kind='message' AND m.deleted_at IS NULL
 ORDER BY m.created_at DESC,m.id DESC LIMIT 1) last_chat_message ON true
 WHERE t.kind<>'dm' AND ${TOUCHED_SINCE_READ} AND ${chatSidebarScopeSql("t", "$1")}
 AND NOT EXISTS (SELECT 1 FROM task_notification_followers uf WHERE uf.task_id=t.id AND uf.user_id=$1 AND NOT uf.following)
 AND ${chatPushLevelSql("t", "$1")}<>'off' AND ${UNREAD_AT}>COALESCE(r.last_read_activity_at,'-infinity')
), grouped AS (
 SELECT type,chat_id,count(*)::int AS count,max(created_at) AS created_at,
 (array_agg(id ORDER BY CASE WHEN type='question' THEN created_at END ASC,created_at DESC,id DESC))[1] AS target_id,
 (array_agg(sub ORDER BY CASE WHEN type='question' THEN created_at END ASC,created_at DESC,id DESC))[1] AS sub,
 (array_agg(actor_id ORDER BY created_at DESC,id DESC))[1] AS actor_id,
 (array_agg(provider ORDER BY created_at DESC,id DESC))[1] AS provider,
 (array_agg(model ORDER BY created_at DESC,id DESC))[1] AS model
 FROM needs GROUP BY type,chat_id
), ranked AS (
 SELECT DISTINCT ON (chat_id) * FROM grouped ORDER BY chat_id,${PRIORITY_SQL}
)`;
/**
 * The badge is exactly the rows Recents shows: one reason per chat, each counted as its row's count,
 * split by sidebar zone. Agent chats are the Tasks zone. Everything else (groups, DMs,
 * agent threads under a group) is the Messages zone: a reason that asks for the reader (mention, DM,
 * a question) counts as a number, a plain unread chat only as a dot. The three parts add up to the badge.
 */
export const NEEDS_YOU_ZONES_SQL = `${NEEDS_YOU_SQL} SELECT
 COALESCE(sum(r.count) FILTER (WHERE t.kind='agent'),0)::int AS tasks,
 COALESCE(sum(r.count) FILTER (WHERE t.kind<>'agent' AND r.type<>'unread'),0)::int AS messages,
 (count(*) FILTER (WHERE t.kind<>'agent' AND r.type='unread'))::int AS messages_dot
 FROM ranked r JOIN visible t ON t.id=r.chat_id`;
/**
 * A page of rows. An unread row reads its newest line from each store (one indexed row apiece, the
 * task list's `lastmsg` shape) so it can name who wrote it; the other reasons carry their own.
 */
export const NEEDS_YOU_GROUPED_SQL = `${NEEDS_YOU_SQL}, page AS (
 SELECT g.* FROM ranked g
 WHERE ($2::timestamptz IS NULL OR (g.created_at,g.type,g.chat_id)<($2::timestamptz,$3::text,$4::uuid))
 ORDER BY g.created_at DESC,g.type DESC,g.chat_id DESC LIMIT 51
) SELECT g.type,g.chat_id,g.count,g.created_at,g.target_id,
 COALESCE(g.sub,latest.body,'') AS sub,who.actor_id,
 COALESCE(g.provider,CASE WHEN g.type='unread' AND t.kind IN ('agent','thread') THEN (SELECT s.provider FROM agent_sessions s WHERE s.task_id=t.id ORDER BY s.created_at DESC LIMIT 1) END) AS provider,
 g.model,g.created_at::text AS cursor_created_at,t.kind,t.title,t.parent_task_id,parent.title AS parent_title,t.last_activity_at,
 COALESCE(u.name,'Former member') AS actor_name,u.avatar_url
 FROM page g JOIN visible t ON t.id=g.chat_id LEFT JOIN tasks parent ON parent.id=t.parent_task_id
 LEFT JOIN LATERAL (SELECT line.body,line.author_id,line.created_at FROM (
  (SELECT LEFT(m.body,120) AS body,m.author_user_id AS author_id,m.created_at
   FROM chat_messages m WHERE g.type='unread' AND m.task_id=t.id AND m.kind='message' AND m.deleted_at IS NULL
   ORDER BY m.created_at DESC,m.id DESC LIMIT 1)
  UNION ALL
  (SELECT LEFT(newest.text,120),CASE WHEN newest.role='assistant' THEN NULL
   WHEN newest.author_id ~* ${AUTHOR_UUID} THEN newest.author_id::uuid ELSE t.created_by END,newest.created_at
   FROM agent_sessions s CROSS JOIN LATERAL (
    SELECT ${readableAgentMessageTextSql("am")} AS text,am.role,am.content->'author'->>'id' AS author_id,am.created_at
    FROM agent_messages am WHERE am.session_id=s.id AND ${readableAgentMessagePredicateSql("am")}
    ORDER BY am.created_at DESC LIMIT 1) newest
   WHERE g.type='unread' AND t.kind IN ('agent','thread') AND s.task_id=t.id AND s.status<>'archived'
   ORDER BY newest.created_at DESC LIMIT 1)
  UNION ALL
  (SELECT LEFT(${collapsedTextSql("tm.content")},120),CASE WHEN tm.role='user' THEN t.created_by END,tm.created_at
   FROM task_messages tm WHERE g.type='unread' AND tm.task_id=t.id AND ${readableTaskMessagePredicateSql("tm")}
   ORDER BY tm.created_at DESC LIMIT 1)
 ) line ORDER BY line.created_at DESC LIMIT 1) latest ON true
 -- Who the row names: its reason's author, else whoever wrote the newest line. A group nobody wrote in
 -- yet is its creator's; an agent chat with no person behind its newest line speaks as its agent (NULL).
 CROSS JOIN LATERAL (SELECT COALESCE(g.actor_id,latest.author_id,
  CASE WHEN g.type='unread' AND t.kind='group_chat' AND latest.created_at IS NULL THEN t.created_by END) AS actor_id) who
 LEFT JOIN users u ON u.id=who.actor_id
 ORDER BY g.created_at DESC,g.type DESC,g.chat_id DESC`;
