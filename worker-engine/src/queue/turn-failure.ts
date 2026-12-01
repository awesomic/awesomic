/**
 * Whether a failed turn may be re-run, and how long to wait.
 *
 * Three files here are named after turn failure and they answer different
 * questions. This one decides *what to do next*: `DurableTurnRetryDecision`
 * allows a rerun only for an allowlisted `ProviderRerunFailureClass`, and the
 * six `DurableTurnRetryDenyReason` values are the ways a rerun would be unsafe
 * — no trigger message to replay, a mismatched attempt, or side effects and
 * usage already persisted, where re-running would double-charge or duplicate
 * work the user already has.
 *
 * The neighbours: `agent-turn-failure-cause.ts` names *why* it failed, for
 * telemetry and user-facing copy, and `consecutive-failure-evidence.ts` tracks
 * runs of failures across turns. A decision here never depends on those; it
 * reads only this delivery's own evidence.
 *
 * `classifyTurnFailureError` walks the error's `cause` chain to a bounded depth
 * rather than only inspecting the top, because the signal is regularly on a
 * wrapped cause — a sandbox stream timeout surfaces inside a generic turn
 * error. It tracks the errors it has seen so a cause cycle cannot loop. The
 * provider CLI and spawn regexes here stay anchored to whole words: a substring
 * match would classify any message that happens to mention a provider name.
 *
 * The allowlist is deliberately narrow. Every class in it is a failure that
 * happened before the provider could do anything observable — an empty prompt
 * resolution, a stale session resume, a spawn that never started, a missing CLI
 * — so replaying it cannot repeat an effect. Anything else, including a
 * provider error mid-stream, is not retried here.
 */
import { isStaleSessionError } from "@/agent/stale-session-context.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";

export type TurnFailureCategory = "sandbox_stream" | "other";

export type ProviderRerunFailureClass =
  | "prompt_resolution_empty"
  | "stale_session_resume"
  | "spawn_failure"
  | "cli_missing";

export interface DurableTurnRetryEvidence {
  triggerMessageExists: boolean;
  hasFailureMarker: boolean;
  failedAttemptIndex: number | null;
  failureClass: string | null;
  hasTranscriptSideEffects: boolean;
  hasTokenUsage: boolean;
}

/** Reasons `durableTurnRetryDecision` refuses to admit a redelivery. Named so callers that only ever see a denial (no successful `{ allowed: true }` case in scope) can carry the reason without the whole decision union. */
export type DurableTurnRetryDenyReason =
  | "trigger_message_missing"
  | "attempt_mismatch"
  | "failure_class_missing"
  | "failure_class_not_allowlisted"
  | "side_effects_persisted"
  | "usage_persisted";

export type DurableTurnRetryDecision =
  | { allowed: true; failureClass: ProviderRerunFailureClass }
  | { allowed: false; reason: DurableTurnRetryDenyReason };

const SANDBOX_STREAM_ERROR_RE = /timed out|stream was closed|not accepting commands/i;
const MAX_TURN_FAILURE_CAUSE_DEPTH = 4;
/**
 * The CLI binary each provider shells out to, as it appears in an OS error.
 *
 * Named as a map rather than inlined into the three regexes below because those
 * regexes ARE the pre-provider failure contract: an error only classifies as
 * `cli_missing` or `spawn_failure` when it names one of these binaries. Left
 * implicit, a provider added to `AgentProviderId` without its binary here
 * silently loses both classes — its launch failures stop being redeliverable
 * and settle as terminal instead. `__tests__/provider-failure-class-parity.test.ts`
 * derives its sweep from this map, so the gap fails a test rather than a turn.
 */
export const PROVIDER_CLI_BINARY: Record<AgentProviderId, string> = {
  claude: "claude",
  codex: "codex",
  opencode: "opencode",
  cursor: "cursor-agent",
};

const PROVIDER_CLI_NAMES_PATTERN = Object.values(PROVIDER_CLI_BINARY).join("|");
const PROVIDER_CLI_NAME_RE = new RegExp(`\\b(?:${PROVIDER_CLI_NAMES_PATTERN})\\b`, "i");
const CLI_MISSING_RE = new RegExp(
  `command not found|executable not found|no such file or directory.*(?:${PROVIDER_CLI_NAMES_PATTERN})`,
  "i",
);
const PROVIDER_SPAWN_FAILURE_RE = new RegExp(
  `\\b(?:failed to spawn|spawn failed|spawn error|could not spawn)\\b.*\\b(?:provider process|provider cli|${PROVIDER_CLI_NAMES_PATTERN})\\b`,
  "i",
);
const RERUN_FAILURE_CLASSES = new Set<ProviderRerunFailureClass>([
  "prompt_resolution_empty",
  "stale_session_resume",
  "spawn_failure",
  "cli_missing",
]);
const FIRST_DURABLE_DELIVERY_RETRY_DELAY_MS = 5_000;
const MAX_DURABLE_DELIVERY_RETRY_DELAY_MS = 60_000;

export class AgentPromptResolutionError extends Error {
  readonly messageId: string;

  constructor(messageId: string) {
    super(`Agent turn prompt resolved empty (message_id=${messageId})`);
    this.name = "AgentPromptResolutionError";
    this.messageId = messageId;
  }
}

export class RetryableTurnFailureError extends Error {
  readonly failureClass: ProviderRerunFailureClass;

  constructor(failureClass: ProviderRerunFailureClass, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RetryableTurnFailureError";
    this.failureClass = failureClass;
  }
}

