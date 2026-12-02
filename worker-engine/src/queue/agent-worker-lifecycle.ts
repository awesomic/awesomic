import { randomUUID } from "node:crypto";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { AgentSessionStore, TerminalMessageInput } from "@/agent/session.ts";
import type { TurnTimingMetadata } from "@/agent/turn-timing.ts";
import type { WorkspaceSettlementReceipt } from "@/agent/workspace-settlement-receipt.ts";
import type { ProviderAuthSelectionRow } from "@/integrations/provider-subscription-store.ts";
import type { Logger } from "@/shared/logger.ts";
import {
  type AgentEventEnvelope,
  type AgentEventPayload,
  type AgentInterruptReason,
  type AgentRuntimePreparation,
  type AgentSessionStatus,
  type AgentTurnFailureCause,
  type LifecyclePayload,
  PROVIDER_AUTH_PROVENANCE_FIELD_NAMES,
  type TaskVmRecoveryPayload,
  type TurnFailureStreakOutcome,
} from "@/shared/types/events.ts";
import { bindProviderAuthTerminalFailure } from "./agent-turn-execution.ts";
import { settleTurnFailureStreak, type TurnFailureStreakEvidence } from "./consecutive-failure-evidence.ts";

export const AGENT_WORKER_TERMINAL_MESSAGE_KEYS = {
  error: "terminal-error",
  lifecyclePrefix: "terminal-lifecycle",
  providerAuthLifecycle: "provider-auth-terminal",
  runawayError: "runaway-error",
  runawayLifecycle: "runaway-lifecycle",
  /**
   * Its own identity, not `terminal-lifecycle:<status>`: when the live turn already saved its
   * bundle, that row carries timing and usage the redelivery never has, so reusing its key
   * would read as the same identity with different content and never settle.
   */
  settlementRedeliveryLifecycle: "settlement-redelivery-lifecycle",
  orphanError: "orphan-error",
  orphanLifecycle: "orphan-lifecycle",
  cursorFakeSourceProbe: "cursor-fake-source-probe",
  cursorFakePullDiagnostic: "cursor-fake-pull-diagnostic",
} as const;

export function terminalLifecycleMessageKey(status: AgentSessionStatus): string {
  return `${AGENT_WORKER_TERMINAL_MESSAGE_KEYS.lifecyclePrefix}:${status}`;
}

interface AgentWorkerLifecycleDeps {
  store: AgentSessionStore;
  bus: ChatEventBus;
  log: Logger;
  /**
   * Serializes a running-lifecycle write against other writers of the session's
   * next sequence number in this process (the Instant Read note) and gives the
   * lowest number it may not take. Defaults to running the write alone.
   */
  serializeSeqWrite?: <T>(sessionId: string, write: (seqFloor: number) => Promise<T>) => Promise<T>;
}

