import { randomUUID } from "node:crypto";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { appendTerminalMessagesInTransaction, type TerminalMessageInput } from "@/agent/session.ts";
import {
  type AgentSessionClaimFence,
  type AgentSessionStartFence,
  catchUpChatActivity,
  claimNonceFromOptions,
  finalizePushTerminalTransitionInTransaction,
  finalizeSessionAndTaskWithMessage,
  type ProviderHealthObservation,
  type PushTerminalOutcome,
  type PushTerminalTransition,
  stopGenerationFromOptions,
} from "@/agent/session-finalize.ts";
import { sessionTaskStatusValueSql, sessionTaskStatusWriteGuardSql } from "@/agent/task-status-sync.ts";
import type { TurnTimingMetadata } from "@/agent/turn-timing.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { Logger } from "@/shared/logger.ts";
import type {
  AgentEventEnvelope,
  AgentEventPayload,
  AgentInterruptReason,
  AgentSessionStatus,
  AgentTurnFailureCause,
} from "@/shared/types/events.ts";
import { syncLegacyTaskWorkItem } from "@/tasks/work-item-dual-write.ts";
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";
import {
  classifyFinalDeliverySettlement,
  describeFinalDeliverySettlement,
  type FinalDeliverySettlement,
} from "./agent-turn-failure-cause.ts";
import {
  AGENT_WORKER_TERMINAL_MESSAGE_KEYS,
  buildSyntheticWorkerErrorInput,
  buildTerminalLifecycleInput,
} from "./agent-worker-lifecycle.ts";
import { deriveTurnFailureStreakOutcome, isPersonalProviderLimit } from "./consecutive-failure-evidence.ts";
import {
  finishTurnSettlement,
  TurnSettlementAckUnsafeError,
  type TurnSettlementState,
  type TurnSettlementTransaction,
} from "./turn-settlement-store.ts";
import type { QueueJob } from "./types.ts";

export const FINAL_ATTEMPT_ERROR_MESSAGE =
  "This generation failed and its retries were exhausted. Send a new message to try again.";

const SETTLEMENT_TERMINAL_SESSION_STATUS = {
  settled: "idle",
  settlement_failed: "error",
} as const satisfies Record<Extract<TurnSettlementState, "settled" | "settlement_failed">, AgentSessionStatus>;

export interface WorkerTerminalSettlementContext {
  owner: "worker";
  /** Every terminal disposition settles through `store.settleTerminalBundle`: status and rows commit together. */
  store: AgentSessionStore;
  syncTaskStatus?: (input: { taskId: string; sessionStatus: AgentSessionStatus }) => Promise<void>;
  onPushTerminalTransition?: (transition: Extract<PushTerminalTransition, { flipped: true }>) => Promise<void>;
  publishEnvelope?: (envelope: AgentEventEnvelope) => void;
  /**
   * Marks a successful turn's sender activated (admin-profiles/record-activation.ts).
   * Required so a worker cannot be built without deciding; null when it has no
   * database pool, which records nothing.
   */
  recordActivation: ((input: { userId: string; kind: "agent_run" }) => Promise<unknown>) | null;
  log: Pick<Logger, "warn" | "error">;
}

interface RecoveryTerminalSettlementContext {
  owner: "recovery";
  pool: PgPool;
  publishEnvelope?: (envelope: AgentEventEnvelope) => void;
}

interface OrphanTerminalSettlementContext {
  owner: "orphan";
  pool: PgPool;
  bus?: Pick<ChatEventBus, "publish">;
  onPushTerminalTransition?: (transition: Extract<PushTerminalTransition, { flipped: true }>) => Promise<void>;
  log: Pick<Logger, "error">;
  now?: () => Date;
}

interface LegacyTerminalSettlementContext {
  owner: "legacy_drain";
  client: TurnSettlementTransaction;
}

export type TurnTerminalSettlementContext =
  | WorkerTerminalSettlementContext
  | RecoveryTerminalSettlementContext
  | OrphanTerminalSettlementContext
  | LegacyTerminalSettlementContext;

interface TurnIdentity {
  sessionId: string;
  taskId: string;
  /** Stable user-message identity. */
  turnId: string;
}

/**
 * What the orphan sweep (`agent/orphan-session-recovery.ts`) tells the person.
 * The sweep knows only that the session was left `running` or `queued` and that
 * no queue entry will ever drive it again. It does not know why, so neither copy
 * names a cause such as a worker restart.
 */