/** Back off only deliveries admitted by the durable no-side-effect gate. */
export function durableDeliveryRetryDelayMs(delivery: number): number {
  const safeDelivery = Number.isSafeInteger(delivery) && delivery > 0 ? delivery : 1;
  if (safeDelivery >= 5) return MAX_DURABLE_DELIVERY_RETRY_DELAY_MS;
  return FIRST_DURABLE_DELIVERY_RETRY_DELAY_MS * 2 ** (safeDelivery - 1);
}

/**
 * Reduce a failed turn's underlying errors to the single one that describes it:
 * the stream error, then the done error, then the post-turn error. Returns
 * `null` when the turn failed carrying no error value at all.
 *
 * Extracted so a failed turn's persisted message and its persisted structured
 * `cause_code` (`agent-turn-failure-cause.ts`) are always read off the SAME
 * error. Picking each independently would let one row explain one failure in
 * prose while attributing a different one in its cause code.
 */
export function selectTurnFailureError(streamErr: unknown, doneErr: unknown, postTurnErr: unknown): unknown {
  if (streamErr instanceof Error) return streamErr;
  if (doneErr instanceof Error) return doneErr;
  if (postTurnErr instanceof Error) return postTurnErr;
  return streamErr ?? doneErr ?? postTurnErr ?? null;
}

/**
 * Reduce a failed turn's underlying errors to one message, preferring the stream
 * error, then the done error, then the post-turn error. Pure so it backs both
 * the synthetic error envelope and the failure log line.
 */
export function turnFailureMessage(streamErr: unknown, doneErr: unknown, postTurnErr: unknown): string {
  const error = selectTurnFailureError(streamErr, doneErr, postTurnErr);
  if (error instanceof Error) return error.message;
  return String(error ?? "Agent turn failed");
}

/**
 * Tag a failed turn as the Vercel sandbox log-stream teardown class vs
 * everything else, so operators can count it from logs
 * (`event=agent_turn_failure error_category=sandbox_stream`) without reading
 * agent_messages. Pure + unit-tested.
 */
export function classifyTurnFailure(message: string): TurnFailureCategory {
  return SANDBOX_STREAM_ERROR_RE.test(message) ? "sandbox_stream" : "other";
}

/**
 * Same tagging as `classifyTurnFailure`, but reads the thrown error's own
 * bounded `cause` chain before falling back to the flattened message.
 *
 * Why the message alone is not enough: an adapter may relabel a sandbox
 * teardown with provider-facing copy. `providers/cursor/adapter.ts` catches the
 * shared `DetachedLogStreamError` and rethrows it as `Cursor sandbox output
 * stream failed`, which matches none of SANDBOX_STREAM_ERROR_RE's
 * alternatives — so one teardown counted as `sandbox_stream` on
 * Claude/Codex/OpenCode (they let the shared error propagate) and as `other` on
 * Cursor. Walking the chain keeps the operator bucket provider-independent
 * without coupling this classifier to each adapter's copy, the coupling that
 * `agent-turn-failure-cause.ts` already had to add a parity guard for.
 */
export function classifyTurnFailureError(error: unknown, message?: string): TurnFailureCategory {
  let current: unknown = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth <= MAX_TURN_FAILURE_CAUSE_DEPTH; depth += 1) {
    if (!(current instanceof Error) || seen.has(current)) break;
    if (SANDBOX_STREAM_ERROR_RE.test(current.message)) return "sandbox_stream";
    seen.add(current);
    current = current.cause;
  }
  return classifyTurnFailure(message ?? "");
}

/**
 * Closed classifier for failures proven to precede the provider run.
 * Startup-looking text after the run began is deliberately terminal.
 *
 * The gate is `providerRunStarted`, NOT provider health. A launched run may
 * still have written files or spent tokens without ever producing attributable
 * output, so "we never observed the provider" is not a licence to redeliver the
 * turn blindly. Keeping these two facts apart is what lets
 * `agent/turn-settlement.ts` stop recording a pre-provider runtime failure as a
 * provider failure (issue #1797) without loosening this gate.
 */
export function classifyProviderFailure(
  error: unknown,
  provider: AgentProviderId,
  providerRunStarted: boolean,
): ProviderRerunFailureClass | null {
  if (error instanceof AgentPromptResolutionError) return "prompt_resolution_empty";
  if (providerRunStarted) return null;
  if (isStaleSessionError(error, provider)) return "stale_session_resume";

  const message = error instanceof Error ? error.message : String(error ?? "");
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const cliNamed = PROVIDER_CLI_NAME_RE.test(message);
  if ((code === "ENOENT" && cliNamed) || (cliNamed && CLI_MISSING_RE.test(message))) return "cli_missing";
  if (PROVIDER_SPAWN_FAILURE_RE.test(message)) return "spawn_failure";
  return null;
}

export function durableTurnRetryDecision(
  evidence: DurableTurnRetryEvidence,
  expectedFailedAttemptIndex: number,
): DurableTurnRetryDecision {
  if (!evidence.triggerMessageExists) return { allowed: false, reason: "trigger_message_missing" };
  if (evidence.failedAttemptIndex !== expectedFailedAttemptIndex) {
    return { allowed: false, reason: "attempt_mismatch" };
  }
  if (!evidence.failureClass) return { allowed: false, reason: "failure_class_missing" };
  if (!RERUN_FAILURE_CLASSES.has(evidence.failureClass as ProviderRerunFailureClass)) {
    return { allowed: false, reason: "failure_class_not_allowlisted" };
  }
  if (evidence.hasTranscriptSideEffects) return { allowed: false, reason: "side_effects_persisted" };
  if (evidence.hasTokenUsage) return { allowed: false, reason: "usage_persisted" };
  return { allowed: true, failureClass: evidence.failureClass as ProviderRerunFailureClass };
}
