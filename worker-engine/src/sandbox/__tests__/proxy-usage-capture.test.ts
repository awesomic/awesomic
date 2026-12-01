import { describe, expect, test } from "bun:test";
import {
  createUsageScanner,
  USAGE_SCAN_HEAD_BYTES,
  USAGE_SCAN_TAIL_BYTES,
  wrapResponseWithUsageCapture,
} from "../proxy/usage-capture.ts";

const enc = new TextEncoder();

function scanAll(provider: "openai" | "anthropic" | "openrouter", contentType: string, body: string, chunkSize = 7) {
  const scanner = createUsageScanner(provider, contentType);
  const bytes = enc.encode(body);
  for (let i = 0; i < bytes.length; i += chunkSize) {
    scanner.observe(bytes.subarray(i, i + chunkSize));
  }
  return scanner.finalize();
}

const SSE = "text/event-stream; charset=utf-8";
const JSON_CT = "application/json";

describe("anthropic parsing", () => {
  test("non-stream message JSON yields full usage incl. cache tokens", () => {
    const body = JSON.stringify({
      id: "msg_1",
      model: "claude-fable-5",
      content: [{ type: "text", text: "hi" }],
      usage: {
        input_tokens: 11,
        output_tokens: 42,
        cache_creation_input_tokens: 100,
        cache_read_input_tokens: 2000,
      },
    });
    expect(scanAll("anthropic", JSON_CT, body)).toEqual({
      model: "claude-fable-5",
      inputTokens: 11,
      outputTokens: 42,
      cacheCreationInputTokens: 100,
      cacheReadInputTokens: 2000,
      providerCostUsd: undefined,
    });
  });

  test("SSE stream merges message_start input usage with final message_delta output", () => {
    const body = [
      `event: message_start`,
      `data: ${JSON.stringify({ type: "message_start", message: { model: "claude-fable-5", usage: { input_tokens: 7, output_tokens: 1, cache_creation_input_tokens: 3, cache_read_input_tokens: 9 } } })}`,
      ``,
      `event: content_block_delta`,
      `data: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hello" } })}`,
      ``,
      `event: message_delta`,
      `data: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 55 } })}`,
      ``,
    ].join("\n");
    expect(scanAll("anthropic", SSE, body)).toEqual({
      model: "claude-fable-5",
      inputTokens: 7,
      outputTokens: 55,
      cacheCreationInputTokens: 3,
      cacheReadInputTokens: 9,
      providerCostUsd: undefined,
    });
  });
});

describe("openai parsing", () => {
  test("non-stream chat completion maps cached prompt tokens to cache reads", () => {
    const body = JSON.stringify({
      id: "chatcmpl-1",
      model: "gpt-5.5",
      choices: [{ message: { content: "hi" } }],
      usage: {
        prompt_tokens: 120,
        completion_tokens: 30,
        prompt_tokens_details: { cached_tokens: 100 },
      },
    });
    expect(scanAll("openai", JSON_CT, body)).toEqual({
      model: "gpt-5.5",
      inputTokens: 20,
      outputTokens: 30,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 100,
      providerCostUsd: undefined,
    });
  });

  test("chat stream with stream_options.include_usage records the final usage chunk", () => {
    const chunks = [
      { id: "c", model: "gpt-5.5", choices: [{ delta: { content: "h" } }] },
      { id: "c", model: "gpt-5.5", choices: [{ delta: { content: "i" } }] },
      { id: "c", model: "gpt-5.5", choices: [], usage: { prompt_tokens: 8, completion_tokens: 4 } },
    ];
    const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
    expect(scanAll("openai", SSE, body)).toEqual({
      model: "gpt-5.5",
      inputTokens: 8,
      outputTokens: 4,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      providerCostUsd: undefined,
    });
  });

  test("chat stream WITHOUT include_usage records nothing (no $0 row pollution)", () => {
    const chunks = [
      { id: "c", model: "gpt-5.5", choices: [{ delta: { content: "h" } }] },
      { id: "c", model: "gpt-5.5", choices: [{ delta: {}, finish_reason: "stop" }] },
    ];
    const body = `${chunks.map((c) => `data: ${JSON.stringify(c)}`).join("\n\n")}\n\ndata: [DONE]\n\n`;
    expect(scanAll("openai", SSE, body)).toBeNull();
  });

  test("responses API SSE records usage from response.completed", () => {
    const body = [
      `event: response.output_text.delta`,
      `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "hey" })}`,
      ``,
      `event: response.completed`,
      `data: ${JSON.stringify({ type: "response.completed", response: { model: "gpt-5.5-codex", usage: { input_tokens: 15, output_tokens: 6, input_tokens_details: { cached_tokens: 10 } } } })}`,
      ``,
    ].join("\n");
    expect(scanAll("openai", SSE, body)).toEqual({
      model: "gpt-5.5-codex",
      inputTokens: 5,
      outputTokens: 6,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 10,
      providerCostUsd: undefined,
    });
  });
});

