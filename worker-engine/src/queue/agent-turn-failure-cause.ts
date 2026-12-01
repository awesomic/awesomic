/**
 * Names why a turn failed, in one closed vocabulary.
 *
 * The turn's outcome arrives as an unstructured error or a settlement record,
 * and the cause has to be one of the known `AgentTurnFailureCause` values for
 * the error-rate metric to mean anything: an unclassified failure is invisible
 * to the denominator it belongs in. `classifyFinalDeliverySettlement`,
 * `classifyLiveTurnSettlement` and `classifyAgentTurnFailureError` are the
 * three doors into that vocabulary, one per shape the outcome can arrive in.
 *
 * Distinct from its neighbours: `turn-failure.ts` decides whether to re-run,
 * and `consecutive-failure-evidence.ts` tracks streaks. Neither names a cause;
 * both consume one from here.
 */
import { routeRefusalMessage } from "@/agent/model-capabilities/refusal-copy.ts";
import { RouteUnavailableError } from "@/agent/model-capabilities/revalidate.ts";
import type { RouteRefusalReason } from "@/agent/model-capabilities/types.ts";
import { ProviderRunRecordError } from "@/agent/provider-run-record-error.ts";
import { ProviderCliExitError } from "@/agent/providers/provider-cli-run-diagnostics.ts";
import { StoredFileStreamError } from "@/project-files/drive-stored-file-fetch.ts";
import { AgentFilesystemConfinementUnavailableError } from "@/runtime/agent-filesystem-policy.ts";
import {
  findSandboxPersistentReplacementError,
  SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX,
} from "@/sandbox/backend.ts";
import { WorkspaceBridgeContextIncompleteError } from "@/sandbox/bridge-diagnosis.ts";
import { findHostTreeReseedIncomplete } from "@/sandbox/host-tree-reseed.ts";
import { SandboxAcquireIndeterminateError, SandboxUnavailableError } from "@/sandbox/lifecycle.ts";
import { isProjectVmRestartRefusal } from "@/sandbox/project-drive-access.ts";
import { type AgentTurnFailureCause, WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX } from "@/shared/types/events.ts";
import { isCancellationAbortReason } from "./agent-turn-abort-disposition.ts";
import { SandboxProviderReplayRefusedError } from "./sandbox-turn-checkout.ts";
import type { DurableTurnRetryDenyReason } from "./turn-failure.ts";
import {
  AgentPromptResolutionError,
  classifyTurnFailureError,
  RetryableTurnFailureError,
  selectTurnFailureError,
} from "./turn-failure.ts";
import { findPersistentWorkspaceRestoreIncomplete } from "./workspace-restore-diagnosis.ts";

/**
 * `settleFinalDeliveryAttempt` (agent-worker.ts) has two callers with
 * asymmetric error availability:
 *   - the outer crash `catch (err)`, after the job has actually thrown —
 *     `error` is a real thrown value.
 *   - the durable-evidence redelivery guard, which fires *before* `runOne`
 *     ever runs (no error was thrown this delivery) — only the coordinator's
 *     deny `reason` exists.
 * A discriminated union (not an optional `error` field) keeps the second
 * caller from compiling while silently supplying no error.
 */
export type FinalDeliverySettlement =
  | { kind: "delivery_crash"; error: unknown }
  | { kind: "durable_retry_rejected"; reason: DurableTurnRetryDenyReason };

/**
 * What a refused provider replay tells the person. The refusal knows only that
 * this turn's provider work was already admitted and its delivery came back, so
 * running it again could repeat or double-charge that work. It does not know why
 * the delivery came back, so the copy never names a cause such as a restart.
 */
export const PROVIDER_REPLAY_REFUSED_TURN_MESSAGE =
  "This turn was interrupted after the agent had started, so Studio did not run it a second time. Send your message again — the conversation context is preserved.";

