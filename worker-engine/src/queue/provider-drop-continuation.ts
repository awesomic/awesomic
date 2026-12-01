/**
 * Picks a dropped provider run back up inside the same turn.
 *
 * Production 2026-10-08: long Claude turns on a healthy project computer died
 * mid-run when the provider process ended with no result
 * (`provider_process_exit`) or Studio could not finish reading its output
 * (`sandbox_stream_closed`; a dropped log connection alone no longer ends a
 * turn, see `agent/providers/provider-output.ts`). The computer was fine and
 * the provider session was intact on it, so the right answer is to resume that
 * same session, not to show an error. A run whose exit could not be confirmed
 * is indeterminate and is never resumed.
 *
 * This is a continuation, not a replay. `turn-failure.ts` redelivers a whole
 * turn only when nothing ran yet, because it resends the original prompt. Here
 * the provider resumes its own session (it already holds every tool call and
 * file it made) and is told only to carry on, so no completed work is repeated.
 * That is also why it applies to every funding source: it continues the work
 * the person already asked for instead of starting it again.
 *
 * Production 2026-10-14..16: Codex turns also ended on "Selected model is at
 * capacity", and every one of those chats was abandoned. The thread is intact
 * and the model only busy, so that answer resumes the same way, on the same
 * ten-try budget.
 */
import { streamTransportStatus } from "@/agent/providers/provider-output.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import type { AgentEventEnvelope, AgentProviderId, AgentTurnFailureCause } from "@/shared/types/events.ts";
import type { SandboxRecoveryBuildContext } from "./agent-turn-execution.ts";
import {
  buildSandboxRecoveryPrompt,
  hasNonReplayableIndeterminateBoundary,
  VERCEL_SANDBOX_GONE_STATUS,
} from "./sandbox-stream-recovery.ts";

export const PROVIDER_DROP_MAX_CONTINUATIONS = 10;
const PROVIDER_DROP_MIN_DELAY_MS = 30_000;
const PROVIDER_DROP_DELAY_SPREAD_MS = 30_000;
/** Vercel answers a deliberately stopped session's stream with 422: that is Studio's own teardown. */
const VERCEL_SANDBOX_STOPPED_STATUS = 422;

/**
 * The two causes a dropped provider run ends with. `sandbox_stream_closed` is
 * the log transport closing under a running CLI; `provider_process_exit` is the
 * CLI process itself ending with no result. Every other cause is either a
 * deterministic refusal or a failure before the provider ran.
 */
const PROVIDER_DROP_CAUSES: ReadonlySet<AgentTurnFailureCause> = new Set([
  "sandbox_stream_closed",
  "provider_process_exit",
]);

/**
 * Provider-reported failures that resume the same way. A provider-attributed
 * error is otherwise final: the provider ran and said why it stopped, and the
 * same request would meet the same answer. "The model is at capacity" is the
 * exception, a temporary refusal the Codex mapper names from the CLI's exact
 * wording (production 2026-10-14..16: 19 chats abandoned on it). Every other
 * provider error stays fatal.
 */
const PROVIDER_REPORTED_RESUMABLE_CAUSES: ReadonlySet<AgentTurnFailureCause> = new Set(["provider_capacity"]);

/**
 * Providers whose dropped session may be resumed. Cursor is left out on
 * purpose: its turn budget is claimed once per occurrence and refuses a second
 * provider run (`CURSOR_UNSAFE_REPLAY_MESSAGE` in agent-worker.ts).
 */
const CONTINUABLE_PROVIDERS: ReadonlySet<AgentProviderId> = new Set(["claude", "codex", "opencode"]);

export const PROVIDER_CONTINUATION_PROMPT = [
  "Your previous run in this session was cut off by a dropped connection before it finished.",
  "Continue the user's request from where you stopped. Check the workspace for work you already did before redoing anything.",
].join(" ");

/** Appended to the original request when a resume misses and a fresh thread takes over. */
export const PROVIDER_CONTINUATION_FRESH_NOTE =
  "An earlier run on this request was cut off by a dropped connection. Check the workspace for work it already did before redoing anything.";

export type ProviderDropContinuationRefusal =
  | "not_a_drop"
  | "aborted"
  | "budget_paused"
  | "unsupported_provider"
  | "no_provider_session"
  | "indeterminate_operation"
  | "sandbox_gone"
  | "attempts_exhausted";