const ORPHANED_TURN_NEVER_STARTED_MESSAGE =
  "This message never reached a worker, so it was never started. Send it again — the conversation context is preserved.";
const ORPHANED_TURN_STOPPED_MESSAGE =
  "This turn stopped without finishing and could not be picked up again. Send your message again — the conversation context is preserved.";

export type TurnTerminalDisposition =
  | ({
      kind: "runaway_archive";
      /** The claim the guard observed: a newer claim, or an archive already landed, wins. */
      claimFence: AgentSessionClaimFence;
      archiveDeferredCompaction: () => Promise<void>;
      buildEnvelopes: () => Promise<AgentEventEnvelope[]>;
    } & TurnIdentity)
  | ({ kind: "settlement_redelivery"; state: TurnSettlementState } & TurnIdentity)
  | ({
      kind: "budget_pause";
      markBudgetPauseFinalized: () => void;
      requestBudgetDecision: () => Promise<void>;
    } & TurnIdentity)
  | ({
      kind: "pre_provider_abort";
      error?: { message: string; causeCode?: AgentTurnFailureCause };
      interruptReason?: AgentInterruptReason;
      /** Set by a worker settling a turn whose start lost the race: it may end only this claim. */
      claimFence?: AgentSessionClaimFence;
    } & TurnIdentity)
  | ({ kind: "unsafe_replay"; message: string } & TurnIdentity)
  | ({ kind: "contention_cancel" } & TurnIdentity)
  | ({ kind: "contention_queue_failure"; message: string; providerError: ProviderSubscriptionTurnError } & TurnIdentity)
  | ({
      kind: "live_turn";
      status: AgentSessionStatus;
      pushOutcome: PushTerminalOutcome | null;
      providerObservation?: ProviderHealthObservation;
      operationalFailure: boolean;
      sawPersistedFailureEvent: boolean;
      failureMessage: string | null;
      failureCause?: AgentTurnFailureCause;
      interrupted: boolean;
      interruptReason?: AgentInterruptReason;
      failed: boolean;
      needsWork: boolean;
      timing?: TurnTimingMetadata;
      usage?: NonNullable<Extract<AgentEventPayload, { type: "lifecycle" }>["usage"]>;
      providerAuthError?: ProviderSubscriptionTurnError | null;
      providerAuthSelection?: ProviderAuthSelectionRow | null;
      budgetStopped: boolean;
      /** Set when a free trial stopped the turn: its lifecycle carries the refill time, and nothing is asked. */
      trialStopRefillsAt?: Date;
      /** Trial expiration, used when the final day has no next refill. */
      trialStopEndsAt?: Date;
      markTurnOutcomeRecorded: (recorded: boolean) => void;
      markBudgetPauseFinalized: () => void;
      requestBudgetDecision: () => Promise<void>;
      onTurnSettled?: (pushTransition: PushTerminalTransition) => Promise<void>;
      /**
       * Who a successful turn activates: the sender (`actorUserId`, else the task's creator)
       * of a `task_execution` turn. Null for a talent-briefing turn, which is not an agent
       * result, and when the sender is unknown.
       */
      activationUserId: string | null;
    } & TurnIdentity)
  | { kind: "final_delivery"; job: QueueJob; settlement: FinalDeliverySettlement }
  | ({
      kind: "recovery";
      turnId: string;
      state: Extract<TurnSettlementState, "settled" | "settlement_failed">;
    } & TurnIdentity)
  | ({ kind: "orphan"; neverStarted: boolean } & Pick<TurnIdentity, "sessionId">)
  | ({ kind: "legacy_drain"; turnId: string; markerField: string; markerValue: string } & TurnIdentity);

export interface TurnTerminalSettlementResult {
  flipped: boolean;
  ownsTerminalSettlement: boolean;
  /** The same turn's exact durable bundle already exists; post-commit idempotent work may resume. */
  replaysTerminalSettlement: boolean;
  ackSafe: boolean;
  pushTransition: PushTerminalTransition;
  /** Status this settlement actually recorded, after question-wait ownership is resolved. */
  effectiveTerminalStatus: AgentSessionStatus | null;
}