// Exact production error text (2026-08-06 measurement) for the two dominant
// pre-provider failures. Both are plain `new Error(message)` with no
// distinguishing class/code, so they're matched on message text.
//
// The incomplete-restore case now throws a typed
// `PersistentWorkspaceRestoreIncompleteError` whose message is user-facing
// prose, so it is classified on the type (below). This regex stays as the
// classifier for the marker-availability throws that are still plain Errors,
// and for jobs enqueued before the typed error shipped.
const WORKSPACE_RESTORE_INCOMPLETE_RE = /workspace restore (?:did not complete|completion marker)/i;
const PROVIDER_WORK_ALREADY_ADMITTED_RE = /already admitted for this turn/i;
/**
 * Cursor's per-turn private HOME/config bootstrap, thrown as a runtime
 * `ProviderOperationalError` from providers/cursor/adapter.ts. Production
 * showed `Cursor private config write failed` 7 times in 7 days landing in the
 * catch-all bucket; its siblings `Cursor private home setup failed` and
 * `Cursor private config write is unavailable` are matched too so a regression
 * cannot silently go unattributed again.
 *
 * The trailing outcome word is enumerated rather than left open because the
 * adapter throws BOTH `... failed` and `... is unavailable` from the same
 * bootstrap. `agent-turn-failure-cause-cursor-parity.test.ts` reads the
 * adapter's real throw strings and fails when a new variant is added here
 * without being classified.
 */
const CURSOR_PRIVATE_SETUP_FAILED_RE = /cursor private (?:config write|home setup) (?:failed|is unavailable)/i;
/**
 * The last attempt was refused because the project computer was restarting.
 * Opens with the restore prefix, so the chat shows it under the cause code
 * below on both the worker and UI boundaries; recoverable, the restart ends.
 */
export const PROJECT_COMPUTER_RESTARTING_TURN_MESSAGE = `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX} because this project's computer was restarting. Your files are safe. Send your message again in a minute.`;

/**
 * The last attempt could not copy a file onto the project computer. A chat
 * attachment that fails to stream is committed to Files owed to the Drive and
 * never ends the turn, so this reaches a turn only from the Drive bootstrap's
 * streamed `somic.runtime.json` copy (over the inline-write size). The file is
 * in Files either way, so the copy asks for a resend, never a re-attach that
 * would duplicate it.
 */
export const PROJECT_FILE_COPY_FAILED_TURN_MESSAGE = `${WORKSPACE_RESTORE_FAILURE_MESSAGE_PREFIX} because a file could not be copied onto this project's computer. Your files are safe in Files. Send your message again to retry.`;

/** True when the delivery error graph contains the typed fail-closed sandbox replacement boundary. */
export function isSandboxPersistentReplacementFailure(error: unknown): boolean {
  return findSandboxPersistentReplacementError(error) !== null;
}

/**
 * True when the replacement was refused as unsafe rather than merely failing.
 *
 * `describeFinalDeliverySettlement` already calls this case non-recoverable —
 * "the next turn would hit the same wall and offering retry would be a lie" —
 * because the stale session is still unretirable and its base snapshot is still
 * gone. The delivery budget is that same verdict, spelled out for the queue.
 */
export function isUnretirableSandboxReplacementFailure(error: unknown): boolean {
  return findSandboxPersistentReplacementError(error)?.disposition === "unsafe";
}

/**
 * Map a final-delivery-attempt settlement onto one closed cause code for the
 * synthetic worker error row.
 *
 * Deliberately NOT built on `classifyProviderFailure`: measured 2026-08-06,
 * it classifies only provider-turn failures and returns null for all three
 * dominant production signatures below (sandbox restore never reaching the
 * provider, an incomplete workspace-bridge context pull, and a durable-
 * evidence retry refusal) — building on it would route the entire target
 * population into `unclassified`. Each dominant signature is matched here by
 * the thrown error's own type or exact message. `classifyProviderFailure`'s
 * output is consulted only as a secondary source, via the failure class a
 * `RetryableTurnFailureError` already carries forward from that earlier
 * classification (agent-worker.ts persists it before rethrowing).
 */
export function classifyFinalDeliverySettlement(settlement: FinalDeliverySettlement): AgentTurnFailureCause {
  if (settlement.kind === "durable_retry_rejected") return "retry_refused_unsafe";
  return classifyDeliveryCrash(settlement.error);
}

