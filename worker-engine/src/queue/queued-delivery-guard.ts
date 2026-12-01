import { type AgentSession, agentSessionStopGeneration } from "@/agent/session.ts";
import { AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION } from "@/agent/session-terminal.ts";
import { USER_TURN_MESSAGE_TYPES } from "@/agent/user-turn-message-types.ts";
import { type AgentEventEnvelope, isAgentInterruptReason } from "@/shared/types/events.ts";
import { latestInterruptionWasStudioCut } from "./agent-turn-abort-disposition.ts";
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";
import { isLegacyDomainFollowUpTurn } from "./legacy-follow-up-drain.ts";
import type { QueueJob } from "./types.ts";

/**
 * Whether a picked-up queue delivery still belongs to the session, decided
 * before any sandbox, provider or billing work.
 *
 * - A Stop pressed while a delivery was still queued has no in-memory
 *   controller to abort. The interrupt route terminalizes the session row and
 *   emits its lifecycle immediately, while the queue receipt remains. Never
 *   revive that stopped delivery into `running`. A first delivery has no
 *   provider work to recover; a retried one is stopped when the route's
 *   durable lifecycle is bound to this exact user message, or — for a queued
 *   question answer — follows its answer row. Other interrupted
 *   retries still pass through the settlement/retry machinery.
 * - A Studio cut (a worker restart, a project computer restart) is not a Stop:
 *   it interrupts the running turn with a named reason, and a message queued
 *   behind that turn still runs.
 * - A follow-up queued behind a running turn carries the session's durable Stop
 *   count from when it was accepted. A Stop pressed since then cancels it; one
 *   pressed before it (the turn ahead was still unwinding) does not, so a
 *   message sent right after Stop runs, also after a worker restart. A first
 *   message carries the same count and still passes the stale check below.
 * - A stopped queued turn can be followed immediately by a new user turn that
 *   moves the session back to `queued` while the old receipt is still present.
 *   Initial turns persist their user envelope before enqueue, so a receipt that
 *   is not the latest user message is stale.
 * - A Studio-cut continuation runs only while the turn it continues is
 *   still the latest user message. A message the person queued behind that
 *   turn runs first and wins: the continuation is then skipped.
 */
export type QueuedDeliveryDecision =
  | { kind: "run" }
  | { kind: "run_after_studio_cut" }
  | { kind: "skip"; reason: string; fields?: Record<string, string | null> };

type GuardPayload = Pick<
  AgentTurnJobPayload,
  | "messageId"
  | "queuedUserMessage"
  | "acceptedAtStopGeneration"
  | "serverPrompt"
  | "serverFollowUp"
  | "continuesMessageId"
>;
type GuardSession = Pick<AgentSession, "status" | "provider_options">;

/** Whether `decideQueuedDelivery` needs the session transcript. */
export function queuedDeliveryNeedsTranscript(payload: GuardPayload, session: GuardSession): boolean {
  return (
    !isLegacyDomainFollowUpTurn(payload) &&
    (payload.continuesMessageId !== undefined ||
      session.status === "interrupted" ||
      (session.status === "queued" && payload.queuedUserMessage === undefined))
  );
}

export function decideQueuedDelivery(input: {
  payload: GuardPayload;
  session: GuardSession;
  attempts: number;
  /** The session transcript when `queuedDeliveryNeedsTranscript`, else empty. */
  messages: readonly AgentEventEnvelope[];
}): QueuedDeliveryDecision {
  const { payload, session, attempts, messages } = input;
  if (isLegacyDomainFollowUpTurn(payload)) return { kind: "run" };
  if (
    session.status === "interrupted" &&
    attempts > 0 &&
    (messages.some(
      (message) =>
        message.parent_id === payload.messageId &&
        message.message_type === "lifecycle" &&
        message.content.type === "lifecycle" &&
        message.content.status === "interrupted",
    ) ||
      answerTurnStoppedAfterAnswer(payload.messageId, messages))
  ) {
    return { kind: "skip", reason: "skipping stopped agent session queue entry" };
  }
  if (payload.acceptedAtStopGeneration !== undefined) {
    if (payload.acceptedAtStopGeneration !== agentSessionStopGeneration(session)) {
      return { kind: "skip", reason: "skipping a queued message the user stopped" };
    }
    const newer = payload.continuesMessageId ? newerUserMessage(payload, payload.continuesMessageId, messages) : null;
    if (newer) {
      return {
        kind: "skip",
        reason: "superseded_by_user_message",
        fields: { message_id: payload.messageId, latest_user_message_id: newer.id },
      };
    }
    return staleInitialDelivery(payload, session, messages) ?? { kind: "run" };
  }
  if (session.status === "interrupted" && attempts === 0) {
    return latestInterruptionWasStudioCut(messages)
      ? { kind: "run_after_studio_cut" }
      : { kind: "skip", reason: "skipping interrupted agent session queue entry" };
  }
  return staleInitialDelivery(payload, session, messages) ?? { kind: "run" };
}