/** Non-terminal only: a terminal status always commits with its rows through `settleWorkerTerminalBundle`. */
async function finalizeSessionStatus(
  ctx: WorkerTerminalSettlementContext,
  sessionId: string,
  taskId: string,
  status: Extract<AgentSessionStatus, "running" | "queued">,
  opts?: {
    onlyIfInFlight?: boolean;
    startFence?: AgentSessionStartFence;
  },
): Promise<{ flipped: boolean }> {
  if (ctx.store.finalizeWithTask) return ctx.store.finalizeWithTask(sessionId, taskId, status, opts);
  if (opts?.onlyIfInFlight || opts?.startFence) {
    const session = await ctx.store.getById(sessionId);
    if (opts.onlyIfInFlight && session?.status !== "queued" && session?.status !== "running") return { flipped: false };
    if (
      opts.startFence &&
      (!session ||
        claimNonceFromOptions(session.provider_options) !== opts.startFence.claimNonce ||
        stopGenerationFromOptions(session.provider_options) !== opts.startFence.stopGeneration)
    ) {
      return { flipped: false };
    }
  }
  await ctx.store.setStatus(sessionId, status);
  return { flipped: true };
}

/**
 * Running/queued are not terminal and remain separately callable by the queue owner. A turn
 * start passes `startFence` (the session as the worker picked the turn up) so it never revives
 * a turn a Stop reached after pickup.
 */
export async function transitionTurnNonterminally(
  ctx: WorkerTerminalSettlementContext,
  input: Pick<TurnIdentity, "sessionId" | "taskId"> & {
    status: Extract<AgentSessionStatus, "running" | "queued">;
    onlyIfInFlight?: boolean;
    startFence?: AgentSessionStartFence;
  },
): Promise<{ flipped: boolean }> {
  if (input.onlyIfInFlight === undefined && input.startFence === undefined) {
    return finalizeSessionStatus(ctx, input.sessionId, input.taskId, input.status);
  }
  return finalizeSessionStatus(ctx, input.sessionId, input.taskId, input.status, {
    ...(input.onlyIfInFlight === undefined ? {} : { onlyIfInFlight: input.onlyIfInFlight }),
    ...(input.startFence === undefined ? {} : { startFence: input.startFence }),
  });
}

function requireWorkerContext(ctx: TurnTerminalSettlementContext): WorkerTerminalSettlementContext {
  if (ctx.owner !== "worker") throw new Error("Worker terminal disposition requires the worker settlement context");
  return ctx;
}

const emptyResult = (flipped = true, ackSafe = true): TurnTerminalSettlementResult => ({
  flipped,
  ownsTerminalSettlement: flipped,
  replaysTerminalSettlement: false,
  ackSafe,
  pushTransition: { flipped: false },
  effectiveTerminalStatus: null,
});

async function settleWorkerTerminalBundle(
  worker: WorkerTerminalSettlementContext,
  input: {
    sessionId: string;
    taskId: string;
    turnId: string;
    status: AgentSessionStatus;
    messages: readonly TerminalMessageInput[];
    pushOutcome?: PushTerminalOutcome | null;
    providerObservation?: ProviderHealthObservation;
    onlyIfInFlight?: boolean;
    claimFence?: AgentSessionClaimFence;
    turnOutcome?: { failed: boolean };
    questionWaitLifecycle?: TerminalMessageInput;
  },
): Promise<TurnTerminalSettlementResult & { turnOutcomeRecorded: boolean }> {
  if (!worker.store.settleTerminalBundle) throw new Error("Atomic terminal settlement is unavailable");
  let receipt: Awaited<ReturnType<NonNullable<AgentSessionStore["settleTerminalBundle"]>>>;
  try {
    receipt = await worker.store.settleTerminalBundle(input);
  } catch (error) {
    worker.log.error("atomic terminal settlement failed", {
      session_id: input.sessionId,
      status: input.status,
      error: String(error),
    });
    return { ...emptyResult(false, false), turnOutcomeRecorded: false };
  }
  if (receipt.durable) {
    for (const persisted of receipt.messages) {
      if (!persisted.inserted) continue;
      try {
        worker.publishEnvelope?.(persisted.envelope);
      } catch (error) {
        worker.log.warn("terminal event publish failed after durable settlement", {
          session_id: input.sessionId,
          seq: persisted.envelope.seq,
          error: String(error),
        });
      }
    }
  }
  return {
    flipped: receipt.ownsTerminalSettlement,
    ownsTerminalSettlement: receipt.ownsTerminalSettlement,
    replaysTerminalSettlement:
      receipt.durable &&
      !receipt.ownsTerminalSettlement &&
      receipt.messages.length === input.messages.length &&
      receipt.messages.length > 0 &&
      receipt.messages.every((message) => !message.inserted),
    ackSafe: receipt.durable,
    pushTransition: receipt.pushTransition,
    effectiveTerminalStatus: receipt.effectiveTerminalStatus,
    turnOutcomeRecorded: receipt.turnOutcomeRecorded,
  };
}

