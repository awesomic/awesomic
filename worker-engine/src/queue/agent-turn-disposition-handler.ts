/**
 * Carries out a turn's disposition against the queue.
 *
 * Four files in this directory have "disposition" in the name and they are not
 * variations on one thing — the word is just overloaded. In the order a turn
 * moves through them:
 *
 *   - `turn-disposition.ts` — the closed `TurnDisposition` union: the *vocabulary*
 *     of outcomes a delivery can have, plus `visitTurnDisposition` to force every
 *     consumer to handle each one.
 *   - `agent-turn-abort-disposition.ts` — provenance for an `AbortSignal`, so a
 *     provider failure racing a user's Stop is not relabelled as a cancellation.
 *   - `agent-turn-crash-disposition.ts` — `describeAgentTurnCrash`: decides what a
 *     crashed job *means*, away from the loop that caught it.
 *   - this file — takes the decision those produce and *acts* on it:
 *     `ack`, `nack`, `defer`, or the two-phase prepare/commit defer.
 *
 * So the split is vocabulary → provenance → decision → effect, and only this
 * last one touches the queue. `agent-worker.ts` is its single caller.
 *
 * The queue effects are the reason this is separate from the turn loop at all.
 * Acknowledging a job that still owes durable state loses the turn silently, and
 * deferring one whose lease another worker holds double-runs it — so each branch
 * is written against `visitTurnDisposition`, which fails to compile when a new
 * disposition arrives without an explicit effect here. Personal-Codex contention
 * gets three prepare attempts because the prepared defer must exist before the
 * commit, and a queue hiccup there would otherwise strand a turn that is only
 * waiting for a busy account.
 */
import type { AgentTurnJobPayload } from "./agent-turn-contract.ts";
import { describeAgentTurnCrash } from "./agent-turn-crash-disposition.ts";
import { PERSONAL_CODEX_CONTENTION_DEFER_REASON } from "./provider-account-contention.ts";
import { type TurnDisposition, visitTurnDisposition } from "./turn-disposition.ts";
import { durableDeliveryRetryDelayMs, RetryableTurnFailureError } from "./turn-failure.ts";
import type { ClaimedQueueJob } from "./types.ts";

interface DispositionQueue {
  ack(id: string): Promise<void>;
  nack(id: string, options?: { delayMs?: number }): Promise<void>;
  defer(id: string, claimToken: string, options?: { delayMs?: number }): Promise<void>;
  prepareDefer?: (
    id: string,
    claimToken: string,
    options: { reason: typeof PERSONAL_CODEX_CONTENTION_DEFER_REASON; notBefore: Date },
  ) => Promise<void>;
  commitDefer?: (id: string, claimToken: string) => Promise<void>;
  releaseDefer?: (id: string, claimToken: string) => Promise<void>;
  discardPreparedDefer?: (id: string, claimToken: string) => Promise<void>;
}

export interface AgentTurnDispositionHandlerDeps {
  queue: DispositionQueue;
  pollMs: number;
  maxDeliveryAttempts: number;
  isStopped: () => boolean;
  idleWaitSignal: () => AbortSignal;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  log: {
    info(message: string, fields?: Record<string, unknown>): void;
    warn(message: string, fields?: Record<string, unknown>): void;
    error(message: string, fields?: Record<string, unknown>): void;
  };
  transitionQueued: (payload: AgentTurnJobPayload) => Promise<{ flipped: boolean } | undefined>;
  appendQueuedLifecycle: (sessionId: string, turnId: string) => Promise<void>;
  syncQueuedTaskStatus: (taskId: string) => Promise<void>;
  settleContentionCancel: (payload: AgentTurnJobPayload) => Promise<void>;
  settleContentionQueueFailure: (
    payload: AgentTurnJobPayload,
    error: Extract<TurnDisposition, { kind: "deferred"; mode: "personal_codex" }>["error"],
  ) => Promise<void>;
  recordReplayRefusal: (job: ClaimedQueueJob, error: unknown) => Promise<void>;
  settleFinalDelivery: (job: ClaimedQueueJob, error: unknown) => Promise<boolean>;
  restoreQueued: (sessionId: string, taskId: string, jobId: string) => Promise<void>;
  onProcessed: () => void;
}

export interface AgentTurnDispositionContext {
  job: ClaimedQueueJob;
  payload: AgentTurnJobPayload;
  abortController: AbortController;
}