/**
 * A queued question answer is keyed by its `agent_answer` row, but Stop parents
 * its lifecycle row on the asking `message` turn (`session-finalize.ts`), the
 * same ownership `session-terminal.ts` resolves an answer to. So an answer turn
 * was stopped when a user interruption — not a Studio cut — follows its
 * answer row in the transcript.
 */
function answerTurnStoppedAfterAnswer(messageId: string, messages: readonly AgentEventEnvelope[]): boolean {
  const answer = messages.find(
    (message) => message.id === messageId && message.role === "user" && message.message_type === "agent_answer",
  );
  if (!answer) return false;
  return messages.some(
    (message) =>
      message.seq > answer.seq &&
      message.message_type === "lifecycle" &&
      message.content.type === "lifecycle" &&
      message.content.status === "interrupted" &&
      !isAgentInterruptReason(message.content.interrupt_reason),
  );
}

function staleInitialDelivery(
  payload: GuardPayload,
  session: GuardSession,
  messages: readonly AgentEventEnvelope[],
): QueuedDeliveryDecision | null {
  if (session.status !== "queued" || payload.queuedUserMessage !== undefined) return null;
  // Initial deliveries are keyed by either the persisted message envelope or
  // the persisted answer envelope that resumes a question turn.
  const latest = latestUserMessage(messages);
  if (!latest || latest.id === payload.messageId) return null;
  return {
    kind: "skip",
    reason: "skipping stale queued agent session delivery",
    fields: { message_id: payload.messageId, latest_user_message_id: latest.id },
  };
}

/**
 * A message the person sent after the turn a continuation picks up. Only typed
 * `message` rows count: an answer given inside the cut turn is part of it. The
 * continuation's own row (written by an earlier delivery attempt) is not newer.
 */
function newerUserMessage(
  payload: GuardPayload,
  continuesMessageId: string,
  messages: readonly AgentEventEnvelope[],
): AgentEventEnvelope | null {
  const cut = messages.findIndex((message) => message.id === continuesMessageId);
  // The cut row is persisted before the continuation is queued; if it is missing
  // (e.g. compacted away) nothing can be shown to supersede it, so the continuation runs.
  if (cut < 0) return null;
  return (
    messages
      .slice(cut + 1)
      .find(
        (message) => message.role === "user" && message.message_type === "message" && message.id !== payload.messageId,
      ) ?? null
  );
}

function latestUserMessage(messages: readonly AgentEventEnvelope[]): AgentEventEnvelope | undefined {
  return [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === "user" && (USER_TURN_MESSAGE_TYPES as readonly string[]).includes(message.message_type),
    );
}

/**
 * The chat's earlier delivery this one must wait behind, or null when it may take the session.
 *
 * A deferral (a project-VM drain, a busy project tree) sends a turn that already started back to
 * the queue with a delay, and the session stays `queued`. Its job now sorts behind deliveries the
 * chat accepted later. If one of those took the session, its user row would land after the
 * deferred turn's, and the deferred turn, running last, could never settle the session
 * (`session-terminal.ts` ends only the latest typed user turn): the chat would stay `running` with
 * no job until the orphan sweep failed it. So a later delivery waits while an earlier one is still
 * in the queue, and every message runs in the order the chat accepted it.
 *
 * The earlier delivery is the one the session's claim names (a turn, or a follow-up whose pickup
 * moved the claim), or else the latest user-turn row's (a question answer's resume keeps the claim
 * on the asking turn). The claim's own delivery never waits, so no two deliveries can wait on each
 * other. Read only while `queued`, the one status a deferral restores; the transcript is read only
 * when the claim names another delivery that is no longer queued.
 */
export async function earlierQueuedDelivery(input: {
  payload: Pick<AgentTurnJobPayload, "messageId" | "sessionId">;
  session: Pick<AgentSession, "status" | "provider_options">;
  loadMessages: () => Promise<readonly AgentEventEnvelope[]>;
  /** The job while it is still pending or active in the queue, else null. */
  queuedJob: (jobId: string) => Promise<Pick<QueueJob, "run_id"> | null>;
}): Promise<string | null> {
  if (input.session.status !== "queued") return null;
  const claimed = input.session.provider_options[AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION];
  if (claimed === input.payload.messageId) return null;
  const queuedHere = async (jobId: string) => (await input.queuedJob(jobId))?.run_id === input.payload.sessionId;
  if (typeof claimed === "string" && (await queuedHere(claimed))) return claimed;
  const latest = latestUserMessage(await input.loadMessages());
  if (!latest || latest.id === input.payload.messageId || latest.id === claimed) return null;
  return (await queuedHere(latest.id)) ? latest.id : null;
}