export function createAgentWorkerLifecycle(deps: AgentWorkerLifecycleDeps) {
  const serializeSeqWrite =
    deps.serializeSeqWrite ?? (<T>(_sessionId: string, write: (seqFloor: number) => Promise<T>) => write(0));

  function appendRunningLifecycle(sessionId: string, extra: Partial<LifecyclePayload>): Promise<void> {
    return serializeSeqWrite(sessionId, (seqFloor) => appendRunningLifecycleAbove(sessionId, extra, seqFloor));
  }

  async function appendRunningLifecycleAbove(
    sessionId: string,
    extra: Partial<LifecyclePayload>,
    seqFloor: number,
  ): Promise<void> {
    const startSeq = await deps.store.latestSeq(sessionId).catch(() => 0);
    const envelope: AgentEventEnvelope = {
      id: randomUUID(),
      session_id: sessionId,
      seq: Math.max(startSeq, seqFloor) + 1,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "running", ...extra },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    };
    await deps.store.appendMessage(envelope);
    try {
      deps.bus.publish(envelope);
    } catch (error) {
      deps.log.warn("running lifecycle publish failed after persistence", {
        session_id: sessionId,
        seq: envelope.seq,
        error: String(error),
      });
    }
  }

  async function appendTaskVmRecoveryLifecycle(
    sessionId: string,
    state: TaskVmRecoveryPayload["state"],
    receipt: WorkspaceSettlementReceipt | null = null,
  ): Promise<void> {
    await appendRunningLifecycle(sessionId, { task_vm_recovery: buildTaskVmRecoveryPayload(state, receipt) });
  }

  async function appendRuntimePreparationLifecycle(
    sessionId: string,
    preparation: AgentRuntimePreparation | null,
  ): Promise<void> {
    await appendRunningLifecycle(sessionId, preparation ? { runtime_preparation: preparation } : {});
  }

  async function persistTerminalRow(turnId: string, input: TerminalMessageInput): Promise<AgentEventEnvelope | null> {
    if (!deps.store.appendTerminalMessages) throw new Error("Terminal message persistence is unavailable");
    const persisted = await deps.store.appendTerminalMessages(turnId, [input]);
    const result = persisted[0];
    if (!result) throw new Error("Terminal message persistence returned no result");
    return result.inserted ? result.envelope : null;
  }

  /**
   * `recoverable` drives the user-facing copy: the UI offers a retry affordance
   * for a recoverable error. A deterministic failure — one where another delivery
   * re-reads the same host tree and fails identically — must pass `false`, or the
   * designer is told "Retrying usually works" for something retrying can never fix.
   */
  async function appendSyntheticWorkerError(
    sessionId: string,
    turnId: string,
    message: string,
    causeCode?: AgentTurnFailureCause,
    recoverable = true,
    idempotencyKey: string = AGENT_WORKER_TERMINAL_MESSAGE_KEYS.error,
  ): Promise<void> {
    const errorEnvelope = await persistTerminalRow(
      turnId,
      buildSyntheticWorkerErrorInput({ sessionId, message, causeCode, recoverable, idempotencyKey }),
    );
    if (errorEnvelope) deps.bus.publish(errorEnvelope);
  }

  /**
   * `failureStreak` records what this settlement did to the consecutive-failure
   * streak, and is passed only where a turn outcome was actually recorded. The
   * other callers here settle a status without recording one (an interrupt, a
   * contention re-queue), and must leave the field absent so the breaker's
   * evidence scan reads straight through them.
   */
  async function appendTerminalLifecycle(
    sessionId: string,
    turnId: string,
    status: AgentSessionStatus,
    timing?: TurnTimingMetadata,
    usage?: NonNullable<Extract<AgentEventPayload, { type: "lifecycle" }>["usage"]>,
    providerAuthError?: ProviderSubscriptionTurnError | null,
    providerAuthSelection?: ProviderAuthSelectionRow | null,
    failureStreak?: TurnFailureStreakOutcome,
    interruptReason?: AgentInterruptReason,
    idempotencyKey?: string,
    causeCode?: AgentTurnFailureCause,
  ): Promise<void> {
    const lifecycleEnvelope = await persistTerminalRow(
      turnId,
      buildTerminalLifecycleInput({
        sessionId,
        status,
        timing,
        usage,
        providerAuthError,
        providerAuthSelection,
        failureStreak,
        causeCode,
        interruptReason,
        idempotencyKey,
      }),
    );
    if (!lifecycleEnvelope) return;
    try {
      deps.bus.publish(lifecycleEnvelope);
    } catch (error) {
      deps.log.warn("terminal lifecycle publish failed after persistence", {
        session_id: sessionId,
        seq: lifecycleEnvelope.seq,
        error: String(error),
      });
    }
  }

  async function appendProviderAuthTerminalFailure(
    sessionId: string,
    turnId: string,
    selection: ProviderAuthSelectionRow | null,
    error: ProviderSubscriptionTurnError,
    provider: ProviderAuthSelectionRow["provider"],
    failureStreak?: TurnFailureStreakOutcome,
    idempotencyKey?: string,
  ): Promise<void> {
    const failed = await persistTerminalRow(turnId, {
      idempotencyKey: idempotencyKey ?? AGENT_WORKER_TERMINAL_MESSAGE_KEYS.providerAuthLifecycle,
      session_id: sessionId,
      role: "system",
      message_type: "lifecycle",
      content: {
        type: "lifecycle",
        status: "error",
        [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.authSource]: selection?.auth_source ?? "studio",
        [PROVIDER_AUTH_PROVENANCE_FIELD_NAMES.provider]: selection?.provider ?? provider,
        error_code: error.code,
        ...(error.accountId ? { account_id: error.accountId } : {}),
        // Stamped by `settleTurnFailureStreak`, which writes this row and moves
        // the durable counter together. Without it the breaker's evidence scan
        // finds no attempt boundary on a personal-auth outage — the failure
        // class most likely to trip the cap — and refuses to attribute the row.
        ...(failureStreak ? { failure_streak: failureStreak } : {}),
      },
      parent_id: selection?.message_id ?? null,
      subagent_id: null,
      created_at: new Date(),
    });
    if (!failed) return;
    try {
      deps.bus.publish(failed);
    } catch (publishError) {
      deps.log.warn("provider auth terminal lifecycle publish failed after persistence", {
        session_id: sessionId,
        seq: failed.seq,
        error: String(publishError),
      });
    }
  }

  /**
   * Bind `settleTurnFailureStreak` to this worker's store and logger. Every
   * settlement that moves the consecutive-failure streak goes through here, so
   * the durable counter and the transcript marker cannot drift apart.
   *
   * A failed marker write is logged at error level because it is the write that
   * carries the incident's cause; the settlement then leaves the attempt
   * uncounted, which is the safe residue.
   */
  function settleFailureStreak(
    sessionId: string,
    settlement: { interrupted: boolean; personalProviderLimit: boolean; failed: boolean; needsWork: boolean },
    evidence: TurnFailureStreakEvidence,
  ): Promise<boolean> {
    return settleTurnFailureStreak({
      sessionId,
      settlement,
      evidence,
      recordTurnOutcome: (id, outcome) => deps.store.recordTurnOutcome(id, outcome),
      onError: (stage, error) =>
        deps.log.error("turn failure streak settlement failed", {
          session_id: sessionId,
          stage,
          error: String(error),
        }),
    });
  }

  return {
    appendSyntheticWorkerError,
    appendTaskVmRecoveryLifecycle,
    appendRuntimePreparationLifecycle,
    appendTerminalLifecycle,
    settleFailureStreak,
    appendProviderAuthTerminalFailure,
  };
}

