import { StreamError } from "@vercel/sandbox";
import { transportStatusSuffix } from "@/agent/providers/provider-output.ts";
import { buildFreshSessionTranscriptPrompt } from "@/agent/stale-session-context.ts";
import type { ProviderAuthSource } from "@/integrations/provider-subscription-contract.ts";
import type { RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { PrivateFsOperationIndeterminateError } from "@/sandbox/backend.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

export const VERCEL_SANDBOX_STREAM_CLOSED_CODE = "sandbox_stream_closed";
export const VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE = "Sandbox stream was closed and is not accepting commands.";
/**
 * HTTP 410 Gone on a session-scoped endpoint: the sandbox session no longer
 * exists. Measured against a real Vercel sandbox 2026-08-18 — a session whose
 * timeout lapses while a detached log stream is attached fails that stream with
 * an `APIError` carrying `response.status = 410` and the session id parsed out
 * of the request URL, NOT with a `StreamError`. Matching only the latter is why
 * this classifier answered `not_vanished_stream` for every real vanished
 * sandbox, so the recovery below had never once fired for any provider.
 *
 * 422 is deliberately NOT admitted: that is what an explicit `stop()` returns,
 * and in Studio a stop is our own teardown, where replaying the turn is wrong.
 */
export const VERCEL_SANDBOX_GONE_STATUS = 410;
const MAX_ERROR_CAUSE_DEPTH = 4;

export const SANDBOX_STREAM_RECOVERY_REASONS = {
  Eligible: "eligible",
  Aborted: "aborted",
  RetryExhausted: "retry_exhausted",
  UnsupportedRuntime: "unsupported_runtime",
  UnsupportedProvider: "unsupported_provider",
  UnsupportedAuthSource: "unsupported_auth_source",
  UsageObserved: "usage_observed",
  UnsafeEvent: "unsafe_event",
  ProviderAdmitted: "provider_admitted",
  IndeterminateOperation: "indeterminate_operation",
  NotVanishedStream: "not_vanished_stream",
} as const;

export type SandboxStreamRecoveryReason =
  (typeof SANDBOX_STREAM_RECOVERY_REASONS)[keyof typeof SANDBOX_STREAM_RECOVERY_REASONS];

export interface SandboxStreamRecoveryEvidence {
  runtime: "host" | "vercel" | "digitalocean" | typeof RUNTIME_PROVIDER_CLOUD_RUNNER;
  provider: string;
  authSource: ProviderAuthSource | null;
  aborted: boolean;
  recoveryAttempts: number;
  usageObserved: boolean;
  unsafeEventObserved: boolean;
}

export type SandboxStreamRecoveryDecision =
  | { recoverable: true; reason: typeof SANDBOX_STREAM_RECOVERY_REASONS.Eligible; providerSessionId: string }
  | { recoverable: false; reason: Exclude<SandboxStreamRecoveryReason, "eligible"> };

/** A vanished session proven by either signature, reduced to its session id. */
function exactVanishedStreamError(error: unknown): { sessionId: string } | null {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (current instanceof StreamError) {
      // Unchanged and still exact: a StreamError that is not the vanished one
      // fails closed here rather than falling through to the status check.
      return current.code === VERCEL_SANDBOX_STREAM_CLOSED_CODE &&
        current.message === VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE &&
        current.sessionId.length > 0
        ? { sessionId: current.sessionId }
        : null;
    }
    if (!(current instanceof Error) || seen.has(current)) return null;
    const gone = current as Error & { response?: { status?: unknown }; sessionId?: unknown };
    if (
      gone.response?.status === VERCEL_SANDBOX_GONE_STATUS &&
      typeof gone.sessionId === "string" &&
      gone.sessionId.length > 0
    ) {
      return { sessionId: gone.sessionId };
    }
    seen.add(current);
    current = current.cause;
  }
  return null;
}

