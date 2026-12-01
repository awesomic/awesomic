import { describe, expect, test } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import {
  createAnthropicMemoryRefreshProvider,
  MEMORY_REFRESH_OUTPUT_SCHEMA,
  type MemoryRefreshMessagesClient,
} from "../memory-refresh-provider.ts";
import {
  MEMORY_REFRESH_MODEL,
  MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
  MEMORY_REFRESH_PROVIDER,
  parseMemoryRefreshOutput,
} from "../memory-refresh-request.ts";
import { MEMORY_REFRESH_PER_RUN_CAP_USD, MemoryRefreshDistillationError } from "../memory-refresh-service.ts";

const RUN_ID = "11111111-1111-4111-8111-111111111111";
const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";

function message(overrides: Partial<Anthropic.Message> = {}, text = '{"operations":[]}'): Anthropic.Message {
  return {
    id: "msg_test",
    type: "message",
    role: "assistant",
    model: MEMORY_REFRESH_MODEL,
    content: [{ type: "text", text, citations: null }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: {
      input_tokens: 1_000,
      output_tokens: 80,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    } as Anthropic.Usage,
    ...overrides,
  } as Anthropic.Message;
}

function harness(response: Anthropic.Message | Error) {
  const calls: { body: Anthropic.MessageCreateParamsNonStreaming; options?: { signal?: AbortSignal } }[] = [];
  const client: MemoryRefreshMessagesClient = {
    messages: {
      async create(body, options) {
        calls.push({ body, options });
        if (response instanceof Error) throw response;
        return response;
      },
    },
  };
  return { calls, distiller: createAnthropicMemoryRefreshProvider({ client }) };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    request: "<eligible_user_messages>[]</eligible_user_messages>",
    provider: MEMORY_REFRESH_PROVIDER,
    model: MEMORY_REFRESH_MODEL,
    maxCostUsd: MEMORY_REFRESH_PER_RUN_CAP_USD,
    maxOutputTokens: MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS,
    refreshRunId: RUN_ID,
    refreshAttemptId: ATTEMPT_ID,
    abortSignal: new AbortController().signal,
    ...overrides,
  } as Parameters<ReturnType<typeof createAnthropicMemoryRefreshProvider>["distill"]>[0];
}

describe("Anthropic Memory refresh provider", () => {
  test("sends one thinking-off structured-output Haiku call and reports priced usage", async () => {
    const { calls, distiller } = harness(
      message({}, '{"operations":[{"op":"add","category":"preferences","content":"Likes dark themes"}]}'),
    );
    const result = await distiller.distill(request());

    expect(distiller.route).toEqual({ provider: "anthropic", model: "claude-haiku-5-5" });
    expect(calls).toHaveLength(1);
    const body = calls[0]?.body;
    expect(body?.model).toBe("claude-haiku-5-5");
    expect(body?.max_tokens).toBe(MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS);
    expect(body?.thinking).toEqual({ type: "disabled" });
    expect(body?.output_config?.format?.type).toBe("json_schema");
    expect(body?.messages).toEqual([{ role: "user", content: request().request }]);
    expect(calls[0]?.options?.signal).toBeDefined();

    expect(result.acceptedProvider).toBe("anthropic");
    expect(result.acceptedModel).toBe("claude-haiku-5-5");
    expect(result.inputTokens).toBe(1_000);
    expect(result.outputTokens).toBe(80);
    // $0.10/M input + $0.50/M output.
    expect(result.costUsd).toBeCloseTo(0.00014, 8);
    expect(parseMemoryRefreshOutput(result.output)).toEqual([
      { op: "add", category: "preferences", content: "Likes dark themes" },
    ]);
  });

  test("counts cached input toward the reservation check", async () => {
    const { distiller } = harness(
      message({
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation_input_tokens: 20,
          cache_read_input_tokens: 30,
        } as Anthropic.Usage,
      }),
    );
    expect((await distiller.distill(request())).inputTokens).toBe(60);
  });

  test("keeps observed usage on every failure after the call so spend settles at the real cost", async () => {
    for (const [response, code] of [
      [message({ stop_reason: "max_tokens" }), "memory_refresh_completion_incomplete"],
      [message({ stop_reason: "refusal" }), "memory_refresh_completion_incomplete"],
      [message({}, "not json"), "memory_refresh_output_invalid"],
      [
        message({ usage: { input_tokens: 1_000_000, output_tokens: 0 } as Anthropic.Usage }),
        "memory_refresh_cost_exceeded",
      ],
    ] as const) {
      const { distiller } = harness(response);
      const error = await distiller.distill(request()).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(MemoryRefreshDistillationError);
      expect((error as Error).message).toBe(code);
      expect((error as MemoryRefreshDistillationError).observedResult.acceptedModel).toBe("claude-haiku-5-5");
    }
  });

  test("rejects an invocation outside the pinned route, caps, or ids before calling the API", async () => {
    for (const overrides of [
      { model: "cursor/gemini-3.7-flash-high" },
      { maxCostUsd: MEMORY_REFRESH_PER_RUN_CAP_USD + 0.01 },
      { maxOutputTokens: MEMORY_REFRESH_OUTPUT_RESERVE_TOKENS + 1 },
      { refreshRunId: "not-a-uuid" },
    ]) {
      const { calls, distiller } = harness(message());
      await expect(distiller.distill(request(overrides))).rejects.toThrow("memory_refresh_invocation_invalid");
      expect(calls).toHaveLength(0);
    }
    const aborted = new AbortController();
    aborted.abort();
    const { calls, distiller } = harness(message());
    await expect(distiller.distill(request({ abortSignal: aborted.signal }))).rejects.toThrow(
      "memory_refresh_shutdown",
    );
    expect(calls).toHaveLength(0);
  });

  test("surfaces API errors without inventing usage", async () => {
    const { distiller } = harness(new Error("overloaded"));
    const error = await distiller.distill(request()).catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(MemoryRefreshDistillationError);
    expect((error as Error).message).toBe("overloaded");
  });

  test("uses only schema keywords structured outputs accept", () => {
    // The API answered 400 "For 'integer' type, property 'minimum' is not supported" (2026-10-13).
    expect(JSON.stringify(MEMORY_REFRESH_OUTPUT_SCHEMA)).not.toMatch(
      /"(minimum|maximum|minLength|maxLength|minItems|maxItems)"/,
    );
  });

  test("requires a key or a client", () => {
    expect(() => createAnthropicMemoryRefreshProvider({})).toThrow("memory_refresh_provider_dependencies_invalid");
  });
});