/**
 * The sole terminal-session command. Each disposition keeps its historical
 * instruction point, write order, error guards, and partial-failure behavior.
 */
export async function settleTurnTerminally(
  ctx: TurnTerminalSettlementContext,
  disposition: TurnTerminalDisposition,
): Promise<TurnTerminalSettlementResult> {
  const durableTurnId = "turnId" in disposition ? disposition.turnId : "";
  switch (disposition.kind) {
    case "runaway_archive": {
      const worker = requireWorkerContext(ctx);
      const envelopes = await disposition.buildEnvelopes();
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status: "archived",
        onlyIfInFlight: false,
        claimFence: disposition.claimFence,
        messages: envelopes.map(({ id: _id, seq: _seq, ...envelope }) => ({
          ...envelope,
          idempotencyKey:
            envelope.message_type === "error"
              ? AGENT_WORKER_TERMINAL_MESSAGE_KEYS.runawayError
              : AGENT_WORKER_TERMINAL_MESSAGE_KEYS.runawayLifecycle,
        })),
      });
      if (result.ownsTerminalSettlement || result.replaysTerminalSettlement) {
        await disposition.archiveDeferredCompaction();
      }
      return result;
    }

    case "settlement_redelivery": {
      const worker = requireWorkerContext(ctx);
      const status =
        disposition.state === "settled" || disposition.state === "settlement_failed"
          ? SETTLEMENT_TERMINAL_SESSION_STATUS[disposition.state]
          : null;
      if (!status) return emptyResult(false);
      // One transaction, like every other terminal disposition: a session the redelivery ends
      // never stays terminal without the row that explains it, and an unsaved bundle reports
      // `ackSafe: false` so the redelivery is retried instead of acknowledged.
      return settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status,
        messages: [
          buildTerminalLifecycleInput({
            sessionId: disposition.sessionId,
            status,
            idempotencyKey: AGENT_WORKER_TERMINAL_MESSAGE_KEYS.settlementRedeliveryLifecycle,
          }),
        ],
      });
    }

    case "budget_pause": {
      const worker = requireWorkerContext(ctx);
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status: "interrupted",
        messages: [buildTerminalLifecycleInput({ sessionId: disposition.sessionId, status: "interrupted" })],
      });
      if (result.ownsTerminalSettlement) {
        await worker
          .syncTaskStatus?.({ taskId: disposition.taskId, sessionStatus: "interrupted" })
          .catch((error) =>
            worker.log.warn("syncTaskStatus failed", { session_id: disposition.sessionId, error: String(error) }),
          );
      }
      if (result.ownsTerminalSettlement || result.replaysTerminalSettlement) {
        disposition.markBudgetPauseFinalized();
        await disposition.requestBudgetDecision();
      }
      return result;
    }

    case "pre_provider_abort": {
      const worker = requireWorkerContext(ctx);
      const status: AgentSessionStatus = disposition.error ? "error" : "interrupted";
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status,
        ...(disposition.claimFence ? { claimFence: disposition.claimFence } : {}),
        messages: [
          ...(disposition.error
            ? [
                buildSyntheticWorkerErrorInput({
                  sessionId: disposition.sessionId,
                  message: disposition.error.message,
                  causeCode: disposition.error.causeCode,
                }),
              ]
            : []),
          buildTerminalLifecycleInput({
            sessionId: disposition.sessionId,
            status,
            interruptReason: disposition.interruptReason,
          }),
        ],
      });
      if (result.ownsTerminalSettlement) {
        await worker
          .syncTaskStatus?.({ taskId: disposition.taskId, sessionStatus: status })
          .catch((error) =>
            worker.log.warn("syncTaskStatus failed", { session_id: disposition.sessionId, error: String(error) }),
          );
      }
      return result;
    }

    case "unsafe_replay": {
      const worker = requireWorkerContext(ctx);
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status: "error",
        messages: [
          buildSyntheticWorkerErrorInput({
            sessionId: disposition.sessionId,
            message: disposition.message,
            causeCode: "retry_refused_unsafe",
          }),
          buildTerminalLifecycleInput({ sessionId: disposition.sessionId, status: "error" }),
        ],
      });
      if (result.ownsTerminalSettlement) {
        await worker
          .syncTaskStatus?.({ taskId: disposition.taskId, sessionStatus: "error" })
          .catch((error) =>
            worker.log.warn("syncTaskStatus failed", { session_id: disposition.sessionId, error: String(error) }),
          );
      }
      return result;
    }

    case "contention_cancel": {
      const worker = requireWorkerContext(ctx);
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status: "interrupted",
        messages: [buildTerminalLifecycleInput({ sessionId: disposition.sessionId, status: "interrupted" })],
      });
      if (result.ownsTerminalSettlement) {
        await worker
          .syncTaskStatus?.({ taskId: disposition.taskId, sessionStatus: "interrupted" })
          .catch(() => undefined);
      }
      return result;
    }

    case "contention_queue_failure": {
      const worker = requireWorkerContext(ctx);
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status: "error",
        messages: [
          buildSyntheticWorkerErrorInput({ sessionId: disposition.sessionId, message: disposition.message }),
          buildTerminalLifecycleInput({
            sessionId: disposition.sessionId,
            status: "error",
            providerAuthError: disposition.providerError,
          }),
        ],
      });
      if (result.ownsTerminalSettlement) {
        await worker.syncTaskStatus?.({ taskId: disposition.taskId, sessionStatus: "error" }).catch(() => undefined);
      }
      return result;
    }

    case "live_turn": {
      const worker = requireWorkerContext(ctx);
      const successful =
        disposition.status === "idle" &&
        !disposition.operationalFailure &&
        !disposition.interrupted &&
        !disposition.failed &&
        !disposition.needsWork;
      const hasPersonalProviderLimitFailure = isPersonalProviderLimit(
        disposition.providerAuthError,
        disposition.providerAuthSelection,
      );
      const failureStreak = deriveTurnFailureStreakOutcome({
        interrupted: disposition.interrupted,
        personalProviderLimit: hasPersonalProviderLimitFailure,
        failed: disposition.failed,
        needsWork: disposition.needsWork,
      });
      const lifecycleInput = {
        sessionId: disposition.sessionId,
        timing: disposition.timing,
        usage: disposition.usage,
        providerAuthError: disposition.providerAuthError,
        providerAuthSelection: disposition.providerAuthSelection,
        failureStreak: failureStreak.recorded ? failureStreak.marker : undefined,
        trialStopRefillsAt: disposition.trialStopRefillsAt,
        trialStopEndsAt: disposition.trialStopEndsAt,
      };
      const settlement = await settleWorkerTerminalBundle(worker, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        turnId: durableTurnId,
        status: disposition.status,
        questionWaitLifecycle: buildTerminalLifecycleInput({ ...lifecycleInput, status: "awaiting_user" }),
        pushOutcome: disposition.pushOutcome,
        providerObservation: disposition.providerObservation,
        messages: [
          ...(disposition.operationalFailure &&
          !disposition.sawPersistedFailureEvent &&
          !hasPersonalProviderLimitFailure
            ? [
                buildSyntheticWorkerErrorInput({
                  sessionId: disposition.sessionId,
                  message: disposition.failureMessage ?? "Agent turn failed",
                  causeCode: disposition.failureCause,
                }),
              ]
            : []),
          buildTerminalLifecycleInput({
            ...lifecycleInput,
            status: disposition.status,
            interruptReason: disposition.interruptReason,
          }),
        ],
        turnOutcome: failureStreak.recorded ? { failed: failureStreak.failed } : undefined,
      });
      disposition.markTurnOutcomeRecorded(settlement.turnOutcomeRecorded);
      if (settlement.ackSafe && !settlement.ownsTerminalSettlement && !settlement.replaysTerminalSettlement) {
        // The job is acknowledged without this turn moving the session: another owner (a Stop,
        // a newer turn) holds it. Say so, or a chat this leaves `running` has no trail at all.
        worker.log.warn("live turn ended without settling its session", {
          session_id: disposition.sessionId,
          task_id: disposition.taskId,
          turn_id: durableTurnId,
          status: disposition.status,
        });
      }
      if (settlement.ackSafe && settlement.ownsTerminalSettlement) {
        if (!settlement.effectiveTerminalStatus) {
          throw new Error("Owned terminal settlement did not report its effective status");
        }
        await worker
          .syncTaskStatus?.({ taskId: disposition.taskId, sessionStatus: settlement.effectiveTerminalStatus })
          .catch((error) =>
            worker.log.warn("syncTaskStatus failed", { session_id: disposition.sessionId, error: String(error) }),
          );
        if (disposition.budgetStopped) {
          disposition.markBudgetPauseFinalized();
          await disposition.requestBudgetDecision();
        }
        if (disposition.onTurnSettled) {
          await disposition.onTurnSettled(settlement.pushTransition).catch((error) =>
            worker.log.warn("onTurnSettled hook failed", {
              session_id: disposition.sessionId,
              error: String(error),
            }),
          );
        }
        // Last and never awaited: a person's first result is admin bookkeeping, so
        // this write can neither delay nor fail the settlement or the hooks above.
        const activationUserId = disposition.activationUserId;
        const recordActivation = worker.recordActivation;
        if (successful && settlement.effectiveTerminalStatus === "idle" && activationUserId && recordActivation) {
          void Promise.resolve()
            .then(() => recordActivation({ userId: activationUserId, kind: "agent_run" }))
            .catch((error) =>
              worker.log.warn("activation not recorded", { session_id: disposition.sessionId, error: String(error) }),
            );
        }
      }
      return settlement;
    }

    case "final_delivery": {
      const worker = requireWorkerContext(ctx);
      const payload = disposition.job.payload as Partial<AgentTurnJobPayload>;
      // The branch requires a messageId before it can settle atomically, and its
      // empty result carries the second flag.
      if (
        typeof payload.sessionId !== "string" ||
        typeof payload.taskId !== "string" ||
        typeof payload.messageId !== "string"
      ) {
        return emptyResult(false, false);
      }
      // The snapshot-replacement case this branch adds now lives inside
      // describeFinalDeliverySettlement, which main made the single owner of the
      // message and the recoverability decision. Recomputing either here would
      // fork that decision in two places.
      const { message, recoverable } = describeFinalDeliverySettlement(
        disposition.settlement,
        FINAL_ATTEMPT_ERROR_MESSAGE,
      );
      const result = await settleWorkerTerminalBundle(worker, {
        sessionId: payload.sessionId,
        taskId: payload.taskId,
        turnId: payload.messageId,
        status: "error",
        pushOutcome: "failed",
        messages: [
          buildSyntheticWorkerErrorInput({
            sessionId: payload.sessionId,
            message,
            causeCode: classifyFinalDeliverySettlement(disposition.settlement),
            recoverable,
          }),
          buildTerminalLifecycleInput({ sessionId: payload.sessionId, status: "error" }),
        ],
      });
      if (result.ackSafe && result.ownsTerminalSettlement) {
        await worker.syncTaskStatus?.({ taskId: payload.taskId, sessionStatus: "error" });
      }
      if (result.pushTransition.flipped && worker.onPushTerminalTransition) {
        await worker
          .onPushTerminalTransition(result.pushTransition)
          .catch(() => worker.log.warn("dead-letter push settlement failed", { event: "dead_letter_push_failed" }));
      }
      return result;
    }

    case "recovery": {
      if (ctx.owner !== "recovery") throw new Error("Recovery terminal disposition requires its settlement context");
      const terminal = await finalizeSessionAndTaskWithMessage(ctx.pool, {
        sessionId: disposition.sessionId,
        taskId: disposition.taskId,
        status: SETTLEMENT_TERMINAL_SESSION_STATUS[disposition.state],
        lifecycle: {
          id: randomUUID(),
          session_id: disposition.sessionId,
          seq: 0,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: SETTLEMENT_TERMINAL_SESSION_STATUS[disposition.state] },
          parent_id: null,
          subagent_id: null,
          created_at: new Date(),
        },
        onlyIfInFlight: true,
      });
      if (terminal.flipped) ctx.publishEnvelope?.(terminal.envelope);
      const proof = await finishTurnSettlement(ctx.pool, {
        sessionId: disposition.sessionId,
        turnId: durableTurnId,
        state: disposition.state,
      });
      if (proof.outcome === "missing" || proof.outcome === "still_pending") {
        throw new TurnSettlementAckUnsafeError(proof, {
          sessionId: disposition.sessionId,
          turnId: durableTurnId,
        });
      }
      return emptyResult();
    }

    case "orphan": {
      if (ctx.owner !== "orphan") throw new Error("Orphan terminal disposition requires its settlement context");
      const now = ctx.now?.() ?? new Date();
      const messages: TerminalMessageInput[] = [
        {
          idempotencyKey: "orphan-error",
          session_id: disposition.sessionId,
          role: "system",
          message_type: "error",
          content: {
            type: "error",
            message: disposition.neverStarted ? ORPHANED_TURN_NEVER_STARTED_MESSAGE : ORPHANED_TURN_STOPPED_MESSAGE,
            recoverable: true,
          },
          parent_id: null,
          subagent_id: null,
          created_at: now,
        },
        {
          idempotencyKey: "orphan-lifecycle",
          session_id: disposition.sessionId,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "error" },
          parent_id: null,
          subagent_id: null,
          created_at: now,
        },
      ];
      const client = await ctx.pool.connect();
      let committed = false;
      let transition: PushTerminalTransition = { flipped: false };
      let persisted: Awaited<ReturnType<typeof appendTerminalMessagesInTransaction>> = [];
      try {
        await client.query("BEGIN");
        const session = await client.query<{ task_id: string; turn_id: string | null }>(
          `SELECT sessions.task_id,
                  (SELECT id FROM agent_messages
                    WHERE session_id = sessions.id AND role = 'user'
                    ORDER BY seq DESC LIMIT 1) AS turn_id
             FROM agent_sessions AS sessions
            WHERE sessions.id = $1
            FOR UPDATE`,
          [disposition.sessionId],
        );
        const taskId = session.rows[0]?.task_id;
        if (!taskId) {
          await client.query("ROLLBACK");
          return emptyResult(false);
        }
        const turnId = session.rows[0]?.turn_id ?? `orphan:${disposition.sessionId}`;
        persisted = await appendTerminalMessagesInTransaction(client, turnId, messages);
        // The transactional variant, like every other call site inside a
        // transaction. `finalizePushTerminalTransition` wraps the same query in
        // `withDbRetry`, which would re-issue it on THIS client — the one that
        // already holds an open BEGIN and a `FOR UPDATE` lock on the session
        // row. A transient-connection retry there does not get a fresh pool
        // checkout: it repeats the statement on a connection that may already
        // be broken, holds the session lock across every attempt, and can
        // swallow the rollback the `finally` below depends on.
        transition = await finalizePushTerminalTransitionInTransaction(client, {
          sessionId: disposition.sessionId,
          taskId,
          outcome: "failed",
          lastMessageAt: now,
        });
        if (!transition.flipped) {
          await client.query("ROLLBACK");
          return emptyResult(false);
        }
        await client.query("COMMIT");
        committed = true;
      } finally {
        if (!committed) await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
      await catchUpChatActivity(ctx.pool, transition.taskId);
      for (const result of persisted) {
        if (result.inserted) ctx.bus?.publish(result.envelope);
      }
      if (ctx.onPushTerminalTransition) {
        await ctx
          .onPushTerminalTransition(transition)
          .catch(() =>
            ctx.log.error("orphan web push settlement failed", { event: "orphan_web_push_settlement_failed" }),
          );
      }
      return {
        flipped: true,
        ownsTerminalSettlement: true,
        replaysTerminalSettlement: false,
        ackSafe: true,
        pushTransition: transition,
        effectiveTerminalStatus: "error",
      };
    }

    case "legacy_drain": {
      if (ctx.owner !== "legacy_drain") {
        throw new Error("Legacy-drain terminal disposition requires its settlement context");
      }
      await ctx.client.query(
        `UPDATE agent_messages
            SET content = content || jsonb_build_object($3::text, $4::text)
          WHERE id = $1
            AND session_id = $2`,
        [durableTurnId, disposition.sessionId, disposition.markerField, disposition.markerValue],
      );
      await ctx.client.query(`UPDATE agent_sessions SET status = 'idle', updated_at = now() WHERE id = $1`, [
        disposition.sessionId,
      ]);
      const mirroredStatus = await ctx.client.query(
        `UPDATE tasks SET status = ${sessionTaskStatusValueSql("$2::text")}, updated_at = now()
          WHERE id = $1 AND status <> $2 AND ${sessionTaskStatusWriteGuardSql("$2::text")}`,
        [disposition.taskId, "completed"],
      );
      if (mirroredStatus.rowCount)
        await syncLegacyTaskWorkItem(ctx.client, disposition.taskId, null, { settled: true });
      return emptyResult();
    }
  }
}
