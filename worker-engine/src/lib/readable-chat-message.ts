/**
 * One definition of "a message a person can read in this chat", and one of
 * "this chat is waiting on that person".
 *
 * They are not the same set. The one-line preview renders transcript text, so it
 * only wants rows that HAVE text. The unread dot answers "is there something
 * here for me", and two rows mean exactly that without being transcript lines: a
 * question only the user can answer, which blocks the chat until they do, and a
 * turn that ended in an error they have not seen. Narrowing the dot to text rows
 * is what hid both.
 *
 * Two projections answer questions about a chat's newest message and they must
 * agree, or the same chat reads unread in the rail and read in Recents:
 *
 * - `api/task-db.ts` renders the list's one-line preview and its `content_at`
 * - `api/routes/sidebar-navigation.ts` renders the rail's unread marker
 * - `inbox/needs-you-sql.ts` lists and counts the unread chats under Needs you
 *
 * A chat holds far more rows than a reader ever sees. `agent_messages` carries
 * tool calls, lifecycle and structured rows alongside the transcript, and
 * `agent_sessions.last_message_at` advances on every one of them — on
 * production, 720 of 789 live sessions have that clock ahead of their newest
 * readable line. Counting those rows as "something new" is the bug the unread
 * marker was fixed for, one layer down.
 *
 * Whitespace-only content is not readable either: it collapses to a single
 * space and renders as a blank line.
 *
 * The `message_type = 'message'` half is also load-bearing for performance.
 * `agent_messages_session_message_idx` (migration 231) is a partial index on
 * exactly that predicate, added after a chat-list read OOMed production. A
 * partial index is only usable when the planner can prove the query implies its
 * predicate, so widening or dropping this predicate silently returns that read
 * to the scan that took the database down.
 *
 * That is also why the attention rows below are a SEPARATE lateral rather than a
 * wider predicate on the same one: widening it would cost the index. The
 * attention lateral reads `created_at` only and never touches `content`, so it
 * pays no detoast — the expensive half of the read that OOMed production.
 */

import type { AgentEventType } from "@/shared/types/events.ts";

/** The `agent_messages.message_type` the transcript renders. */
export const READABLE_AGENT_MESSAGE_TYPE = "message";

/**
 * Does a row of this type mean the chat is waiting on its reader?
 *
 * Exhaustive over `AgentEventType` on purpose. A new event type will not compile
 * until someone decides here whether it lights the unread dot, so the dot cannot
 * silently go quiet for a kind of row that did not exist when it was written.
 * `true` is the transcript line a reader sees plus the two rows that demand an
 * answer or a second look; everything else is the machinery of producing them.
 */
const AGENT_MESSAGE_AWAITS_ITS_READER: Record<AgentEventType, boolean> = {
  message: true,
  // The chat cannot move until the user answers. This is the row the dot exists
  // for most, and the one narrowing to text rows hid.
  agent_question: true,
  // "Your turn failed", while they were away. Nothing else tells them.
  error: true,
  // The user's own answer: they wrote it, so they have read it.
  agent_answer: false,
  lifecycle: false,
  thinking: false,
  tool_use: false,
  tool_result: false,
  tool_summary: false,
  file_write: false,
  sub_agent: false,
  compact_boundary: false,
  model_fallback: false,
  boot_note: false,
};

/**
 * The types that light the dot without being transcript lines, read separately
 * from the preview instead of by widening its indexed predicate.
 */
export const ATTENTION_ONLY_AGENT_MESSAGE_TYPES: readonly AgentEventType[] = (
  Object.keys(AGENT_MESSAGE_AWAITS_ITS_READER) as AgentEventType[]
)
  .filter((type) => AGENT_MESSAGE_AWAITS_ITS_READER[type] && type !== READABLE_AGENT_MESSAGE_TYPE)
  .sort();

/** The `task_messages.message_type` the legacy/human transcript renders. */
export const READABLE_TASK_MESSAGE_TYPE = "text";

