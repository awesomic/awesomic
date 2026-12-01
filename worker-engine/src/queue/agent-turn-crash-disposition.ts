import { findHostTreeReseedIncomplete } from "@/sandbox/host-tree-reseed.ts";
import { isProjectVmRestartRefusal } from "@/sandbox/project-drive-access.ts";
import { formatErrorChain } from "@/shared/logger.ts";
import { AGENT_TURN_ABORT_REASONS } from "./agent-turn-abort-disposition.ts";
import { findRouteRefusalReason, isUnretirableSandboxReplacementFailure } from "./agent-turn-failure-cause.ts";
import { SandboxProviderReplayRefusedError } from "./sandbox-turn-checkout.ts";
import {
  findPersistentWorkspaceRestoreIncomplete,
  isDeterministicWorkspaceRestoreFailure,
} from "./workspace-restore-diagnosis.ts";

/**
 * What the worker should DO with a crashed agent-turn job, decided apart from
 * the turn loop that catches it.
 *
 * Two questions are answered here, both pure and both easy to get wrong inline:
 *
 * 1. What is safe to log? A deterministic restore failure's user-facing message
 *    names the offending project file so the designer knows what to fix. That
 *    filename is untrusted user data and must never reach the worker log, so the
 *    formatted cause chain — which carries the message verbatim — is replaced by
 *    the typed error's redacted structured detail.
 * 2. Can another delivery behave differently? A replay refusal, a deterministic
 *    workspace-restore cap and a pre-provider route refusal are all terminal by
 *    construction: the next delivery hits the same refusal, re-reads the same
 *    host tree and crosses the same bridge cap, or re-checks the same stored
 *    decision against the same closed capability contract. Settling on delivery
 *    1 is the honest outcome and skips two more full sandbox
 *    create/restore/destroy cycles.
 * 3. Should the failure count against the session? Answered by
 *    `isTurnFailureStreakExempt`, because "settle now" and "this was a failed
 *    turn" are different questions and the two refusals answer them differently.
 *
 * Lives outside agent-worker.ts so the disposition can be tested directly and
 * reused by other admission paths, rather than only through the turn loop.
 */

/** Structured fields for the crash log line. Never contains user file names. */
interface AgentTurnCrashLogDetail {
  error: string;
  workspace_restore?: Record<string, unknown>;
  host_reseed?: { unresolved: number; file_ids: string[] };
}

interface AgentTurnCrashDisposition {
  logDetail: AgentTurnCrashLogDetail;
  /**
   * True when another delivery could only repeat this exact failure, so the turn
   * must settle on the FIRST delivery instead of nack-looping the retry budget.
   */
  terminalOnFirstDelivery: boolean;
}

/**
 * Redacted log fields for a crashed turn.
 *
 * The generic branch keeps `formatErrorChain`, which is what every other worker
 * crash logs. The restore branch swaps in a fixed internal string plus the typed
 * error's `toLogDetail()` — the cap, the root, and the counts, but never a path.
 */
function describeAgentTurnCrashLog(error: unknown): AgentTurnCrashLogDetail {
  // Its message names the user's files for the chat; the log keeps ids and a count.
  const reseedFailure = findHostTreeReseedIncomplete(error);
  if (reseedFailure) {
    return {
      error: "Host project folder could not be re-seeded from Files",
      host_reseed: { unresolved: reseedFailure.unresolvedCount, file_ids: reseedFailure.fileIds },
    };
  }
  const restoreFailure = findPersistentWorkspaceRestoreIncomplete(error);
  if (!restoreFailure) return { error: formatErrorChain(error) };
  return {
    error: "Persistent sandbox workspace restore did not complete",
    workspace_restore: restoreFailure.toLogDetail(),
  };
}

/**
 * True only when the user pressed Stop.
 *
 * Deliberately NOT `isIntentionalAgentTurnInterruption`: that predicate is true
 * for all four cancellation reasons and for a bare `abort()`, and three of those
 * must keep redelivering. A graceful worker shutdown aborts only the turns still
 * running after the shutdown grace (`main.ts`); such a turn settles as
 * interrupted by the restart and no other worker resumes it, but a crash on that
 * path keeps its ordinary redelivery. Task drain and budget pause own their own
 * dispositions too. Only the
 * user's own Stop means "this turn is over"; redelivering it loses the Stop,
 * because the in-memory tombstone that would re-abort the replay
 * (`agent/interrupts.ts`) is dropped with the turn's last controller.
 */
