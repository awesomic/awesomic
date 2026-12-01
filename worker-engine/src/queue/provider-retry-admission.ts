import { ProviderSubscriptionTurnError } from "@/agent/provider-auth/errors.ts";
import type { ActiveProviderAuthTurn } from "@/agent/provider-auth/runtime.ts";
import type { ProviderSubscriptionErrorCode as ProviderSubscriptionErrorCodeValue } from "@/integrations/provider-subscription-contract.ts";
import type { ProviderProcessGenerationReceipt } from "@/sandbox/backend.ts";
import type { Logger } from "@/shared/logger.ts";
import type { ProviderAuthContainmentRelease } from "./provider-auth-containment.ts";
import {
  type DurableTurnRetryDecision,
  type ProviderRerunFailureClass,
  RetryableTurnFailureError,
} from "./turn-failure.ts";

interface RetryAdmissionInput {
  sessionId: string;
  messageId: string;
  failedAttemptIndex: number;
  failureClass: ProviderRerunFailureClass;
}

interface RetryCoordinator {
  persistAndAdmit(input: RetryAdmissionInput): Promise<DurableTurnRetryDecision>;
}

interface ProviderAuthFinalizer {
  finalize(
    active: ActiveProviderAuthTurn,
    outcome: {
      successful: boolean;
      errorMessage?: string | null;
      errorCode?: ProviderSubscriptionErrorCodeValue | null;
      processCompletionReceipt?: ProviderProcessGenerationReceipt | null;
    },
  ): Promise<{
    statusWriteFailed?: true;
    credentialReleaseFailed?: true;
    releaseContainment?: ProviderAuthContainmentRelease;
  }>;
}

export interface ProviderAuthFinalizationStatePatch {
  finalized?: true;
  statusWriteFailed?: true;
  credentialReleaseFailed?: true;
  releaseContainment?: ProviderAuthContainmentRelease | null;
}

export interface FinalizeProviderAuthTurnInput {
  runtime: ProviderAuthFinalizer | undefined;
  activeTurn: ActiveProviderAuthTurn | null;
  successful: boolean;
  streamError: unknown;
  turnError: unknown;
  processCompletionReceipt: ProviderProcessGenerationReceipt | null;
  onStatePatch(patch: ProviderAuthFinalizationStatePatch): void;
}

export interface ProviderRetryAdmissionService<Commit> {
  readonly durableProviderReplyCommitted: boolean;
  commitProviderReplyAtBoundary(
    commit: Commit,
    mode: "successful" | "failed",
    boundary: "terminal_return" | "recovery_failure_exit",
  ): Promise<void>;
  flushDeferredProviderReplyCommits(): Promise<void>;
  admitProviderRetryBeforeSettlement(input: {
    error: unknown;
    failureClass: ProviderRerunFailureClass | null;
    sessionId: string;
    messageId: string;
    failedAttemptIndex: number;
    /**
     * Gives back the worker's record that it launched this provider, once the
     * durable evidence admits the retry. A rejection denies the retry and the
     * turn settles with its own failure.
     */
    retractProviderRun?: () => Promise<void>;
  }): Promise<void>;
  finalizeProviderAuthTurn(input: FinalizeProviderAuthTurnInput): Promise<void>;
  releaseTurnResources(): void;
}

