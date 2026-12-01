import type {
  ProviderSubscriptionErrorCode,
  ProviderUsageWindows,
} from "@/integrations/provider-subscription-contract.ts";
import type {
  AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED,
  AGENT_MESSAGE_DELTA_EVENT,
  AgentProviderId,
  AgentSessionStatus,
  AgentTurnFailureCause,
  FileWritePayload,
  ProviderInitSummary,
} from "@/shared/types/events.ts";

export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
}

/**
 * Trusted provider/runtime failure classes that may affect provider health.
 * Raw provider payloads and public API/event bodies must never populate this
 * field; only adapter/loop control flow may attach one.
 */
export const PROVIDER_OPERATIONAL_FAILURE_KINDS = ["runtime", "transport", "unavailable", "no_progress"] as const;

export type ProviderOperationalFailureKind = (typeof PROVIDER_OPERATIONAL_FAILURE_KINDS)[number];

/**
 * Internal control-flow error emitted by a provider adapter when it can prove
 * an operational failure independently of provider-authored error text.
 */
export class ProviderObservedError extends Error {
  override readonly name: string = "ProviderObservedError";
}

export class ProviderOperationalError extends ProviderObservedError {
  override readonly name = "ProviderOperationalError";

  /**
   * `options.cause` carries the runtime/transport error this failure was
   * observed from. An adapter that relabels a shared failure with
   * provider-facing copy MUST pass it: the platform classifiers
   * (`queue/sandbox-stream-recovery.ts`, `queue/turn-failure.ts`) recognize a
   * sandbox teardown by walking the cause chain, so constructing a bare error
   * here silently drops the failure into the catch-all bucket. The `message`
   * stays the adapter's own copy and is the only field ever shown to a user.
   */
  constructor(
    readonly kind: ProviderOperationalFailureKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export function isProviderOperationalError(error: unknown): error is ProviderOperationalError {
  return error instanceof ProviderOperationalError;
}

export function isProviderObservedError(error: unknown): error is ProviderObservedError {
  return error instanceof ProviderObservedError;
}

export type ToolFailureClass =
  | "timeout"
  | "dns"
  | "tls"
  | "missing_dependency"
  | "missing_file"
  | "process_exit"
  | "unknown";

export interface ToolFailureMetadata {
  failureClass: ToolFailureClass;
  identity: string;
}

export const CONTEXT_OBSERVED_EVENT = "context.observed";

/**
 * The whole prompt of ONE request from its split usage: uncached input + cache
 * read + cache write. Only meaningful for a single request's usage — applied to
 * a per-turn or per-thread total it is a spend sum, not a context size.
 */
export function requestPromptTokens(usage: TokenUsage): number {
  return (usage.inputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0);
}

/** A provider-reported context size the trigger may trust: a positive safe integer. */
export function contextObservedEvent(contextTokens: number): NormalizedEvent[] {
  return Number.isSafeInteger(contextTokens) && contextTokens > 0
    ? [{ type: CONTEXT_OBSERVED_EVENT, contextTokens }]
    : [];
}

/**
 * The provider's own report of how much of the personal subscription's usage
 * windows the account has used. Only the Claude mapper emits it (Claude Code's
 * `rate_limit_event`); Codex usage is read live from the account instead.
 */
export const PROVIDER_USAGE_WINDOWS_EVENT = "provider.usage_windows";

export type NormalizedEvent =
  | {
      type: "session.started";
      providerSessionId?: string | null;
      provider: AgentProviderId;
      model?: string;
      providerInit?: ProviderInitSummary;
    }
  | { type: "session.completed"; usage?: TokenUsage; costUsd?: number; model?: string }
  | { type: "session.budget_exceeded"; usage?: TokenUsage; costUsd?: number; model?: string }
  | {
      type: "session.error";
      message: string;
      recoverable: boolean;
      usage?: TokenUsage;
      costUsd?: number;
      model?: string;
      /** Trusted adapter metadata; never copied from the provider payload. */
      operationalFailureKind?: ProviderOperationalFailureKind;
      /**
       * Trusted adapter marker: this terminal error was normalized directly
       * from provider output, not authored by Studio setup/runtime code.
       */
      providerOrigin?: true;
      /**
       * Trusted adapter classification of a provider-origin failure the queue
       * may resume later (see `AGENT_TURN_FAILURE_CAUSES`). Only the Codex
       * mapper sets it, from the CLI's exact capacity wording.
       */
      causeCode?: Extract<AgentTurnFailureCause, "provider_capacity">;
      /**
       * Trusted personal-auth classification, never provider-authored text. The
       * Claude mapper sets it from Claude Code's typed error kind; otherwise the
       * sanitizer derives it from the message.
       */
      providerAuthErrorCode?: ProviderSubscriptionErrorCode;
    }
  // Provider-native diagnostic that does not terminate the turn. This stays
  // internal to the normalization layer and is logged rather than persisted as
  // a transcript error (Codex SDK ErrorItem is explicitly non-fatal).
  | {
      type: "provider.notice";
      provider: AgentProviderId;
      message: string;
      model?: string;
      subagentId?: string;
    }
  | {
      type: "session.status";
      status: AgentSessionStatus;
      event?: typeof AGENT_LIFECYCLE_EVENT_THREAD_RECOVERED;
    }
  | { type: "progress" }
  // Per-inference usage. Each assistant message carries its own token usage;
  // the SDK's final `result` usage reflects only the last inference, so a
  // multi-inference turn must SUM these deltas to bill correctly (prod
  // 2026-05-27: a 146-inference turn billed ~$80 but the result reported $2.76).
  | {
      type: "usage.delta";
      usage: TokenUsage;
      /** Provider-reported cost for this single inference/step, when available. */
      costUsd?: number;
      /** Stable provider step id used to collapse a replay without dropping a distinct equal-token step. */
      usageDeltaId?: string;
      model?: string;
    }
  // The size of the context the root agent's latest model request carried: the
  // whole prompt (uncached + cache read + cache write), never a sum over
  // requests and never a subagent's own window. Each adapter derives it from
  // its provider's own per-request record; the last one in a turn is the
  // session's current context size for the auto-compaction trigger.
  | { type: typeof CONTEXT_OBSERVED_EVENT; contextTokens: number }
  | { type: typeof PROVIDER_USAGE_WINDOWS_EVENT; windows: ProviderUsageWindows }
  | { type: typeof AGENT_MESSAGE_DELTA_EVENT; messageId: string; textDelta: string; subagentId?: string }
  | {
      type: "message";
      role: "assistant" | "user";
      text: string;
      messageId?: string;
      subagentId?: string;
      model?: string;
    }
  | { type: "thinking"; text: string; subagentId?: string }
  | { type: "tool_use"; toolName: string; toolUseId: string; input: unknown; subagentId?: string }
  | {
      type: "tool_result";
      toolUseId: string;
      output: unknown;
      isError: boolean;
      subagentId?: string;
      /**
       * Set by the sub-agent runner, never by a provider: the child worked in an isolated throwaway
       * copy, so a file its write tool saved is not one the project holds.
       */
      isolatedWorkspace?: boolean;
      /** Bounded provider-derived retry identity. Raw tool output is never copied here. */
      failure?: ToolFailureMetadata;
    }
  // The provider switched models mid-turn after a safety-classifier refusal
  // (claude-agent-sdk `model_refusal_fallback`). Surfaced so a silent model
  // downgrade is visible in the transcript rather than inferred from cost/output.
  | {
      type: "model_fallback";
      trigger: string;
      direction: "retry" | "revert" | "sticky";
      originalModel: string;
      fallbackModel: string;
      category: string | null;
      explanation: string | null;
      subagentId?: string;
    }
  // Human-readable narration of a batch of preceding tool calls
  // (claude-agent-sdk `tool_use_summary`).
  | { type: "tool_summary"; summary: string; precedingToolUseIds: string[] }
  | FileWritePayload
  | {
      type: "subagent.started";
      agentName: string;
      agentType?: string;
      subagentId: string;
      model?: string;
      executionProvider?: AgentProviderId;
      executionModel?: string;
    }
  | {
      type: "subagent.completed";
      agentName: string;
      subagentId: string;
      /** The spawning tool call, which keys the child's own tool calls when it differs from `subagentId` (Claude Task). */
      toolUseId?: string;
      toolUses?: number;
      model?: string;
      executionProvider?: AgentProviderId;
      executionModel?: string;
    }
  | {
      type: "subagent.errored";
      agentName: string;
      subagentId: string;
      /** See `subagent.completed`. */
      toolUseId?: string;
      message: string;
      /**
       * The provider reported, as a resumed process started, that an earlier
       * process of this conversation left this work unfinished. The loop shows
       * it only when that earlier process ran in the same turn (a dropped run
       * it resumed); otherwise the earlier turn's interruption already shows it.
       */
      lostWithEarlierRun?: true;
      model?: string;
      executionProvider?: AgentProviderId;
      executionModel?: string;
    };