export function buildSyntheticWorkerErrorInput(input: {
  sessionId: string;
  message: string;
  causeCode?: AgentTurnFailureCause;
  recoverable?: boolean;
  idempotencyKey?: string;
  createdAt?: Date;
}): TerminalMessageInput {
  return {
    idempotencyKey: input.idempotencyKey ?? AGENT_WORKER_TERMINAL_MESSAGE_KEYS.error,
    session_id: input.sessionId,
    role: "system",
    message_type: "error",
    content: {
      type: "error",
      message: input.message,
      recoverable: input.recoverable ?? true,
      ...(input.causeCode ? { cause_code: input.causeCode } : {}),
    },
    parent_id: null,
    subagent_id: null,
    created_at: input.createdAt ?? new Date(),
  };
}

export function buildTerminalLifecycleInput(input: {
  sessionId: string;
  status: AgentSessionStatus;
  timing?: TurnTimingMetadata;
  usage?: NonNullable<Extract<AgentEventPayload, { type: "lifecycle" }>["usage"]>;
  providerAuthError?: ProviderSubscriptionTurnError | null;
  providerAuthSelection?: ProviderAuthSelectionRow | null;
  failureStreak?: TurnFailureStreakOutcome;
  /** Kept only beside a `failure_streak` marker; see `LifecyclePayload.cause_code`. */
  causeCode?: AgentTurnFailureCause;
  interruptReason?: AgentInterruptReason;
  /** When today's trial allowance refills, on a turn the trial stopped. */
  trialStopRefillsAt?: Date;
  /** Trial expiration, used when the final day has no next refill. */
  trialStopEndsAt?: Date;
  idempotencyKey?: string;
  createdAt?: Date;
}): TerminalMessageInput {
  const lifecycle = bindProviderAuthTerminalFailure(
    {
      id: randomUUID(),
      session_id: input.sessionId,
      seq: 0,
      role: "system",
      message_type: "lifecycle",
      content: {
        type: "lifecycle",
        status: input.status,
        ...(input.timing ? { timing: input.timing } : {}),
        ...(input.usage ? { usage: input.usage } : {}),
        ...(input.providerAuthError ? { error_code: input.providerAuthError.code } : {}),
        ...(input.providerAuthError?.accountId ? { account_id: input.providerAuthError.accountId } : {}),
        ...(input.failureStreak ? { failure_streak: input.failureStreak } : {}),
        ...(input.failureStreak && input.causeCode ? { cause_code: input.causeCode } : {}),
        ...(input.status === "interrupted" && input.interruptReason ? { interrupt_reason: input.interruptReason } : {}),
        ...(input.trialStopRefillsAt || input.trialStopEndsAt
          ? {
              trial_stop: {
                reason: "trial_daily_used" as const,
                ...(input.trialStopRefillsAt ? { refills_at: input.trialStopRefillsAt.toISOString() } : {}),
                ...(input.trialStopEndsAt ? { ends_at: input.trialStopEndsAt.toISOString() } : {}),
              },
            }
          : {}),
      },
      parent_id: null,
      subagent_id: null,
      created_at: input.createdAt ?? new Date(),
    },
    input.providerAuthSelection ?? null,
  );
  return {
    ...lifecycle,
    idempotencyKey: input.idempotencyKey ?? terminalLifecycleMessageKey(input.status),
  };
}

/** Project only bounded, user-safe receipt counts into a lifecycle event. */
export function buildTaskVmRecoveryPayload(
  state: TaskVmRecoveryPayload["state"],
  receipt: WorkspaceSettlementReceipt | null,
): TaskVmRecoveryPayload {
  const publishedCount =
    receipt?.publications.artifacts.filter((artifact) => artifact.status === "published" && artifact.url).length ?? 0;
  const skippedCount =
    receipt === null
      ? 0
      : [...receipt.pull.skipped, ...receipt.projectFiles.skipped]
          .filter((skip) => skip.unit !== "operations")
          .reduce((sum, skip) => sum + skip.count, 0);
  return {
    state,
    published_count: publishedCount,
    synced_count: receipt?.projectFiles.syncedPaths.length ?? 0,
    skipped_count: skippedCount,
    loss: receipt === null || receipt.loss.certainty === "unknown" ? "unknown" : "known",
    known_loss_count: receipt?.loss.knownPaths.length ?? 0,
  };
}