describe("openrouter parsing", () => {
  test("non-stream chat completion surfaces provider-reported usage.cost", () => {
    const body = JSON.stringify({
      id: "gen-1",
      model: "z-ai/glm-5.2",
      choices: [{ message: { content: "hi" } }],
      usage: { prompt_tokens: 50, completion_tokens: 9, cost: 0.00123 },
    });
    expect(scanAll("openrouter", JSON_CT, body)).toEqual({
      model: "z-ai/glm-5.2",
      inputTokens: 50,
      outputTokens: 9,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      providerCostUsd: 0.00123,
    });
  });

  test("multi-MB base64 imagegen response still yields usage via the tail buffer (NB1)", () => {
    const bigImage = "iVBORw0KGgo".repeat(400_000); // ~4.4MB, dwarfs head+tail caps
    const body = JSON.stringify({
      id: "gen-img",
      model: "google/gemini-3-pro-image",
      choices: [{ message: { images: [{ image_url: { url: `data:image/png;base64,${bigImage}` } }] } }],
      usage: { prompt_tokens: 300, completion_tokens: 1, cost: 0.005 },
    });
    expect(body.length).toBeGreaterThan(USAGE_SCAN_HEAD_BYTES + USAGE_SCAN_TAIL_BYTES);
    const observed = scanAll("openrouter", JSON_CT, body, 64 * 1024);
    expect(observed).toEqual({
      model: "google/gemini-3-pro-image",
      inputTokens: 300,
      outputTokens: 1,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
      providerCostUsd: 0.005,
    });
  });

  test("oversize body with usage nowhere in head or tail records nothing", () => {
    const filler = "x".repeat(USAGE_SCAN_HEAD_BYTES + USAGE_SCAN_TAIL_BYTES + 50_000);
    const body = `{"model":"z-ai/glm-5.2","data":"${filler}"}`;
    expect(scanAll("openrouter", JSON_CT, body, 64 * 1024)).toBeNull();
  });
});

describe("wrapResponseWithUsageCapture", () => {
  test("passthrough bytes are identical and usage is delivered after the stream drains", async () => {
    const body = JSON.stringify({
      model: "claude-fable-5",
      usage: { input_tokens: 3, output_tokens: 5 },
    });
    const upstream = new Response(body, { status: 200, headers: { "content-type": JSON_CT, "x-custom": "kept" } });
    let captured: unknown = null;
    const wrapped = wrapResponseWithUsageCapture(upstream, "anthropic", (usage) => {
      captured = usage;
    });
    expect(wrapped.status).toBe(200);
    expect(wrapped.headers.get("x-custom")).toBe("kept");
    expect(await wrapped.text()).toBe(body);
    await Bun.sleep(1);
    expect(captured).toMatchObject({ model: "claude-fable-5", inputTokens: 3, outputTokens: 5 });
  });

  test("null body (204/HEAD) passes through untouched with no capture", async () => {
    const upstream = new Response(null, { status: 204 });
    let calls = 0;
    const wrapped = wrapResponseWithUsageCapture(upstream, "openai", () => {
      calls++;
    });
    expect(wrapped.status).toBe(204);
    expect(wrapped.body).toBeNull();
    await Bun.sleep(1);
    expect(calls).toBe(0);
  });

  test("non-2xx upstream is never captured", async () => {
    const upstream = new Response(JSON.stringify({ error: { message: "overloaded" } }), {
      status: 529,
      headers: { "content-type": JSON_CT },
    });
    let calls = 0;
    const wrapped = wrapResponseWithUsageCapture(upstream, "anthropic", () => {
      calls++;
    });
    expect(await wrapped.text()).toContain("overloaded");
    await Bun.sleep(1);
    expect(calls).toBe(0);
  });

  test("a throwing onUsage callback never breaks the passthrough body", async () => {
    const body = JSON.stringify({ model: "gpt-5.5", usage: { prompt_tokens: 1, completion_tokens: 1 } });
    const upstream = new Response(body, { status: 200, headers: { "content-type": JSON_CT } });
    const wrapped = wrapResponseWithUsageCapture(upstream, "openai", () => {
      throw new Error("recorder exploded");
    });
    expect(await wrapped.text()).toBe(body);
  });

  test("responses with no usage never invoke the callback", async () => {
    const upstream = new Response(JSON.stringify({ data: [{ id: "gpt-5.5" }] }), {
      status: 200,
      headers: { "content-type": JSON_CT },
    });
    let calls = 0;
    const wrapped = wrapResponseWithUsageCapture(upstream, "openai", () => {
      calls++;
    });
    await wrapped.text();
    await Bun.sleep(1);
    expect(calls).toBe(0);
  });
});