/**
 * What a final-delivery settlement tells the designer, and whether the UI offers
 * them a retry.
 *
 * The two are ONE decision and are decided here together. They used to be split:
 * the prose came from this module, and `recoverable` was computed at the call
 * site in `terminal-session-settlement.ts` from a different module's predicate.
 * Nothing made them agree, so a settlement could ship bounded copy that names an
 * unrepeatable cause next to a retry affordance that contradicts it. Prose that
 * explains a deterministic outcome is exactly the prose that must not be
 * retryable, so one function answers both.
 *
 * Almost every settlement gets the caller's fixed exhausted-retries prose, which
 * is honest: the worker cannot say why an arbitrary crash happened. Two
 * settlements are the exception, and both are bounded producers of reviewed
 * user-facing copy. A deterministic workspace-restore failure names the cap the
 * project crossed. A route refusal names the requirement the selection could not
 * meet — the pre-provider gate stopped the turn, so "this generation failed and
 * its retries were exhausted" describes a run that never happened. `fallback` is
 * injected so this stays independent of agent-worker.ts, which owns
 * `FINAL_ATTEMPT_ERROR_MESSAGE`.
 */
export interface FinalDeliverySettlementReport {
  /** The transcript message for the synthetic worker error row. */
  message: string;
  /** `false` when another delivery could only reproduce this same outcome. */
  recoverable: boolean;
}

export function describeFinalDeliverySettlement(
  settlement: FinalDeliverySettlement,
  fallback: string,
): FinalDeliverySettlementReport {
  if (settlement.kind !== "delivery_crash") return { message: fallback, recoverable: true };
  if (findSandboxProviderReplayRefusal(settlement.error)) {
    return { message: PROVIDER_REPLAY_REFUSED_TURN_MESSAGE, recoverable: true };
  }
  // A refusal outranks the restore diagnosis for the same reason it outranks
  // every running-failure signature in `classifyDeliveryCrash`: nothing ran, so
  // the setup prose wrapping it is describing the refusal, not a second fault.
  // The copy is the same `routeRefusalMessage` the in-stream path already
  // produces (`agent/loop.ts`), which is what makes the two halves of the #1797
  // contract report a refused route identically wherever it is raised.
  const refusalReason = findRouteRefusalReason(settlement.error);
  if (refusalReason !== null) return { message: routeRefusalMessage(refusalReason), recoverable: false };
  // A restart normally waits uncharged (agent-worker.ts); one that still ends the
  // turn names the restart instead of an unexplained failure. A refusal, so it
  // outranks the restore diagnosis exactly as a route refusal does.
  if (isProjectVmRestartRefusal(settlement.error)) {
    return { message: PROJECT_COMPUTER_RESTARTING_TURN_MESSAGE, recoverable: true };
  }
  const restoreFailure = findPersistentWorkspaceRestoreIncomplete(settlement.error);
  if (restoreFailure?.deterministic) return { message: restoreFailure.message, recoverable: false };
  // Deterministic like a restore cap: retrying the same message repeats it, so no
  // retry is offered; the message names the files to delete in Files instead.
  const reseedFailure = findHostTreeReseedIncomplete(settlement.error);
  if (reseedFailure) return { message: reseedFailure.message, recoverable: false };
  // A base-snapshot replacement is the recoverable case this branch exists for:
  // the chat comes back on the next turn, so it keeps the fallback's
  // recoverability and only carries a message naming what happened.
  // Only a non-retryable replacement earns its own copy, and it is NOT recoverable:
  // the concrete session could not be retired safely, so the next turn would hit the
  // same wall and offering retry would be a lie. A transient control-plane failure
  // clears on the next attempt, so it keeps the generic retryable fallback rather
  // than naming an internal step already being retried.
  const replacementFailure = findSandboxPersistentReplacementError(settlement.error);
  if (replacementFailure?.disposition === "unsafe") {
    return {
      message: `${SANDBOX_PERSISTENT_REPLACEMENT_SETTLEMENT_PREFIX} ${replacementFailure.message}`,
      recoverable: false,
    };
  }
  // A file the computer could not fetch on the last try: transient, so the retry stays.
  if (findStoredFileStreamFailure(settlement.error)) {
    return { message: PROJECT_FILE_COPY_FAILED_TURN_MESSAGE, recoverable: true };
  }
  return { message: fallback, recoverable: true };
}

