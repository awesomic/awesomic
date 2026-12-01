/**
 * Continues a reply Studio itself cut off.
 *
 * Two cuts end a running turn although nobody chose to stop it, and both
 * settle it `interrupted` with a named `interrupt_reason`:
 *
 * - `worker_restart`: a deploy gives a running turn a grace period, then aborts
 *   it with `AGENT_TURN_ABORT_REASONS.WorkerShutdown`.
 * - `project_vm_session_limit`: the turn's shared project computer reaches its
 *   24-hour session limit and restarts (`ProjectVmSessionLimitError`).
 *
 * The cut turn's worker then queues one follow-up turn: same chat, same author,
 * told to carry on. While the old computer drains, the follow-up's attach is
 * refused with `DrainInProgressError`, which requeues it, so a session-limit cut
 * continues on a fresh computer. A turn the person stopped, a budget pause, and
 * a scheduled run are never continued, and a continuation is never continued
 * again, whatever cut it.
 *
 * The follow-up carries the Stop count read when the cut turn was picked up.
 * Stop is first-reason-wins, so a Stop pressed during the shutdown drain still
 * records `worker_restart` — but it bumps the count, and the queued-delivery
 * guard then drops this follow-up instead of running it. It also carries the
 * cut turn's id (`continuesMessageId`): a message the person queued behind the
 * cut turn runs first, and the guard then drops the continuation.
 */
import { randomUUID } from "node:crypto";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { Logger } from "@/shared/logger.ts";
import {
  type AgentEventEnvelope,
  type AgentInterruptReason,
  isAgentInterruptReason,
  type MessageAuthorPayload,
} from "@/shared/types/events.ts";
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";

/** What the follow-up tells the agent, per cut; a new cut must name its own words. */
export const STUDIO_CUT_CONTINUATION_MESSAGES: Readonly<Record<AgentInterruptReason, string>> = {
  worker_restart:
    "Studio was updated and restarted while you were working. Continue the user's request from where you stopped. Check the workspace for work you already did before redoing anything.",
  project_vm_session_limit:
    "Your previous run was stopped because the project computer had to restart, so processes you started and files outside the project may be gone. Continue the user's request from where you stopped. Check the workspace for work you already did before redoing anything.",
};

export interface StudioCutContinuationInput {
  /** The payload of the turn that just settled. */
  payload: AgentTurnJobPayload;
  interruptReason: AgentInterruptReason | undefined;
  userStopped: boolean;
  budgetStopped: boolean;
  /** The session's Stop count when the cut turn was picked up. */
  pickupStopGeneration: number;
}

export interface StudioCutContinuationDeps {
  store: Pick<AgentSessionStore, "loadMessage" | "loadMessages">;
  /** The balance check a person's own message passes at submit; absent when billing is off. */
  checkQuota?: (userId: string, teamId: string | null) => Promise<{ allowed: boolean }>;
  enqueue: (payload: AgentTurnJobPayload) => Promise<void>;
  log: Pick<Logger, "info" | "warn">;
}

/** Why a settled turn is not continued; null when it is a Studio cut that may continue. */
export function studioCutContinuationRefusal(input: StudioCutContinuationInput): string | null {
  if (!isAgentInterruptReason(input.interruptReason)) return "not_a_studio_cut";
  if (input.userStopped) return "user_stop";
  if (input.budgetStopped) return "budget_pause";
  if (input.payload.scheduledRunExecutionId) return "scheduled_run";
  if (input.payload.continuation !== undefined) return "already_a_continuation";
  return null;
}