export function createAgentTurnDispositionHandler(deps: AgentTurnDispositionHandlerDeps) {
  async function handlePersonalCodexDeferral(
    disposition: Extract<TurnDisposition, { kind: "deferred"; mode: "personal_codex" }>,
    context: AgentTurnDispositionContext,
  ): Promise<void> {
    const { job, payload, abortController } = context;
    const { error } = disposition;
    let prepared = false;
    let prepareError: unknown = null;
    for (let attempt = 1; attempt <= 3 && !deps.isStopped() && !abortController.signal.aborted; attempt++) {
      try {
        if (!deps.queue.prepareDefer) throw new Error("Typed queue defer preparation is unavailable");
        await deps.queue.prepareDefer(job.id, job.claim_token, {
          reason: PERSONAL_CODEX_CONTENTION_DEFER_REASON,
          notBefore: error.retryAt,
        });
        prepared = true;
        break;
      } catch (cause) {
        prepareError = cause;
        deps.log.warn("personal Codex contention queue preparation failed", {
          job_id: job.id,
          attempt,
          error: String(cause),
        });
        if (attempt < 3) await deps.sleep(deps.pollMs, abortController.signal);
      }
    }
    if (deps.isStopped()) return;
    if (!prepared) {
      deps.log.error("personal Codex contention queue preparation exhausted", {
        job_id: job.id,
        error: String(prepareError),
      });
    }

    const discardClaim = async (): Promise<boolean> => {
      for (let attempt = 1; attempt <= 3 && !deps.isStopped(); attempt++) {
        try {
          if (!prepared) {
            await deps.queue.ack(job.id);
            return true;
          }
          if (!deps.queue.discardPreparedDefer) throw new Error("Typed queue defer discard is unavailable");
          await deps.queue.discardPreparedDefer(job.id, job.claim_token);
          return true;
        } catch (discardError) {
          deps.log.error("personal Codex contention queue discard failed", {
            job_id: job.id,
            attempt,
            error: String(discardError),
          });
          if (attempt < 3) await deps.sleep(deps.pollMs, deps.idleWaitSignal());
        }
      }
      return false;
    };
    const settleInterrupted = async (discard = true): Promise<void> => {
      await deps.settleContentionCancel(payload);
      if (discard) await discardClaim();
      deps.onProcessed();
    };
    const settleQueueFailure = async (): Promise<void> => {
      await deps.settleContentionQueueFailure(payload, error);
      const discarded = await discardClaim();
      if (!discarded) deps.log.error("personal Codex contention claim requires startup recovery", { job_id: job.id });
      deps.onProcessed();
    };

    if (!prepared) {
      if (abortController.signal.aborted) await settleInterrupted();
      else await settleQueueFailure();
      return;
    }
    if (abortController.signal.aborted) {
      await settleInterrupted();
      return;
    }
    const result = await deps.transitionQueued(payload);
    if (!result?.flipped) {
      await discardClaim();
      deps.onProcessed();
      return;
    }
    if (abortController.signal.aborted) {
      await settleInterrupted();
      return;
    }
    await deps.appendQueuedLifecycle(payload.sessionId, payload.messageId).catch((lifecycleError) =>
      deps.log.warn("personal Codex contention lifecycle persistence failed", {
        session_id: payload.sessionId,
        status: "queued",
        error: String(lifecycleError),
      }),
    );
    if (abortController.signal.aborted) {
      await settleInterrupted();
      return;
    }
    await deps.syncQueuedTaskStatus(payload.taskId).catch((syncError) =>
      deps.log.warn("personal Codex contention task status sync failed", {
        session_id: payload.sessionId,
        status: "queued",
        error: String(syncError),
      }),
    );
    if (abortController.signal.aborted) {
      await settleInterrupted();
      return;
    }

    let committed = false;
    for (let attempt = 1; attempt <= 3 && !deps.isStopped() && !abortController.signal.aborted; attempt++) {
      try {
        if (!deps.queue.commitDefer) throw new Error("Typed queue defer commit is unavailable");
        await deps.queue.commitDefer(job.id, job.claim_token);
        committed = true;
        break;
      } catch (commitError) {
        deps.log.error("personal Codex contention queue commit failed", {
          job_id: job.id,
          attempt,
          error: String(commitError),
        });
        if (attempt < 3) await deps.sleep(deps.pollMs, abortController.signal);
      }
    }
    if (deps.isStopped()) return;
    if (abortController.signal.aborted) {
      await settleInterrupted();
      return;
    }
    if (!committed) {
      await settleQueueFailure();
      return;
    }

    let released = false;
    for (let attempt = 1; attempt <= 3 && !deps.isStopped(); attempt++) {
      try {
        if (!deps.queue.releaseDefer) throw new Error("Typed queue defer release is unavailable");
        await deps.queue.releaseDefer(job.id, job.claim_token);
        released = true;
        break;
      } catch (releaseError) {
        deps.log.error("personal Codex contention queue release failed", {
          job_id: job.id,
          attempt,
          error: String(releaseError),
        });
        if (attempt < 3) await deps.sleep(deps.pollMs, deps.idleWaitSignal());
      }
    }
    if (deps.isStopped()) return;
    if (!released) {
      await settleQueueFailure();
      return;
    }
    if (abortController.signal.aborted) {
      await settleInterrupted(false);
      return;
    }
    deps.log.info("personal Codex turn queued behind active account lease", {
      session_id: payload.sessionId,
      task_id: payload.taskId,
      wait_age_ms: error.waitAgeMs,
      retry_at: error.retryAt.toISOString(),
    });
  }

  async function handleCrash(
    disposition: Extract<TurnDisposition, { kind: "crashed" }>,
    context: AgentTurnDispositionContext,
  ): Promise<void> {
    const { job } = context;
    const crash = describeAgentTurnCrash(disposition.error);
    deps.log.error("agent-worker job crashed", { job_id: job.id, ...crash.logDetail });
    const delivery = (job.attempts ?? 0) + 1;
    if (crash.terminalOnFirstDelivery) {
      await deps.recordReplayRefusal(job, disposition.error);
      const settled = await deps.settleFinalDelivery(job, disposition.error);
      await (settled ? deps.queue.ack(job.id) : deps.queue.nack(job.id, { delayMs: 0 }));
      return;
    }
    if (deps.maxDeliveryAttempts > 0 && delivery >= deps.maxDeliveryAttempts) {
      const settled = await deps.settleFinalDelivery(job, disposition.error);
      await (settled ? deps.queue.ack(job.id) : deps.queue.nack(job.id, { delayMs: 0 }));
      return;
    }
    await deps.restoreQueued(context.payload.sessionId, context.payload.taskId, job.id);
    await deps.queue.nack(job.id, {
      delayMs: disposition.error instanceof RetryableTurnFailureError ? durableDeliveryRetryDelayMs(delivery) : 0,
    });
  }

  async function handleWaitingDeferral(context: AgentTurnDispositionContext): Promise<void> {
    await deps.sleep(deps.pollMs, deps.idleWaitSignal());
    while (!deps.isStopped()) {
      try {
        await deps.queue.defer(context.job.id, context.job.claim_token);
        return;
      } catch (error) {
        deps.log.warn("waiting-turn queue defer failed; retrying claimed job", {
          job_id: context.job.id,
          error: String(error),
        });
        await deps.sleep(deps.pollMs, deps.idleWaitSignal());
      }
    }
  }

  async function deferClaimedJob(
    context: AgentTurnDispositionContext,
    delayMs: number,
    failure: string,
  ): Promise<void> {
    while (!deps.isStopped()) {
      try {
        await deps.queue.defer(context.job.id, context.job.claim_token, { delayMs });
        return;
      } catch (error) {
        deps.log.warn(failure, { job_id: context.job.id, error: String(error) });
        await deps.sleep(deps.pollMs, deps.idleWaitSignal());
      }
    }
  }

  async function handleProjectLockDeferral(
    disposition: Extract<TurnDisposition, { kind: "deferred"; mode: "project_lock" }>,
    context: AgentTurnDispositionContext,
  ): Promise<void> {
    await deps.restoreQueued(context.payload.sessionId, context.payload.taskId, context.job.id);
    await deferClaimedJob(context, disposition.delayMs, "project-lock queue defer failed; retrying claimed job");
  }

  /**
   * Queue-only: the waiting delivery never owned the chat, so it writes no session status. The
   * earlier turn it waits behind may already be `running` by the time this runs.
   */
  async function handleEarlierTurnDeferral(
    disposition: Extract<TurnDisposition, { kind: "deferred"; mode: "earlier_turn" }>,
    context: AgentTurnDispositionContext,
  ): Promise<void> {
    await deferClaimedJob(context, disposition.delayMs, "earlier-turn queue defer failed; retrying claimed job");
  }

  function unhandledDeferredDisposition(disposition: never): never {
    throw new Error(`Unhandled deferred turn disposition: ${String((disposition as { mode?: unknown }).mode)}`);
  }

  return async function handleTurnDisposition(
    disposition: TurnDisposition,
    context: AgentTurnDispositionContext,
  ): Promise<void> {
    await visitTurnDisposition<Promise<void>>(disposition, {
      settled: () => deps.queue.ack(context.job.id).then(() => undefined),
      // Acking without a durable write is legal only for the closed set of
      // reasons in `NoDurableStateReason`. Name it in the log so this branch is
      // greppable in production instead of being an ack with no story.
      no_durable_state: async (outcome) => {
        deps.log.info("agent turn owed no durable state", {
          job_id: context.job.id,
          session_id: context.payload.sessionId,
          task_id: context.payload.taskId,
          reason: outcome.reason,
        });
        await deps.queue.ack(context.job.id);
      },
      requeued: async (outcome) => {
        await deps.restoreQueued(
          context.payload.sessionId,
          outcome.authoritativeTaskId ?? context.payload.taskId,
          context.job.id,
        );
        await deps.queue.nack(context.job.id, { delayMs: outcome.delayMs ?? 0 });
      },
      deferred: (outcome) => {
        switch (outcome.mode) {
          case "personal_codex":
            return handlePersonalCodexDeferral(outcome, context);
          case "task_drain":
          case "stop_unwind":
            return handleWaitingDeferral(context);
          case "project_lock":
            return handleProjectLockDeferral(outcome, context);
          case "earlier_turn":
            return handleEarlierTurnDeferral(outcome, context);
        }
        return unhandledDeferredDisposition(outcome);
      },
      crashed: (outcome) => handleCrash(outcome, context),
    });
  };
}