/**
 * Structured cause for the synthetic worker error row a LIVE turn settles with
 * (`agent-worker.ts`'s in-band failure branch) — the sibling of the crash path
 * above. Both settle the same failures; only the crash path was attributed, so
 * a failure caught in-band persisted its prose with no `cause_code` at all.
 *
 * Reads the same error `turnFailureMessage` builds the row's message from, via
 * the shared `selectTurnFailureError`, and runs the existing crash classifier
 * on it. No new taxonomy and no second set of signatures: a failure classifies
 * identically whether it escaped as a job crash or was settled in-band.
 *
 * Returns `undefined` rather than `unclassified` when the classifier does not
 * recognize the error. `admin-errors.ts` resolves a row's cause as
 * `COALESCE(structured_cause, <message regex>)` and maps `unclassified` onto
 * the admin bucket `other` — a real value, so persisting it would WIN over the
 * regex and overwrite rows the prose still attributes correctly (a provider
 * 429 whose message says "rate limit" would become `other`). Absent, the regex
 * fallback stays intact and an unrecognized error loses nothing it has today.
 */
export function classifyLiveTurnSettlement(
  streamErr: unknown,
  doneErr: unknown,
  postTurnErr: unknown,
): AgentTurnFailureCause | undefined {
  const error = selectTurnFailureError(streamErr, doneErr, postTurnErr);
  if (error === null) return undefined;
  const cause = classifyAgentTurnFailureError(error);
  if (cause) return cause;
  // Positional, not prose. `agent-worker.ts` runs `onSuccessfulTurn` only when
  // the stream and done errors are both absent, and `selectTurnFailureError`
  // returns the post-turn error only when neither of those describes the turn —
  // so reaching here with that exact error means the provider turn SUCCEEDED
  // and Studio's own finalization threw. That is a fact about where the error
  // came from, not a guess about what it says, which is why it can attribute
  // signatures no regex has ever seen (production 2026-08-13: Playwright's
  // `page: Target page, context or browser has been closed`).
  //
  // Kept below the signature classifier on purpose: a workspace-bridge failure
  // thrown during finalization is still a context failure. This is the floor
  // for that slot, never an override.
  return error === postTurnErr ? "post_turn_finalization_failed" : undefined;
}

/**
 * Structured cause for ONE already-selected thrown error.
 *
 * The two settlement entry points above pick which error describes a failed
 * turn and then classify it. `agent/loop.ts` has no such choice to make: it
 * persists its own error envelope from the single error that ended the provider
 * stream, and that row is the one the designer and the error KPI actually read.
 *
 * That row shipped with no `cause_code`, and `agent-turn-execution.ts` treats
 * any loop-persisted `message_type = 'error'` row as the turn's failure event —
 * so the worker deliberately skips its own attributed synthetic row. The
 * attribution added for the in-band settlement therefore never reaches a
 * failure the loop reported itself. Measured on production 2026-08-13:
 * `Sandbox stream was closed before the detached command could be recovered.`
 * is unattributed on every one of its rows even though this classifier already
 * recognizes it.
 *
 * Same classifier, same `undefined`-not-`unclassified` contract as
 * `classifyLiveTurnSettlement`, so one failure classifies identically wherever
 * it is settled.
 */
export function classifyAgentTurnFailureError(error: unknown): AgentTurnFailureCause | undefined {
  const cause = classifyDeliveryCrash(error);
  return cause === "unclassified" ? undefined : cause;
}

/** Depth bound mirrors `findPersistentWorkspaceRestoreIncomplete`; `seen` stops a cycle. Shared by every chain walk below. */
const MAX_REFUSAL_CAUSE_CHAIN_DEPTH = 8;

function findInCauseChain<T extends Error>(error: unknown, type: abstract new (...args: never[]) => T): T | null {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < MAX_REFUSAL_CAUSE_CHAIN_DEPTH; depth += 1) {
    if (!(current instanceof Error) || seen.has(current)) return null;
    if (current instanceof type) return current;
    seen.add(current);
    current = current.cause;
  }
  return null;
}

