/**
 * Talent task Planner mode (#5162): the client answered the task type and the description in the
 * composer before the brief existed, so a Planner brief has no brief agent. Its first message is
 * saved in the brief's own session without claiming, queueing or charging a turn; the
 * matching-first send that follows in the same request (`human-matching-first.ts`) carries the
 * confirmed description and this message's files. Modeled on `saveBillingHeldFirstTurn`, without
 * the hold.
 */

import { randomUUID } from "node:crypto";
import type { PromptAttachment } from "@/agent/prompt-attachments.ts";
import { type UserMessageInput, userMessageEnvelope } from "@/agent/turn-start.ts";
import { preparePromptAttachments, releasePromptAttachmentReservations } from "@/api/lib/agent-message-attachments.ts";
import { publishAcceptedAgentMessageEnvelopes } from "@/api/lib/agent-message-effects.ts";
import type {
  AgentMessageBody,
  SubmitAgentTurnDeps,
  SubmitAgentTurnResult,
} from "@/api/lib/agent-turn-submit-inputs.ts";
import type { PgPool } from "@/db/pool.ts";
import { ConflictError, DatabaseError, ValidationError } from "@/shared/index.ts";
import type { AgentEventEnvelope, MessageAuthorPayload } from "@/shared/types/events.ts";

/** The session a Planner brief's message is saved in, or null when the brief is not a Planner brief. */
export async function plannerBriefSessionId(pool: Pick<PgPool, "query">, taskId: string): Promise<string | null> {
  const result = await pool.query<{ session_id: string }>(
    `SELECT session_id FROM marketplace_human_briefs WHERE task_id = $1 AND planner_description IS NOT NULL`,
    [taskId],
  );
  return result.rows[0]?.session_id ?? null;
}

export async function savePlannerBriefMessage(
  deps: Pick<SubmitAgentTurnDeps, "pool" | "store" | "bus" | "artifactsRoot">,
  input: {
    sessionId: string;
    projectId: string | null;
    turnInput: AgentMessageBody;
    actorUserId: string;
    author: MessageAuthorPayload;
    stableMessageId: string | null;
  },
): Promise<Extract<SubmitAgentTurnResult, { kind: "accepted" | "replay" }>> {
  // A Planner brief has no agent to hand skills or apps to: refused, never silently dropped.
  if (input.turnInput.skillIds.length > 0 || (input.turnInput.appIds?.length ?? 0) > 0) {
    throw new ValidationError("A talent brief message takes no skills or apps");
  }
  const messageId = input.stableMessageId ?? randomUUID();
  const binding = { sessionId: input.sessionId, messageId };
  const attachments: PromptAttachment[] = await preparePromptAttachments(deps.pool, {
    attachments: input.turnInput.attachments,
    projectId: input.projectId,
    artifactsRoot: deps.artifactsRoot,
    actorUserId: input.actorUserId,
    binding,
  });
  try {
    const saved = await appendPlannerBriefMessage(deps, {
      sessionId: input.sessionId,
      content: input.turnInput.content,
      author: input.author,
      skills: [],
      attachments,
      messageId,
    });
    // A concurrent send with the same key saved it first: that send published it.
    if (!saved.inserted) return { kind: "replay", sessionId: input.sessionId, messageId, queued: false, replay: true };
    publishAcceptedAgentMessageEnvelopes(deps.bus, [saved.envelope]);
    return { kind: "accepted", sessionId: input.sessionId, messageId, queued: false, replay: false };
  } catch (error) {
    // Only a message that provably was not saved gives its files back, as the held path does.
    const saved = await deps.pool.query("SELECT 1 FROM agent_messages WHERE id = $1", [messageId]).catch(() => null);
    if (saved && saved.rows.length === 0) {
      await releasePromptAttachmentReservations(deps.pool, {
        attachments: input.turnInput.attachments,
        projectId: input.projectId,
        artifactsRoot: deps.artifactsRoot,
        actorUserId: input.actorUserId,
        binding,
      }).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * Seq allocations a Planner brief message tries before it gives up on a busy chat. Every round one
 * of the sends racing for a seq wins it, so N sends at once all land within N attempts; a Planner
 * brief sees one message, so this bound is far past any real race.
 */
const PLANNER_BRIEF_SEQ_ATTEMPTS = 20;

/**
 * Saves the message at the next free seq and proves it was saved. A Planner brief claims no turn, so
 * nothing serializes two sends: each reads the same latest seq. The insert-if-absent answers which
 * one took the seq; the other reads again, or finds its own message already saved by a concurrent
 * send with the same key (a replay). Never acknowledged on a row that was dropped.
 */
async function appendPlannerBriefMessage(
  deps: Pick<SubmitAgentTurnDeps, "pool" | "store">,
  input: UserMessageInput & { sessionId: string; messageId: string },
): Promise<{ envelope: AgentEventEnvelope; inserted: boolean }> {
  const { store } = deps;
  if (!store.appendMessageIfAbsent) {
    throw new DatabaseError("Agent message store cannot prove durable envelope insertion");
  }
  for (let attempt = 1; attempt <= PLANNER_BRIEF_SEQ_ATTEMPTS; attempt += 1) {
    const envelope = userMessageEnvelope({ ...input, seq: (await store.latestSeq(input.sessionId)) + 1 });
    const persistence = await store.appendMessageIfAbsent(envelope);
    if (persistence === "inserted") return { envelope, inserted: true };
    if (persistence === "exact_existing") return { envelope, inserted: false };
    const existing = await deps.pool.query<{ session_id: string }>(
      "SELECT session_id FROM agent_messages WHERE id = $1",
      [input.messageId],
    );
    const row = existing.rows[0];
    if (row) {
      if (row.session_id !== input.sessionId) throw new ConflictError("This message belongs to another chat");
      return { envelope, inserted: false };
    }
  }
  throw new ConflictError("The chat was busy saving another message. Send it again.");
}