/** The transcript text inside an `agent_messages.content` JSONB column. */
export function agentMessageTextSql(content: string): string {
  return `CASE
                  WHEN jsonb_typeof(${content}) = 'object' THEN ${content}->>'text'
                  WHEN jsonb_typeof(${content}) = 'string' THEN ${content} #>> '{}'
                  ELSE NULL
                END`;
}

/** Normalized text, for both the blank check and the rendered preview. */
export function collapsedTextSql(expression: string): string {
  return `btrim(regexp_replace(${expression}, '\\s+', ' ', 'g'))`;
}

/** Non-blank transcript text of an `agent_messages` row. */
export function readableAgentMessageTextSql(alias: string): string {
  return collapsedTextSql(agentMessageTextSql(`${alias}.content`));
}

/**
 * Rows of `alias` a reader actually sees. Keep `message_type` first: it is the
 * predicate migration 231's partial index is built on. The blank check is `~ '\S'` (any non-whitespace
 * character), the same rows as `collapsedTextSql(...) <> ''` without rewriting the whole text first: it
 * stops at the first visible character, which is what keeps a long reply cheap to test.
 */
export function readableAgentMessagePredicateSql(alias: string): string {
  return `${alias}.message_type = '${READABLE_AGENT_MESSAGE_TYPE}'
              AND (${agentMessageTextSql(`${alias}.content`)}) ~ '\\S'`;
}

/**
 * Rows of `alias` that mean the chat is waiting on its reader but carry no
 * transcript text. Deliberately no text predicate: these rows are recognized by
 * type alone, which is what keeps the lateral off `content` and out of a detoast.
 * Migration 317's partial index is built on exactly this predicate; without it
 * the lookup walks every row of the session to find none match.
 */
export function attentionOnlyAgentMessagePredicateSql(alias: string): string {
  const types = ATTENTION_ONLY_AGENT_MESSAGE_TYPES.map((type) => `'${type}'`).join(", ");
  return `${alias}.message_type IN (${types})`;
}

/** As above, for the legacy/human `task_messages` store. */
export function readableTaskMessagePredicateSql(alias: string): string {
  return `${alias}.message_type = '${READABLE_TASK_MESSAGE_TYPE}'
              AND ${collapsedTextSql(`${alias}.content`)} <> ''`;
}

/**
 * A talent chat's newest-reply instant from its `marketplace_tasks` link.
 *
 * `source_updated_at` is the marketplace's own clock. It is clamped to
 * `synced_at`, Studio's now() when that value was written (the same statement
 * bumps `tasks.updated_at`), so a marketplace clock running ahead of Studio's
 * cannot publish an instant no read receipt can reach: receipts are capped at
 * Studio's activity, and the chat would stay unread after it was opened.
 */
export function marketplaceReplyAtSql(alias: string): string {
  return `LEAST(${alias}.source_updated_at, ${alias}.synced_at)`;
}

/**
 * When this chat — the `tasks` row aliased `t`, joined with CHAT_MESSAGE_JOINS —
 * last held something new to read.
 *
 * `activity_at` answers a different question — when the chat was last *touched* —
 * and it is the right key for ordering and for the page cursor. It is the wrong
 * key for the unread dot: a status write, a preview capture or any other
 * bookkeeping update to `tasks` or to the session row moves it without adding a
 * line the reader has not seen, and the chat lights up with nothing to open.
 * The dot compares this instant instead, so it tracks what the reader is being
 * waited on for: a transcript line, a question only they can answer, or a turn
 * that ended in an error. Both local stores count — the v2 transcript and the
 * legacy/human `task_messages`.
 *
 * A talent chat's replies live in the marketplace, not here, so its own clock
 * is the fourth term: `marketplace_tasks.source_updated_at`, the remote task's
 * `updated_at` that every refresh and webhook writes, clamped to Studio's
 * clock by `marketplaceReplyAtSql`. It cannot be left out and
 * answered by the NULL fallback below, because a talent chat always has local
 * readable rows — `briefing-service.ts` opens a `human_briefing` session and
 * never archives it, so the briefing the user had with Studio keeps answering
 * for the whole chat and freezes the instant at the last briefing line. A
 * talent reply writes no message row of ours (`integration.ts` updates the link
 * and bumps `tasks.updated_at`), so without this term every reply after the
 * briefing reads as already seen.
 *
 * NULL when this chat holds no local row of any of those kinds and no
 * marketplace link, and deliberately not `t.created_at`: a chat we cannot see
 * into would otherwise read as "nothing since it was created, therefore read",
 * permanently. NULL says "here we cannot tell content from touch", and every
 * reader falls back to `activity_at`, which is what it compared before this
 * change. Postgres `GREATEST` ignores NULL arguments and is NULL only when all
 * of them are.
 */
