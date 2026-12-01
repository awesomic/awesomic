import Anthropic from "@anthropic-ai/sdk";
import { resolveRates } from "@/monitoring/pricing-table.ts";
import { isValidUUID } from "@/shared/validation.ts";
import { MEMORY_CATEGORIES } from "./memory-parser.ts";
import {
  MEMORY_REFRESH_MODEL,
  MEMORY_REFRESH_OUTPUT_RESERVE_BYTES,
  MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
  MEMORY_REFRESH_PROVIDER,
} from "./memory-refresh-request.ts";
import {
  createEnforcedMemoryRefreshDistiller,
  MEMORY_REFRESH_PER_RUN_CAP_USD,
  MemoryRefreshDistillationError,
  type MemoryRefreshDistillationResult,
  type MemoryRefreshDistiller,
} from "./memory-refresh-service.ts";

/** One refresh is a single short extraction call; a stalled request must not hold the daemon. */
const REFRESH_REQUEST_TIMEOUT_MS = 60_000;

export class MemoryRefreshProviderError extends Error {
  override readonly name = "MemoryRefreshProviderError";
}

export interface MemoryRefreshMessagesClient {
  messages: {
    create(
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal; timeout?: number },
    ): Promise<Anthropic.Message>;
  };
}

function fail(code: string): never {
  throw new MemoryRefreshProviderError(code);
}

const CATEGORY_SCHEMA = { type: "string", enum: [...MEMORY_CATEGORIES] };
// Structured outputs reject `minimum`; the parser enforces revision >= 1.
const REVISION_SCHEMA = { type: "integer" };

/** Mirrors `parseMemoryRefreshOutput`, which stays the authority on what is accepted. */
export const MEMORY_REFRESH_OUTPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["operations"],
  properties: {
    operations: {
      type: "array",
      items: {
        anyOf: [
          {
            type: "object",
            additionalProperties: false,
            required: ["op", "category", "content"],
            properties: { op: { const: "add" }, category: CATEGORY_SCHEMA, content: { type: "string" } },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["op", "target", "expected_revision", "category", "content"],
            properties: {
              op: { const: "update" },
              target: { type: "string" },
              expected_revision: REVISION_SCHEMA,
              category: CATEGORY_SCHEMA,
              content: { type: "string" },
            },
          },
          {
            type: "object",
            additionalProperties: false,
            required: ["op", "target", "expected_revision", "reason"],
            properties: {
              op: { const: "remove" },
              target: { type: "string" },
              expected_revision: REVISION_SCHEMA,
              reason: { type: "string" },
            },
          },
        ],
      },
    },
  },
} as const;

function usageCostUsd(usage: Anthropic.Usage): number {
  const resolved = resolveRates(MEMORY_REFRESH_MODEL);
  if (resolved.matched !== "exact") fail("memory_refresh_pricing_unavailable");
  const { inputPerMTok, outputPerMTok } = resolved.rates;
  const cacheReadRate = resolved.rates.cachedInputPerMTok ?? inputPerMTok * 0.1;
  const cacheWriteRate = resolved.rates.cacheWriteInputPerMTok ?? inputPerMTok * 1.25;
  const microDollars =
    usage.input_tokens * inputPerMTok +
    usage.output_tokens * outputPerMTok +
    (usage.cache_creation_input_tokens ?? 0) * cacheWriteRate +
    (usage.cache_read_input_tokens ?? 0) * cacheReadRate;
  return Math.ceil(microDollars) / 1_000_000;
}

/** Daily refresh as one direct Haiku call from the worker: no sandbox, no tools, JSON-only output. */
export function createAnthropicMemoryRefreshProvider(input: {
  apiKey?: string;
  client?: MemoryRefreshMessagesClient;
}): MemoryRefreshDistiller {
  if (!input.client && !input.apiKey) fail("memory_refresh_provider_dependencies_invalid");
  const client: MemoryRefreshMessagesClient = input.client ?? new Anthropic({ apiKey: input.apiKey });

  return createEnforcedMemoryRefreshDistiller({
    route: { provider: MEMORY_REFRESH_PROVIDER, model: MEMORY_REFRESH_MODEL },
    async distill(request) {
      if (
        request.provider !== MEMORY_REFRESH_PROVIDER ||
        request.model !== MEMORY_REFRESH_MODEL ||
        !Number.isFinite(request.maxCostUsd) ||
        request.maxCostUsd <= 0 ||
        request.maxCostUsd > MEMORY_REFRESH_PER_RUN_CAP_USD ||
        !Number.isInteger(request.maxOutputTokens) ||
        request.maxOutputTokens <= 0 ||
        request.maxOutputTokens > MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS ||
        !isValidUUID(request.refreshRunId) ||
        !isValidUUID(request.refreshAttemptId)
      )
        fail("memory_refresh_invocation_invalid");
      if (request.abortSignal.aborted) fail("memory_refresh_shutdown");

      const response = await client.messages.create(
        {
          model: MEMORY_REFRESH_MODEL,
          max_tokens: request.maxOutputTokens,
          // Extraction needs no reasoning; disabled thinking keeps every output token in the JSON budget.
          thinking: { type: "disabled" },
          output_config: { effort: "low", format: { type: "json_schema", schema: MEMORY_REFRESH_OUTPUT_SCHEMA } },
          messages: [{ role: "user", content: request.request }],
        },
        { signal: request.abortSignal, timeout: REFRESH_REQUEST_TIMEOUT_MS },
      );

      const observed: MemoryRefreshDistillationResult = {
        output: null,
        acceptedProvider: MEMORY_REFRESH_PROVIDER,
        acceptedModel: MEMORY_REFRESH_MODEL,
        inputTokens:
          response.usage.input_tokens +
          (response.usage.cache_creation_input_tokens ?? 0) +
          (response.usage.cache_read_input_tokens ?? 0),
        outputTokens: response.usage.output_tokens,
        costUsd: usageCostUsd(response.usage),
      };
      const failObserved = (code: string): never => {
        throw new MemoryRefreshDistillationError(code, observed);
      };
      if (response.stop_reason !== "end_turn") failObserved("memory_refresh_completion_incomplete");
      const outputText = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === "text")
        .map((block) => block.text)
        .join("");
      if (Buffer.byteLength(outputText) > MEMORY_REFRESH_OUTPUT_RESERVE_BYTES)
        failObserved("memory_refresh_output_exceeded");
      if (observed.costUsd > request.maxCostUsd) failObserved("memory_refresh_cost_exceeded");
      try {
        return { ...observed, output: JSON.parse(outputText) };
      } catch {
        return failObserved("memory_refresh_output_invalid");
      }
    },
  });
}
