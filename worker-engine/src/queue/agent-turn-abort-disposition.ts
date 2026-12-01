import { ProjectVmSessionLimitError } from "@/sandbox/project-vm-errors.ts";
import {
  AGENT_INTERRUPT_REASON_PROJECT_VM_SESSION_LIMIT,
  AGENT_INTERRUPT_REASON_WORKER_RESTART,
  type AgentEventEnvelope,
  type AgentInterruptReason,
  isAgentInterruptReason,
} from "@/shared/types/events.ts";

/**
 * Turn aborts share one `AbortSignal`, but they do not share a terminal
 * meaning. Keep the provenance on the signal so a provider failure that races
 * an abort cannot be relabelled as a user cancellation merely because the
 * abort happened to arrive first.
 *
 * The reasons below are the cancellations: the turn stopped because the
 * product asked it to, and nothing failed. Every other abort of a turn
 * controller carries the Error that ended it — the Cursor issuer lease failure
 * (`queue/agent-worker.ts`), a provider-account disconnect and the provider
 * kill switch (`agent/interrupts.ts`, `agent/provider-auth/runtime.ts`), and the
 * personal-auth wall-clock cap. Those turns did not finish their work, so they
 * settle `error` and the task settles `failed` rather than mirroring a
 * `completed` the user never got.
 *
 * One Error is a cancellation too: `ProjectVmSessionLimitError`, which the
 * project VM lease puts on every turn attached to a shared computer it is
 * restarting (`sandbox/project-vm-lease.ts`). Nothing failed and nobody chose
 * it, so the turn settles `interrupted` with its own reason and Studio
 * continues it (`queue/studio-cut-continuation.ts`).
 */
export const AGENT_TURN_ABORT_REASONS = {
  UserStop: "agent_user_stop",
  TaskDrain: "agent_task_drain",
  WorkerShutdown: "agent_worker_shutdown",
  BudgetPause: "agent_budget_pause",
  /** A free trial's turn reached what is left of today's allowance (AWE-225). */
  TrialDailyUsed: "trial_daily_used",
} as const;

export type AgentTurnAbortReason = (typeof AGENT_TURN_ABORT_REASONS)[keyof typeof AGENT_TURN_ABORT_REASONS];

/**
 * The reason an `interrupted` lifecycle records for this abort. Only Studio's
 * own cuts name one — a worker shutdown and a project computer restart: the
 * user did not stop that turn, so the next worker must not read it as a Stop
 * and discard the messages queued behind it. Every other source — the user's
 * Stop, task drain, budget pause — records none.
 */
export function interruptReasonForAbort(signal: AbortSignal): AgentInterruptReason | undefined {
  if (!signal.aborted) return undefined;
  if (signal.reason === AGENT_TURN_ABORT_REASONS.WorkerShutdown) return AGENT_INTERRUPT_REASON_WORKER_RESTART;
  if (signal.reason instanceof ProjectVmSessionLimitError) return AGENT_INTERRUPT_REASON_PROJECT_VM_SESSION_LIMIT;
  return undefined;
}

/**
 * Whether the session's most recent `interrupted` lifecycle was a Studio cut
 * (`AGENT_INTERRUPT_REASONS`). Absent reason reads as the user's Stop, so an
 * older row, or a Stop pressed after the cut (which appends its own
 * reason-less row), keeps the Stop behaviour.
 */
export function latestInterruptionWasStudioCut(messages: readonly AgentEventEnvelope[]): boolean {
  for (let index = messages.length - 1; index >= 0; index--) {
    const content = messages[index]?.content;
    if (content?.type !== "lifecycle" || content.status !== "interrupted") continue;
    return isAgentInterruptReason(content.interrupt_reason);
  }
  return false;
}

/**
 * A signal that aborts only when `turnSignal` aborts for a worker shutdown. A
 * Stop, task drain or budget pause still lets the turn save its work; only a
 * shutdown is out of time to wait for the project's save lock.
 */
export function workerShutdownSignal(turnSignal: AbortSignal): AbortSignal {
  const shutdown = new AbortController();
  const follow = (): void => {
    if (turnSignal.reason === AGENT_TURN_ABORT_REASONS.WorkerShutdown) shutdown.abort(turnSignal.reason);
  };
  if (turnSignal.aborted) follow();
  else turnSignal.addEventListener("abort", follow, { once: true });
  return shutdown.signal;
}

const KNOWN_INTERRUPTION_REASONS = new Set<AgentTurnAbortReason>(Object.values(AGENT_TURN_ABORT_REASONS));

/** Preserve the terminally meaningful source when cancelling a turn. */
export function abortAgentTurn(controller: AbortController, reason: AgentTurnAbortReason): void {
  if (!controller.signal.aborted) controller.abort(reason);
}

/** What the platform itself puts on the signal for a bare `abort()`. It carries
 *  no failure of its own, so it must not read as one. */
const DEFAULT_ABORT_REASON_NAME = "AbortError";

/** An abort reason that names a real failure, rather than restating the abort. */
function isOperationalAbortReason(reason: unknown): boolean {
  return reason instanceof Error && reason.name !== DEFAULT_ABORT_REASON_NAME;
}

/**
 * An abort that carries the Error which caused it is an operational failure and
 * must keep that failure's error terminal and cause code — otherwise a provider
 * failure racing the shared controller gets relabelled as a user cancellation.
 *
 * Everything else is a cancellation. `runAgentTurn`'s exported contract is that
 * its `abortSignal` cancels the turn, so a bare `abort()` keeps meaning exactly
 * that; the tagged reasons above name the product sources on top of it.
 */
export function isIntentionalAgentTurnInterruption(signal: AbortSignal, budgetPaused: boolean): boolean {
  if (budgetPaused) return true;
  if (!signal.aborted) return false;
  return isCancellationAbortReason(signal.reason);
}

/**
 * An abort reason that cancels a turn rather than reporting a failure: one of
 * Studio's named reasons, a project computer restart, or a bare abort.
 */
export function isCancellationAbortReason(reason: unknown): boolean {
  if (KNOWN_INTERRUPTION_REASONS.has(reason as AgentTurnAbortReason)) return true;
  if (reason instanceof ProjectVmSessionLimitError) return true;
  return !isOperationalAbortReason(reason);
}

/** Stands in for an operational abort that carried no error of its own. The
 *  loop and the worker both settle that turn, so they report it identically. */
const UNEXPECTED_PRE_PROVIDER_ABORT_MESSAGE = "Agent turn was aborted unexpectedly before provider execution.";

/** The error an operational pre-provider abort settles with. */
export function agentTurnAbortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error(UNEXPECTED_PRE_PROVIDER_ABORT_MESSAGE);
}