export const CHAT_CONTENT_AT = `GREATEST(
  live_sessions.last_message_at,
  live_sessions.last_attention_at,
  last_task_message.created_at,
  ${marketplaceReplyAtSql("marketplace_link")}
)`;

/**
 * The stores CHAT_CONTENT_AT reads, each as its own join: the two message
 * stores, and the marketplace link that carries a talent chat's own clock.
 * The link is a plain join on `marketplace_tasks.task_id`, its primary key,
 * and is NULL for every chat that is not a talent task.
 *
 * Both read the readable-line predicates above, the one definition of a line a
 * person can see, shared with the task-list projection in `api/task-db.ts` —
 * otherwise the same chat reads unread in the rail or Needs you and read in
 * Recents. In
 * particular neither side may use `agent_sessions.last_message_at`: that clock
 * advances on tool and lifecycle rows too, and on production it runs ahead of
 * the newest readable line in 720 of 789 live sessions.
 *
 * The v2 side deliberately aggregates over EVERY non-archived session rather
 * than reusing `s`, the single session the row already picks for its provider
 * and status. `s` is chosen by recency, and a session with no messages yet
 * ranks on its own `updated_at`: a fresh empty session would win, report no
 * message, and hide an unread reply still sitting in an older live session. One
 * session per chat is the shape production has today, which is exactly why the
 * dependency has to be written down rather than relied on.
 *
 * The transcript line and the attention rows are two inner laterals over one
 * pass of `agent_sessions`, not two passes. They stay separate because only the
 * first may use migration 231's partial index, and only the second may be
 * allowed nowhere near `content`.
 */
export const CHAT_MESSAGE_JOINS = `LEFT JOIN LATERAL (
           SELECT MAX(readable.created_at) AS last_message_at,
                  MAX(attention.created_at) AS last_attention_at
             FROM agent_sessions live_session
             LEFT JOIN LATERAL (
               SELECT am.created_at
                 FROM agent_messages am
                WHERE am.session_id = live_session.id
                  AND ${readableAgentMessagePredicateSql("am")}
                ORDER BY am.created_at DESC
                LIMIT 1
             ) readable ON true
             LEFT JOIN LATERAL (
               SELECT am.created_at
                 FROM agent_messages am
                WHERE am.session_id = live_session.id
                  AND ${attentionOnlyAgentMessagePredicateSql("am")}
                ORDER BY am.created_at DESC
                LIMIT 1
             ) attention ON true
            WHERE live_session.task_id = t.id
              AND live_session.status <> 'archived'
         ) live_sessions ON true
         LEFT JOIN LATERAL (
           SELECT tm.created_at
             FROM task_messages tm
            WHERE tm.task_id = t.id
              AND ${readableTaskMessagePredicateSql("tm")}
            ORDER BY tm.created_at DESC
            LIMIT 1
         ) last_task_message ON true
         LEFT JOIN marketplace_tasks marketplace_link ON marketplace_link.task_id = t.id`;