/** True when the failed command may still be running, so no second provider run may start beside it. */
export function hasNonReplayableIndeterminateBoundary(error: unknown): boolean {
  let current = error;
  const seen = new Set<unknown>();
  for (let depth = 0; depth <= MAX_ERROR_CAUSE_DEPTH; depth += 1) {
    if (current instanceof PrivateFsOperationIndeterminateError) return true;
    if (!(current instanceof Error) || seen.has(current)) return false;
    seen.add(current);
    current = current.cause;
  }
  return false;
}

/**
 * Pure first gate for a possible vanished Vercel session. Control-plane absence
 * proof remains a separate async boundary; this function never treats a stream
 * transport failure by itself as proof that the sandbox disappeared.
 */
export function classifySandboxStreamRecovery(
  error: unknown,
  evidence: SandboxStreamRecoveryEvidence,
): SandboxStreamRecoveryDecision {
  // EOF-recovery exhaustion and unconfirmed command termination refer to one
  // command whose side effects may already exist. Never cause-walk through
  // their diagnostic StreamError and mistake it for a vanished-runtime replay.
  if (hasNonReplayableIndeterminateBoundary(error)) {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.IndeterminateOperation };
  }
  if (evidence.aborted) return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.Aborted };
  if (evidence.recoveryAttempts >= 1) {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.RetryExhausted };
  }
  if (evidence.runtime !== "vercel") {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedRuntime };
  }
  if (evidence.provider === "cursor") {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedProvider };
  }
  // Every non-Studio source is user-funded: a replay would spend the user's
  // own account or proxy without their consent.
  if (evidence.authSource !== null && evidence.authSource !== "studio") {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.UnsupportedAuthSource };
  }
  if (evidence.usageObserved) {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.UsageObserved };
  }
  if (evidence.unsafeEventObserved) {
    return { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.UnsafeEvent };
  }
  const vanished = exactVanishedStreamError(error);
  return vanished
    ? {
        recoverable: true,
        reason: SANDBOX_STREAM_RECOVERY_REASONS.Eligible,
        providerSessionId: vanished.sessionId,
      }
    : { recoverable: false, reason: SANDBOX_STREAM_RECOVERY_REASONS.NotVanishedStream };
}

/** Only the provider's initial running marker is safe before automatic replay. */
export function isSafeSandboxRecoveryEvent(event: AgentEventEnvelope): boolean {
  return event.message_type === "lifecycle" && event.content.type === "lifecycle" && event.content.status === "running";
}

/**
 * runAgentTurn mirrors a provider exception into a terminal error envelope.
 * Hold back only the exact vanished-stream mirror; the typed StreamError on
 * turn.done remains the authoritative classifier input.
 */
export function isVanishedSandboxErrorMirror(event: AgentEventEnvelope): boolean {
  if (event.message_type !== "error" || event.content.type !== "error") return false;
  // The raw StreamError copy. Kept, but it is not what the adapters actually
  // throw: every backend wraps the transport failure in DetachedLogStreamError,
  // whose message is a DIFFERENT string, so this arm alone never matched a real
  // vanished sandbox. The envelope was therefore persisted, which set
  // `unsafeRecoveryEventObserved` and made classifySandboxStreamRecovery answer
  // `unsafe_event` before it could ever evaluate the disappearance.
  if (event.content.message === VERCEL_SANDBOX_STREAM_CLOSED_MESSAGE) return true;
  // The real one: any adapter's copy carrying the shared 410 suffix. 422 (a
  // deliberate stop) keeps its own suffix and stays unsafe, as does every other
  // failure — this admits the disappearance case only.
  return event.content.message.endsWith(transportStatusSuffix(VERCEL_SANDBOX_GONE_STATUS));
}

export function buildSandboxRecoveryPrompt(messages: readonly AgentEventEnvelope[], currentPrompt: string): string {
  return buildFreshSessionTranscriptPrompt(
    messages,
    currentPrompt,
    [
      "The isolated runtime disappeared before any agent work or usage was observed.",
      "Continue this request in a fresh isolated runtime restored from the server-authorized project and chat context.",
      "Inspect the restored workspace before acting. Do not assume unobserved work from the vanished attempt completed.",
    ].join("\n"),
  );
}
