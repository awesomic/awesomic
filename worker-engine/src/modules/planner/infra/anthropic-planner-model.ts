/**
 * The planner's model adapter (#4715): one streamed Claude Haiku 5.5 call per round.
 *
 * - One model and one account for every customer (decision of 2026-11-12):
 *   Claude Haiku 5.5 on Awesomic's own Anthropic account (the worker's key),
 *   whatever the customer's plan, connection or provider. Customers are never
 *   charged; the tokens are Awesomic's spend, kept on the decision row.
 * - Adaptive thinking, `summarized`, so the person can watch the model think;
 *   no effort is forced, so the model's own default applies.
 * - The JSON shape comes from structured outputs (`output_config.format`); no
 *   assistant prefill. `parsePlannerReply` still checks every field.
 * - The fixed system prompt is cached (`cache_control` on its one text block,
 *   #4877); the request and answers travel in the user turn after it. The
 *   cache counts reach the decision row with the call's other tokens.
 * - No product deadline: the person is never cut off while the model thinks.
 *   The call is streamed so the caller can show progress meanwhile
 *   (`PlannerProgress`). The SDK's 10-minute request timeout stays, named
 *   here as a transport safety bound (`PLANNER_TRANSPORT_TIMEOUT_MS`) so a
 *   dead connection cannot hold a worker forever; it ends as `provider_error`.
 * - One attempt per call (`maxRetries: 0`): the SDK never retries on its own,
 *   so every paid call is one the person chose (Try again) and is recorded.
 * - A failure comes back as a reason, never as a throw; the provider's own
 *   error can name a key or an endpoint, so it goes to the log as its class and
 *   status only. A call that fails mid-stream still reports the tokens the
 *   stream had counted, so the spend on the decision row stays whole.
 *
 * The client is injected in tests; no test ever calls a real model.
 */

import Anthropic from "@anthropic-ai/sdk";
import { studioProviderBillingRefusal } from "@/agent/provider-auth/studio-provider-billing.ts";
import { createLogger } from "@/shared/logger.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import {
  PLANNER_CALL_CANCELLED,
  type PlannerCallEnd,
  type PlannerFailureReason,
  type PlannerUsage,
} from "../domain/decision.ts";
import type { PlannerPrompt } from "./planner-prompt.ts";
import { PLANNER_REPLY_SCHEMA, type PlannerReply, parsePlannerReply } from "./planner-reply.ts";

/** The planner's model, for every customer. */
export const PLANNER_MODEL = "claude-haiku-5-5";
/** Room for the plan itself; thinking comes on top of it. */
const REPLY_TOKENS = 4_000;
/** What adaptive thinking may spend before the plan. */
const ADAPTIVE_THINKING_TOKENS = 16_000;
/** The SDK's own default, kept explicit: a transport safety bound for a dead connection, not a product deadline. */
export const PLANNER_TRANSPORT_TIMEOUT_MS = 600_000;
/** No silent retries: a retry is the person's choice, and each call is recorded. */
export const PLANNER_MAX_RETRIES = 0;

const log = createLogger("planner");

/** What the person can watch while the planner works. */
export type PlannerProgress =
  /** A piece of the model's summarized thinking, in order. */
  | { type: "thinking"; text: string }
  /** The model finished thinking and started writing the plan. */
  | { type: "writing" };
export type PlannerProgressListener = (event: PlannerProgress) => void;

/** The slice of the SDK's message stream the adapter reads. */
export interface PlannerMessageStream extends AsyncIterable<Anthropic.MessageStreamEvent> {
  finalMessage: () => Promise<Anthropic.Message>;
  /** The message as streamed so far, usage included; read when the stream fails part-way. */
  readonly currentMessage?: Anthropic.Message | undefined;
}

/** The slice of the SDK client the adapter uses. */
export interface PlannerModelClient {
  messages: {
    stream: (params: Anthropic.MessageStreamParams, options?: { signal?: AbortSignal }) => PlannerMessageStream;
  };
}

export type PlannerModelOutcome =
  | { ok: true; reply: PlannerReply; usage: PlannerUsage | null }
  | { ok: false; reason: PlannerCallEnd; usage: PlannerUsage | null };

export interface PlannerModel {
  readonly model: string;
  /** Aborting `signal` stops the call: it ends `cancelled`, with the tokens it had used. */
  ask: (
    prompt: PlannerPrompt,
    onProgress?: PlannerProgressListener,
    signal?: AbortSignal,
  ) => Promise<PlannerModelOutcome>;
}

export interface AnthropicPlannerModelOptions {
  /** Injected in tests; the default is the worker's own Anthropic client. */
  client?: PlannerModelClient;
}

let sharedClient: { key: string | undefined; client: PlannerModelClient } | null = null;

/**
 * One SDK client for every planner call, so its connections are reused. Built with Studio's key
 * from the accessor (env first, then a key saved in Settings → Models) and rebuilt when that key
 * changes; the SDK never reads the environment on its own. Throws without a key.
 */