export function isUserStopAbort(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === AGENT_TURN_ABORT_REASONS.UserStop;
}

/**
 * True when THIS crash is the user's Stop propagating out of the boot window,
 * rather than some other failure that merely happened on a stopped turn.
 *
 * Sandbox acquisition surfaces the abort in two shapes: raw (`reject(signal.reason)`)
 * and wrapped (`new SandboxAcquireIndeterminateError(signal.reason, ...)`, which
 * keeps it as `cause`). Both must count, or the wrapped path keeps redelivering.
 *
 * Matching the abort itself — not merely "the signal is aborted" — is what keeps
 * a genuine failure on a stopped turn (say a workspace-bridge error after the
 * reply was already durable) on its existing redelivery path, where the pending
 * settlement can still be resumed.
 */
export function isUserStopAbortCrash(signal: AbortSignal, error: unknown): boolean {
  if (!isUserStopAbort(signal)) return false;
  const reason = signal.reason;
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth++) {
    if (current === reason) return true;
    if (!(current instanceof Error)) return false;
    current = current.cause;
  }
  return false;
}

/** True when another delivery can only reproduce the same failure. */
export function isTerminalOnFirstDelivery(error: unknown): boolean {
  return (
    error instanceof SandboxProviderReplayRefusedError ||
    isDeterministicWorkspaceRestoreFailure(error) ||
    // A host folder that could not be re-seeded from Files: its unreadable objects
    // and wrong-kind host entries are the same on every delivery.
    findHostTreeReseedIncomplete(error) !== null ||
    // A route refusal is the capability contract's verdict on a stored decision,
    // reached before anything ran. Another delivery re-checks the same closed
    // contract against the same stored requirements and reaches the same
    // verdict — at the cost of a full sandbox create/restore/destroy cycle each
    // time, after which the designer was told the turn "failed" and to retry.
    // The same fact already makes the in-stream refusal non-recoverable
    // (`agent/loop.ts`); the delivery budget is that fact spelled out for the
    // queue.
    findRouteRefusalReason(error) !== null ||
    // A refused-as-unsafe sandbox replacement is the same shape: the stale
    // named session is still there, still unresumable, and its base snapshot is
    // still gone, so the next delivery re-reads the same name and refuses
    // again. The user-facing half already says so — `describeFinalDelivery-
    // Settlement` marks it non-recoverable — while the queue still spent three
    // deliveries, and three sandbox create/restore/destroy cycles, reaching the
    // same wall before telling them.
    isUnretirableSandboxReplacementFailure(error)
  );
}

/**
 * True when a crashed turn must NOT move the session's consecutive-failure
 * streak.
 *
 * The streak feeds the runaway guard, which archives a session once enough
 * consecutive turns fail. Both exemptions are the same product fact: no provider
 * work failed here. A replay refusal is the guard working — the provider already
 * ran this turn, so counting it would let one worker restart spend the whole
 * streak. A route refusal never reached a provider at all: nothing ran and
 * nothing was charged, so a designer who picks an unavailable model three times
 * would otherwise have a perfectly healthy chat archived for a question Studio
 * never sent. Neither is evidence of provider ill-health, which is the only
 * thing the streak is built to detect.
 */
export function isTurnFailureStreakExempt(error: unknown): boolean {
  return (
    error instanceof SandboxProviderReplayRefusedError ||
    findRouteRefusalReason(error) !== null ||
    // The host folder could not be re-seeded before any provider ran: a Files
    // fact, not provider ill-health, so it must not archive the chat.
    findHostTreeReseedIncomplete(error) !== null ||
    // The project computer refused the turn while restarting: nothing ran, and
    // the restart ends on its own, so it must not archive a healthy chat either.
    isProjectVmRestartRefusal(error)
  );
}

export function describeAgentTurnCrash(error: unknown): AgentTurnCrashDisposition {
  return {
    logDetail: describeAgentTurnCrashLog(error),
    terminalOnFirstDelivery: isTerminalOnFirstDelivery(error),
  };
}