function findSandboxProviderReplayRefusal(error: unknown): SandboxProviderReplayRefusedError | null {
  return findInCauseChain(error, SandboxProviderReplayRefusedError);
}

/** The project computer could not fetch a stored file from Studio's broker onto itself. */
function findStoredFileStreamFailure(error: unknown): StoredFileStreamError | null {
  return findInCauseChain(error, StoredFileStreamError);
}

/**
 * The Vercel Sandbox could not be acquired. `acquireChatSandbox` also wraps an
 * ABORTED acquire in `SandboxUnavailableError`:
 * - aborted mid-acquire, it carries `SandboxAcquireIndeterminateError(reason)`.
 *   Only the acquire's own phase timeout (a `TimeoutError`) is an outage; any
 *   other reason means something else stopped the turn — a Stop, a drain, a
 *   worker shutdown, or another subsystem's abort — so it stays unattributed.
 * - aborted during its retry delay, the abort reason itself is the cause; a
 *   cancellation reason (`isCancellationAbortReason`) stays unattributed.
 * One abort does stay an outage: a Stop while the acquire waits out a Vercel
 * 429 ends on that 429, which `acquireChatSandbox` keeps as the cause on purpose
 * (the throttle, not the Stop, is what kept the sandbox away).
 * A project chat's shared VM fails the same way from the project VM lease's
 * `attach`, which never wraps a turn already stopped.
 */
function isSandboxOutage(error: unknown): boolean {
  const unavailable = findInCauseChain(error, SandboxUnavailableError);
  if (!unavailable) return false;
  let current: unknown = unavailable.cause;
  for (let depth = 0; depth < MAX_REFUSAL_CAUSE_CHAIN_DEPTH && current !== undefined; depth += 1) {
    if (current instanceof SandboxAcquireIndeterminateError) {
      return current.cause instanceof Error && current.cause.name === "TimeoutError";
    }
    if (isCancellationAbortReason(current)) return false;
    if (!(current instanceof Error)) break;
    current = current.cause;
  }
  return true;
}

/**
 * A route refusal anywhere in the chain.
 *
 * Both types mean the same product fact: the capability contract stopped the
 * turn BEFORE provider execution. `RouteUnavailableError` is the contract's own
 * refusal; `AgentFilesystemConfinementUnavailableError` is the filesystem
 * boundary reaching the same verdict from `runtime/` — the readiness check, the
 * runner daemon, and the policy projector all raise it, and the cold-lease path
 * wraps it in `{ cause }` exactly as the restore errors are wrapped, so a
 * flat-instance check would miss the majority of them.
 */