/** The follow-up job for the input's cut; call only when `studioCutContinuationRefusal` returned null. */
export function studioCutContinuationPayload(
  input: StudioCutContinuationInput & { interruptReason: AgentInterruptReason },
  author: MessageAuthorPayload,
): AgentTurnJobPayload {
  const { payload, interruptReason: cut } = input;
  // The route receipt is checked all-or-nothing at pickup, so it moves as one,
  // exactly as the cut turn carried it.
  const route =
    payload.requestedProvider !== undefined ||
    payload.requestedModel !== undefined ||
    payload.routingReason !== undefined ||
    payload.routeDecision !== undefined
      ? {
          requestedProvider: payload.requestedProvider,
          requestedModel: payload.requestedModel,
          routingReason: payload.routingReason,
          routeDecision: payload.routeDecision,
        }
      : {};
  return {
    sessionId: payload.sessionId,
    taskId: payload.taskId,
    messageId: randomUUID(),
    actorUserId: payload.actorUserId,
    queuedUserMessage: STUDIO_CUT_CONTINUATION_MESSAGES[cut],
    queuedUserAuthor: author,
    continuation: cut,
    continuesMessageId: payload.messageId,
    acceptedAtStopGeneration: input.pickupStopGeneration,
    // Keeps the one-hop cross-chat delivery limit on a continued delivery turn.
    projectChatDeliveryDepth: payload.projectChatDeliveryDepth,
    ...route,
    model: payload.model,
    imageModel: payload.imageModel,
    videoModel: payload.videoModel,
    reasoningEffort: payload.reasoningEffort,
    studioMediaPolicy: payload.studioMediaPolicy,
    // Same funding source and the same capabilities the person chose for the cut
    // turn; attachments and media context were already consumed by it.
    authSourceOverride: payload.authSourceOverride,
    queuedUserSkills: payload.queuedUserSkills,
    queuedUserSkillBindings: payload.queuedUserSkillBindings,
    queuedUserApps: payload.queuedUserApps,
  };
}

/**
 * Queues the follow-up that continues a reply Studio cut off. Called only
 * after the cut turn's settlement is durable; any failure leaves the chat
 * paused, exactly as it was before this existed.
 */
export async function enqueueStudioCutContinuation(
  deps: StudioCutContinuationDeps,
  input: StudioCutContinuationInput & { quotaActorUserId: string | null; teamId: string | null },
): Promise<void> {
  const { payload, interruptReason: cut } = input;
  const fields = { session_id: payload.sessionId, task_id: payload.taskId, interrupt_reason: cut };
  const refuse = (reason: string) => deps.log.info("not continuing a turn Studio cut off", { ...fields, reason });
  // An ordinary interruption (no Studio cut) is not a refusal worth a log line.
  if (!isAgentInterruptReason(cut)) return;
  const refusal = studioCutContinuationRefusal(input);
  if (refusal !== null) return refuse(refusal);
  try {
    const author = await cutTurnAuthor(deps.store, payload);
    if (!author) return refuse("no_author");
    if (deps.checkQuota && input.quotaActorUserId) {
      const quota = await deps.checkQuota(input.quotaActorUserId, input.teamId);
      if (!quota.allowed) return refuse("quota_exceeded");
    }
    // It carries on the cut turn's work, so it pays with the team that admitted that turn.
    const continuation = {
      ...studioCutContinuationPayload({ ...input, interruptReason: cut }, author),
      ...(input.teamId ? { payerTeamId: input.teamId } : {}),
    };
    await deps.enqueue(continuation);
    deps.log.info("queued a continuation for a turn Studio cut off", {
      ...fields,
      message_id: continuation.messageId,
    });
  } catch (err) {
    deps.log.warn("failed to queue a Studio-cut continuation", { ...fields, error: String(err) });
  }
}

/**
 * The cut turn's author, only when it is the turn's payer: a continuation must
 * never run with one person's authority and another's billing. It is the cut
 * turn's own user row (a typed message or a question answer); an answer row
 * without one falls back to the latest typed message's author.
 */
async function cutTurnAuthor(
  store: StudioCutContinuationDeps["store"],
  payload: AgentTurnJobPayload,
): Promise<MessageAuthorPayload | undefined> {
  const author = await cutTurnRowAuthor(store, payload);
  return author && "id" in author && author.id === payload.actorUserId ? author : undefined;
}

async function cutTurnRowAuthor(
  store: StudioCutContinuationDeps["store"],
  payload: AgentTurnJobPayload,
): Promise<MessageAuthorPayload | undefined> {
  const row = store.loadMessage
    ? await store.loadMessage(payload.sessionId, payload.messageId)
    : ((await store.loadMessages(payload.sessionId)).find((message) => message.id === payload.messageId) ?? null);
  const own = rowAuthor(row);
  if (own || row?.content.type !== "agent_answer") return own;
  const messages = await store.loadMessages(payload.sessionId);
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message?.message_type === "message" && message.content.type === "message") {
      const author = rowAuthor(message);
      if (author) return author;
    }
  }
  return undefined;
}

function rowAuthor(row: AgentEventEnvelope | null | undefined): MessageAuthorPayload | undefined {
  if (row?.role !== "user") return undefined;
  const content = row.content;
  if (content.type === "message" && content.role === "user") return content.author;
  if (content.type === "agent_answer") return content.author;
  return undefined;
}