function defaultClient(): PlannerModelClient {
  const key = serverProviderKey("anthropic");
  if (!sharedClient || sharedClient.key !== key) {
    sharedClient = {
      key,
      client: new Anthropic({
        apiKey: key ?? null,
        maxRetries: PLANNER_MAX_RETRIES,
        timeout: PLANNER_TRANSPORT_TIMEOUT_MS,
      }) as unknown as PlannerModelClient,
    };
  }
  return sharedClient.client;
}

/** The planner's request: Haiku 5.5, adaptive thinking shown summarized, structured output. */
export function plannerRequest(prompt: PlannerPrompt): Anthropic.MessageStreamParams {
  return {
    model: PLANNER_MODEL,
    max_tokens: REPLY_TOKENS + ADAPTIVE_THINKING_TOKENS,
    thinking: { type: "adaptive", display: "summarized" },
    output_config: { format: { type: "json_schema", schema: PLANNER_REPLY_SCHEMA } },
    // The fixed system prompt (guides included, ~2.2k tokens) is the cached prefix: over Haiku 5.5's
    // 512-token minimum, and byte-identical for every request (nothing per request is written into it).
    system: [{ type: "text", text: prompt.system, cache_control: { type: "ephemeral" } }],
    messages: [{ role: "user", content: prompt.user }],
  };
}

function usageOf(message: Anthropic.Message): PlannerUsage | null {
  const usage = message.usage;
  if (!usage) return null;
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    ...(typeof usage.cache_creation_input_tokens === "number"
      ? { cacheCreationInputTokens: usage.cache_creation_input_tokens }
      : {}),
    ...(typeof usage.cache_read_input_tokens === "number"
      ? { cacheReadInputTokens: usage.cache_read_input_tokens }
      : {}),
  };
}

/** A listener that throws never stops the planning it watches. */
function safeListener(onProgress: PlannerProgressListener | undefined): PlannerProgressListener {
  return (event) => {
    try {
      onProgress?.(event);
    } catch (error) {
      log.warn("planner progress listener failed", { error_kind: error instanceof Error ? error.name : typeof error });
    }
  };
}

/** Why a call that threw failed, with the provider's text kept out of every log line but the billing alert. */
function failureOf(model: string, error: unknown): PlannerFailureReason {
  const kind = error instanceof Error ? error.constructor.name : typeof error;
  const status = error instanceof Anthropic.APIError ? error.status : undefined;
  // Studio's own account running out is an outage, not this person's error:
  // the shared classifier logs it at error level and files the Sentry issue.
  if (
    error instanceof Anthropic.APIError &&
    studioProviderBillingRefusal(undefined, error.message, { provider: "claude", model, session_id: null })
  ) {
    return "no_credit";
  }
  log.warn("planner call failed", { model, error_kind: kind, status });
  return "provider_error";
}

async function streamReply(stream: PlannerMessageStream, notify: PlannerProgressListener): Promise<Anthropic.Message> {
  for await (const event of stream) {
    if (event.type === "content_block_delta" && event.delta.type === "thinking_delta") {
      notify({ type: "thinking", text: event.delta.thinking });
    } else if (event.type === "content_block_start" && event.content_block.type === "text") {
      notify({ type: "writing" });
    }
  }
  return stream.finalMessage();
}

export function createAnthropicPlannerModel(options: AnthropicPlannerModelOptions = {}): PlannerModel {
  const model = PLANNER_MODEL;

  async function ask(
    prompt: PlannerPrompt,
    onProgress?: PlannerProgressListener,
    signal?: AbortSignal,
  ): Promise<PlannerModelOutcome> {
    let message: Anthropic.Message;
    let stream: PlannerMessageStream | null = null;
    try {
      // Inside the guard: a client that cannot be built (no key) is a failure
      // the person sees, never a 500.
      const client = options.client ?? defaultClient();
      if (signal?.aborted) return { ok: false, reason: PLANNER_CALL_CANCELLED, usage: null };
      stream = client.messages.stream(plannerRequest(prompt), signal ? { signal } : {});
      message = await streamReply(stream, safeListener(onProgress));
    } catch (error) {
      // Tokens Anthropic counted before the failure (or the cancellation) are still Awesomic's spend.
      const partial = stream?.currentMessage;
      const usage = partial ? usageOf(partial) : null;
      if (signal?.aborted) {
        log.info("planner call cancelled", { model });
        return { ok: false, reason: PLANNER_CALL_CANCELLED, usage };
      }
      return { ok: false, reason: failureOf(model, error), usage };
    }
    const usage = usageOf(message);
    if (message.stop_reason !== "end_turn") {
      log.warn("planner reply incomplete", { model, stop_reason: message.stop_reason });
      return { ok: false, reason: "unusable_reply", usage };
    }
    const text = message.content
      .filter((block): block is Anthropic.TextBlock => block.type === "text")
      .map((block) => block.text)
      .join("");
    const parsed = parsePlannerReply(text);
    if (!parsed.ok) {
      log.warn("planner reply refused", { model, error: parsed.error });
      return { ok: false, reason: "unusable_reply", usage };
    }
    return { ok: true, reply: parsed.reply, usage };
  }

  return { model, ask };
}