export type ProviderDropContinuationDecision =
  | { continue: true }
  | { continue: false; reason: ProviderDropContinuationRefusal };

/** The loop's terminal error for a run that may resume: a drop, or the model at capacity. */
export function isProviderDropErrorEnvelope(env: AgentEventEnvelope): boolean {
  if (env.message_type !== "error" || env.content.type !== "error" || env.content.cause_code === undefined) {
    return false;
  }
  return env.content.provider === undefined
    ? PROVIDER_DROP_CAUSES.has(env.content.cause_code)
    : PROVIDER_REPORTED_RESUMABLE_CAUSES.has(env.content.cause_code);
}

export function classifyProviderDropContinuation(input: {
  /** The attempt's held error envelope; null when it ended without one. */
  dropError: AgentEventEnvelope | null;
  error: unknown;
  provider: string;
  providerSessionId: string | null;
  aborted: boolean;
  budgetPaused: boolean;
  continuationsUsed: number;
}): ProviderDropContinuationDecision {
  if (input.dropError === null) return { continue: false, reason: "not_a_drop" };
  if (input.aborted) return { continue: false, reason: "aborted" };
  if (input.budgetPaused) return { continue: false, reason: "budget_paused" };
  if (!CONTINUABLE_PROVIDERS.has(input.provider as AgentProviderId)) {
    return { continue: false, reason: "unsupported_provider" };
  }
  if (!input.providerSessionId) return { continue: false, reason: "no_provider_session" };
  // The old command may still be running: a second CLI must never join it.
  if (hasNonReplayableIndeterminateBoundary(input.error)) {
    return { continue: false, reason: "indeterminate_operation" };
  }
  const status = streamTransportStatus(input.error);
  if (status === VERCEL_SANDBOX_GONE_STATUS || status === VERCEL_SANDBOX_STOPPED_STATUS) {
    return { continue: false, reason: "sandbox_gone" };
  }
  if (input.continuationsUsed >= PROVIDER_DROP_MAX_CONTINUATIONS) {
    return { continue: false, reason: "attempts_exhausted" };
  }
  return { continue: true };
}

/** 30–60 s, spread so drops that hit many chats at once do not resume in lockstep. */
export function providerDropContinuationDelayMs(random: () => number = Math.random): number {
  const unit = Math.min(Math.max(random(), 0), 1);
  return PROVIDER_DROP_MIN_DELAY_MS + Math.round(unit * PROVIDER_DROP_DELAY_SPREAD_MS);
}

/**
 * The prompt an attempt sends, and the one a fresh thread gets if its resume
 * misses. A resumed dropped run gets only "carry on"; a missed resume still
 * needs the request itself.
 */
export function providerAttemptPrompts(
  recovery: SandboxRecoveryBuildContext | undefined,
  providerPrompt: string,
  buildFreshProviderPrompt: (currentPrompt?: string) => Promise<string>,
): { prompt: string; loadFreshProviderPrompt: (currentPrompt: string) => Promise<string> } {
  if (recovery?.kind === "provider_continuation") {
    return {
      prompt: PROVIDER_CONTINUATION_PROMPT,
      loadFreshProviderPrompt: () =>
        buildFreshProviderPrompt(`${providerPrompt}\n\n${PROVIDER_CONTINUATION_FRESH_NOTE}`),
    };
  }
  return {
    prompt:
      recovery?.kind === "sandbox_recovery"
        ? buildSandboxRecoveryPrompt(recovery.messages, providerPrompt)
        : providerPrompt,
    loadFreshProviderPrompt: buildFreshProviderPrompt,
  };
}

/**
 * A dropped run resumes only on Vercel, and only after the chat's processes are
 * confirmed gone (`endChatTurn` fails unless its kill completed), so two CLIs
 * never share one session.
 */
export function vercelProviderContinuation(
  runtime: string,
  sandbox: Pick<SandboxHandle, "endChatTurn"> | null | undefined,
  sessionId: string,
): { endDroppedRun(): Promise<void> } | undefined {
  const endChatTurn = sandbox?.endChatTurn?.bind(sandbox);
  if (runtime !== "vercel" || !endChatTurn) return undefined;
  return { endDroppedRun: () => endChatTurn(sessionId) };
}
