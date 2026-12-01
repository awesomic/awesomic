import { AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION } from "@/agent/session-finalize.ts";
import type { AgentPostPayload } from "@/shared/types/events.ts";
import { AGENT_SESSION_COMPACTING_STATUS, type AgentSessionStatus } from "@/shared/types/events.ts";

/**
 * The user row that starts a project-chat delivery turn.
 *
 * A post into another chat (`project-chats.ts`) leaves two rows there: the
 * labeled assistant note people read, and — once the worker starts the queued
 * destination turn — a user row that carries the same text to the agent and
 * anchors the turn (its id, author and route receipt). Only that user row
 * carries `projectChatDeliveryDepth` (`persistQueuedUserMessage` in
 * `queue/agent-worker.ts`). The note is the message; this row is the turn's
 * input, so the transcript draws the note once and never this row as a bubble
 * the person typed. Every delivery row written since the field shipped carries
 * it, so existing rows are covered without a migration.
 *
 * Mirrored in `ui/src/lib/project-chats.ts` for live envelopes, and in SQL by
 * `projectChatDeliveryInputSql` below — change all three together.
 */
export function isProjectChatDeliveryInput(content: unknown): boolean {
  if (typeof content !== "object" || content === null) return false;
  const { role, projectChatDeliveryDepth } = content as Record<string, unknown>;
  return (
    role === "user" &&
    typeof projectChatDeliveryDepth === "number" &&
    Number.isInteger(projectChatDeliveryDepth) &&
    projectChatDeliveryDepth > 0
  );
}

/**
 * The same test in SQL, for queries over an `agent_messages` alias. The agent's
 * `read_chat` and `list_chats` skip these rows for the same reason the
 * transcript does: otherwise the posted text reads back twice, once as a
 * message the requester typed.
 */
export function projectChatDeliveryInputSql(alias: string): string {
  const depth = `(${alias}.content->'projectChatDeliveryDepth')`;
  // COALESCE: a row without the field must read as FALSE, never NULL, or `NOT` drops it too.
  return `COALESCE(${alias}.role = 'user' AND jsonb_typeof(${depth}) = 'number' AND ${depth}::text ~ '^[1-9][0-9]*$', FALSE)`;
}

/**
 * A post whose destination turn is still owed, over a note alias and its
 * session alias: the note names a turn that has no user row in that session
 * yet, and no Stop was pressed there since the post (one would cancel it,
 * `decideQueuedDelivery`). A note without a saved Stop count — older notes,
 * and the notes the worker writes for posts queued behind a busy turn — stays
 * owed unless its chat was stopped, where the worker skips such a turn. The
 * delivery reconciler re-queues exactly these, and `read_chat`/`list_chats`
 * count them as working. Only a session that can still run the turn owes it: an archived one never
 * does (a new message starts a fresh session), so re-queuing its notes would only spin. The
 * statuses are named so a status added later owes nothing until someone decides it can run.
 */
/** Every session status a posted turn can still run from. */
const OWING_SESSION_STATUSES = [
  "idle",
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
  "interrupted",
  "error",
] as const satisfies readonly AgentSessionStatus[];

export function owedProjectChatDeliverySql(note: string, session: string): string {
  const postedAt = `${note}.content->'agentPost'->'acceptedAtStopGeneration'`;
  const current = `${session}.provider_options->'${AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION}'`;
  const turnId = `${note}.content->'agentPost'->>'destinationTurnId'`;
  return `(${note}.role = 'assistant' AND ${note}.message_type = 'message' AND ${turnId} IS NOT NULL
    AND ${session}.status IN (${OWING_SESSION_STATUSES.map((status) => `'${status}'`).join(", ")})
    AND (${postedAt} = COALESCE(CASE WHEN jsonb_typeof(${current}) = 'number' THEN ${current} END, '0'::jsonb)
         OR (${postedAt} IS NULL AND ${session}.status <> 'interrupted'))
    AND NOT EXISTS (
      SELECT 1 FROM agent_messages started
       WHERE started.session_id = ${note}.session_id AND started.role = 'user' AND started.id::text = ${turnId}
    ))`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * The origin a project-chat post queued behind a busy chat's turn carries in
 * its queue payload (`queuedAgentPost`), parsed once at that boundary. The
 * worker writes it as the labeled note when it starts the turn, so it must name
 * the source chat and message, the turn it belongs to, and who asked.
 */
export function parseQueuedAgentPost(raw: unknown, messageId: string): AgentPostPayload | null {
  if (typeof raw !== "object" || raw === null) return null;
  const post = raw as Record<string, unknown>;
  const requestedBy = post.requestedBy as Record<string, unknown> | null | undefined;
  if (
    typeof post.sourceTaskId !== "string" ||
    !UUID.test(post.sourceTaskId) ||
    typeof post.sourceMessageId !== "string" ||
    !UUID.test(post.sourceMessageId) ||
    typeof post.sourceTitle !== "string" ||
    post.sourceTitle.length > 200 ||
    post.destinationTurnId !== messageId ||
    typeof requestedBy !== "object" ||
    requestedBy === null ||
    typeof requestedBy.id !== "string" ||
    typeof requestedBy.name !== "string"
  ) {
    return null;
  }
  return {
    sourceTaskId: post.sourceTaskId,
    sourceTitle: post.sourceTitle,
    sourceMessageId: post.sourceMessageId,
    destinationTurnId: messageId,
    requestedBy: { id: requestedBy.id, name: requestedBy.name },
  };
}