export function findRouteRefusalReason(error: unknown): RouteRefusalReason | null {
  const seen = new Set<unknown>();
  let current = error;
  for (let depth = 0; depth < MAX_REFUSAL_CAUSE_CHAIN_DEPTH; depth++) {
    if (current === null || typeof current !== "object" || seen.has(current)) return null;
    if (current instanceof RouteUnavailableError) return current.reason;
    // The filesystem boundary raises an untyped-by-route error, but it reaches
    // exactly one verdict, and the contract already has the vocabulary for it.
    // Mapping it here keeps `runtime/` free of routing types while still giving
    // the designer the same named reason a contract refusal produces.
    if (current instanceof AgentFilesystemConfinementUnavailableError) return "filesystem_confinement_unavailable";
    seen.add(current);
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

function classifyDeliveryCrash(error: unknown): AgentTurnFailureCause {
  // A refusal is not a crash, and it outranks every signature below: those all
  // describe something that broke while running, and nothing ran here. Placed
  // first so a refusal raised during runtime setup cannot be re-read as the
  // sandbox/setup failure that its wrapper prose looks like.
  if (findRouteRefusalReason(error) !== null) return "route_refused_before_provider";

  if (findSandboxProviderReplayRefusal(error)) return "provider_replay_refused";

  // The project computer refused the turn while restarting: its runtime could not
  // be prepared. Kept on the cause a fail-closed sandbox admission already uses
  // (below) rather than widening the public wire taxonomy; `sandbox_unavailable`
  // is for an acquire that gave up, and a restart is planned, not an outage.
  if (isProjectVmRestartRefusal(error)) return "workspace_restore_failed";

  // Dominant signature 1: workspace-bridge context pull/push never completed.
  if (error instanceof WorkspaceBridgeContextIncompleteError) return "workspace_context_incomplete";

  // Dominant signature 2 (43% of live errors, 2026-08): the replacement
  // sandbox's durable restore handshake never completed. Matched on the typed
  // error THROUGH its cause chain — agent-worker.ts rethrows it directly on the
  // warm-lease path but wraps it in `{ cause }` on the cold-lease and
  // quarantine paths, whose own prose the regex below never matched.
  if (findPersistentWorkspaceRestoreIncomplete(error)) return "workspace_restore_failed";
  // The host folder could not be brought up to date from Files after a Drive period.
  if (findHostTreeReseedIncomplete(error)) return "workspace_restore_failed";

  // Persistent replacement failures are wrapped by SandboxUnavailableError in
  // sandbox/lifecycle.ts, so the top-level message/type cannot attribute them.
  // They keep `workspace_restore_failed`, checked before the generic outage
  // below: the public replacement copy (`sanitizeTaskConversationError`) is
  // keyed on that cause.
  if (isSandboxPersistentReplacementFailure(error)) return "workspace_restore_failed";

  // The project computer could not fetch a file the turn needed onto itself: the
  // same "workspace could not be brought up from Files" as the reseed above.
  if (findStoredFileStreamFailure(error)) return "workspace_restore_failed";

  // The Vercel Sandbox could not be acquired: the acquire retried and gave up.
  // Below the restore, replacement and refusal checks, which name a more
  // specific cause the outage may wrap.
  if (isSandboxOutage(error)) return "sandbox_unavailable";

  // The provider CLI ran and its process ended the turn without a result. Every
  // adapter throws this one type for it (issue #1870), so the class is matched,
  // never the exit prose it carries.
  if (error instanceof ProviderCliExitError) return "provider_process_exit";

  // Studio could not record the launch, so the provider never started: setup,
  // not a process exit. The record's real cause rides in the message.
  if (error instanceof ProviderRunRecordError) return "provider_setup_failed";

  const message = error instanceof Error ? error.message : String(error ?? "");

  // Untyped restore failures: the completion-marker throws, and any job still
  // carrying the pre-typed-error prose.
  if (WORKSPACE_RESTORE_INCOMPLETE_RE.test(message)) return "workspace_restore_failed";

  // Dominant signature 3: durable evidence already shows this turn's provider
  // work was admitted; a worker redelivery refused to replay it
  // (sandbox-turn-checkout.ts#checkoutVercelSandboxTurn).
  if (PROVIDER_WORK_ALREADY_ADMITTED_RE.test(message)) return "provider_replay_refused";

  // Provider bootstrap that never got far enough to run the turn: Cursor's
  // private HOME/config setup. Classified as setup, not a process exit — the
  // CLI never started.
  if (CURSOR_PRIVATE_SETUP_FAILED_RE.test(message)) return "provider_setup_failed";

  // Chain-aware: a provider adapter may relabel the shared sandbox teardown
  // with its own copy (providers/cursor/adapter.ts does), so the flattened
  // message alone under-reports this class.
  if (classifyTurnFailureError(error, message) === "sandbox_stream") return "sandbox_stream_closed";

  // Secondary source: a failure class `classifyProviderFailure` already
  // assigned upstream, carried forward on a retry-safety error wrapper.
  if (error instanceof RetryableTurnFailureError) {
    switch (error.failureClass) {
      case "spawn_failure":
      case "cli_missing":
      case "prompt_resolution_empty":
        return "provider_setup_failed";
      case "stale_session_resume":
        return "provider_process_exit";
      default: {
        const _exhaustive: never = error.failureClass;
        void _exhaustive;
        return "unclassified";
      }
    }
  }
  if (error instanceof AgentPromptResolutionError) return "provider_setup_failed";

  return "unclassified";
}
