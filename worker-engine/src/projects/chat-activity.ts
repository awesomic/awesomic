/**
 * What an agent chat is doing now, read from its current session: shared by the project-chats
 * tools (`project-chats.ts`) and the Operations task detail and archive check (`modules/tasks`).
 */

import { AGENT_SESSION_COMPACTING_STATUS } from "@/shared/types/events.ts";
import { owedProjectChatDeliverySql } from "./project-chat-delivery-input.ts";

/** A queued post's note: the worker writes it, carrying the post's id as its destination turn. */
export const HELD_POST_NOTE_EXISTS_SQL = `EXISTS (
  SELECT 1 FROM agent_sessions ns JOIN agent_messages nm ON nm.session_id = ns.id
   WHERE ns.task_id = h.target_task_id AND nm.role = 'assistant'
     AND nm.content->'agentPost'->>'destinationTurnId' = h.id::text)`;

/**
 * Session statuses that mean a turn is in flight in the target chat. Mirrors the
 * double-submit lock in `claimAgentSessionForTurn`: a note appended there would
 * take a sequence number the running turn is about to write.
 */
export const TARGET_BUSY_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
]);

/**
 * What another chat's agent is doing now, so an agent that posted into it knows
 * whether to wait for the reply: `working` (a turn is queued or running, or a
 * post's turn has not started yet), `needs_user` (it asked its person a
 * question) or `idle` (no turn running — finished, failed or stopped).
 */
export type ProjectChatActivity = "working" | "needs_user" | "idle";

export function chatActivity(status: string | null | undefined, deliveryPending: boolean): ProjectChatActivity {
  if (status === "awaiting_user") return "needs_user";
  // TARGET_BUSY_STATUSES names the in-flight members; every other status has no turn running.
  if (deliveryPending || (status && TARGET_BUSY_STATUSES.has(status))) return "working";
  return "idle";
}

/**
 * The status of a chat's current session — the one a post lands in
 * (`appendAgentNote`) — and whether a post there is still owed its turn: a
 * note whose turn has not started, or a post queued behind a busy turn whose
 * note the worker has not written yet. Until then the session can read idle,
 * though a reply is coming. A held post carries no Stop count, so like a note
 * without one it is not pending in a stopped chat, where the worker skips it.
 */
export const currentSessionActivitySql = (taskIdSql: string) =>
  `SELECT cs.status,
          EXISTS (
            SELECT 1 FROM agent_messages note
             WHERE note.session_id = cs.id AND ${owedProjectChatDeliverySql("note", "cs")}
          ) OR (cs.status <> 'interrupted' AND EXISTS (
            SELECT 1 FROM project_chat_held_posts h
             WHERE h.target_task_id = cs.task_id AND NOT ${HELD_POST_NOTE_EXISTS_SQL}
          )) AS delivery_pending
     FROM agent_sessions cs
    WHERE cs.task_id = ${taskIdSql} AND cs.status <> 'archived'
    ORDER BY cs.created_at DESC
    LIMIT 1`;

/** A session that is mid-turn but has not been touched for this long is stuck (the user profile's and the Tasks list's rule). */
export const STUCK_SESSION_MINUTES = 30;

/**
 * The one definition of a failed agent session, over the session alias `s`: it ended in error, counted a
 * failed run, or recorded a provider operational failure. The user profile's problems and tab badges and
 * the Operations Tasks "Failing" lens all read it.
 */
export const failedSessionSql = (s: string) =>
  `(${s}.status = 'error' OR ${s}.failure_count > 0 OR ${s}.provider_operational_failure_kind IS NOT NULL)`;

/** The one definition of a stuck agent session, over the session alias `s`: mid-turn and untouched for `STUCK_SESSION_MINUTES`. */
export const stuckSessionSql = (s: string) =>
  `(${s}.status IN ('queued', 'running', '${AGENT_SESSION_COMPACTING_STATUS}')
    AND ${s}.updated_at < now() - make_interval(mins => ${STUCK_SESSION_MINUTES}))`;