/** Runs the record give-back; returns why it was refused, or null once it is given back. */
async function retract(retractProviderRun: (() => Promise<void>) | undefined): Promise<string | null> {
  try {
    await retractProviderRun?.();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * Owns one provider attempt's retry decision and deferred reply durability.
 *
 * A failed-mode reply remains memory-only until durable retry evidence denies
 * another provider call. Flush is claimed before its first write so an unknown
 * commit outcome is never replayed inside the same delivery.
 */
export function createProviderRetryAdmission<Commit>(input: {
  commitTurnProviderReply?: (commit: Commit) => Promise<void>;
  retryCoordinator: RetryCoordinator;
  log: Pick<Logger, "warn">;
}): ProviderRetryAdmissionService<Commit> {
  const deferredProviderReplyCommits: Commit[] = [];
  let durableProviderReplyCommitted = false;
  let deferredProviderReplyFlushStarted = false;
  let providerAuthFinalizeStarted = false;
  let resourcesReleased = false;

  const releaseTurnResources = (): void => {
    resourcesReleased = true;
    deferredProviderReplyCommits.length = 0;
  };

  const flushDeferredProviderReplyCommits = async (): Promise<void> => {
    if (resourcesReleased || deferredProviderReplyFlushStarted) return;
    deferredProviderReplyFlushStarted = true;
    if (!input.commitTurnProviderReply) {
      deferredProviderReplyCommits.length = 0;
      return;
    }
    try {
      for (const deferredCommit of deferredProviderReplyCommits) {
        await input.commitTurnProviderReply(deferredCommit);
        durableProviderReplyCommitted = true;
      }
    } finally {
      // A rejected commit has an unknown transaction outcome. Either way this
      // delivery must release the large reply envelopes and never retry them.
      deferredProviderReplyCommits.length = 0;
    }
  };

  return {
    get durableProviderReplyCommitted() {
      return durableProviderReplyCommitted;
    },

    async commitProviderReplyAtBoundary(commit, mode, boundary) {
      if (resourcesReleased) return;
      if (mode === "failed") {
        deferredProviderReplyCommits.push(commit);
        if (boundary === "recovery_failure_exit") await flushDeferredProviderReplyCommits();
        return;
      }
      if (!input.commitTurnProviderReply) return;
      await input.commitTurnProviderReply(commit);
      durableProviderReplyCommitted = true;
    },

    flushDeferredProviderReplyCommits,

    async admitProviderRetryBeforeSettlement(admission) {
      if (!admission.error || !admission.failureClass) {
        await flushDeferredProviderReplyCommits();
        return;
      }
      try {
        const decision = await input.retryCoordinator.persistAndAdmit({
          sessionId: admission.sessionId,
          messageId: admission.messageId,
          failedAttemptIndex: admission.failedAttemptIndex,
          failureClass: admission.failureClass,
        });
        const retractError = decision.allowed ? await retract(admission.retractProviderRun) : null;
        if (decision.allowed && !retractError) {
          throw new RetryableTurnFailureError(decision.failureClass, admission.error);
        }
        // Denied: the turn settles with its own failure, not a retry error.
        input.log.warn("provider delivery retry denied by durable evidence", {
          session_id: admission.sessionId,
          message_id: admission.messageId,
          failed_attempt_index: admission.failedAttemptIndex,
          failure_class: admission.failureClass,
          reason: decision.allowed ? "provider_record_not_given_back" : decision.reason,
          ...(retractError ? { error: retractError } : {}),
        });
      } catch (admissionError) {
        // Only a durable allow decision may redeliver without a failed receipt.
        // Store exceptions have no decision, so fail closed for provider replay.
        if (admissionError instanceof RetryableTurnFailureError) throw admissionError;
        try {
          await flushDeferredProviderReplyCommits();
        } catch (receiptError) {
          throw new AggregateError(
            [admissionError, receiptError],
            "Provider retry admission and failed receipt persistence both failed",
          );
        }
        throw admissionError;
      }
      await flushDeferredProviderReplyCommits();
    },

    async finalizeProviderAuthTurn(finalization) {
      await flushDeferredProviderReplyCommits();
      if (providerAuthFinalizeStarted || !finalization.runtime || !finalization.activeTurn) return;
      providerAuthFinalizeStarted = true;
      const authError =
        finalization.streamError instanceof Error
          ? finalization.streamError.message
          : finalization.turnError instanceof Error
            ? finalization.turnError.message
            : null;
      const authErrorCode =
        finalization.streamError instanceof ProviderSubscriptionTurnError
          ? finalization.streamError.code
          : finalization.turnError instanceof ProviderSubscriptionTurnError
            ? finalization.turnError.code
            : null;
      let result: Awaited<ReturnType<ProviderAuthFinalizer["finalize"]>>;
      try {
        result = await finalization.runtime.finalize(finalization.activeTurn, {
          successful: finalization.successful,
          errorMessage: authError,
          errorCode: authErrorCode,
          processCompletionReceipt: finalization.processCompletionReceipt,
        });
      } catch (error) {
        finalization.onStatePatch({
          finalized: true,
          statusWriteFailed: true,
          credentialReleaseFailed: true,
          releaseContainment:
            error instanceof ProviderSubscriptionTurnError ? (error.releaseContainment ?? null) : null,
        });
        throw error;
      }
      finalization.onStatePatch({
        finalized: true,
        ...(result.statusWriteFailed ? { statusWriteFailed: true as const } : {}),
        ...(result.credentialReleaseFailed ? { credentialReleaseFailed: true as const } : {}),
        ...(result.credentialReleaseFailed ? { releaseContainment: result.releaseContainment ?? null } : {}),
      });
    },

    releaseTurnResources,
  };
}
