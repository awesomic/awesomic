import { describe, expect, test } from "bun:test";
import { OPENCODE_GLM_5_3_MODEL_ID, OPENCODE_KIMI_K3_MODEL_ID } from "@/agent/model-ids.ts";
import { RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER } from "@/runtime/runtime-wire.ts";
import { handleOpenRouterLlmProxy, type ProxyDeps } from "../handler.ts";
import { OPENROUTER_LLM_MAX_REQUEST_BYTES } from "../openrouter-llm-request.ts";
import type { RecordSandboxLlmUsage, SandboxLlmUsageContext } from "../sandbox-llm-usage-recorder.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";
import type { ObservedLlmUsage } from "../usage-capture.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee02";
const TURN_ID = "11111111-2222-4333-8444-555555555556";
const CHAT_PATH = "https://worker.example.com/proxy/llm-openrouter/api/v1/chat/completions";

function request(token: string, body: Record<string, unknown>, signal?: AbortSignal): Request {
  return new Request(CHAT_PATH, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

function recorderStub() {
  const rows: Array<{ ctx: SandboxLlmUsageContext; provider: string; usage: ObservedLlmUsage }> = [];
  const record: RecordSandboxLlmUsage = (ctx, provider, usage) => rows.push({ ctx, provider, usage });
  return { rows, record };
}

function deps(overrides: Partial<ProxyDeps>): ProxyDeps {
  return {
    upstreamFetch: async () => new Response("{}", { headers: { "content-type": "application/json" } }),
    getApiKey: () => "host-openrouter-key",
    admitSandboxLlmRequest: async () => true,
    ...overrides,
  };
}

function openRouterToken(name: string): string {
  return issueSandboxToken(name, SESSION_ID, RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER, TURN_ID);
}

describe("OpenRouter LLM broker model boundary", () => {
  test("forwards every model a legitimate OpenCode turn, fusion child or title call can send", async () => {
    // Fusion children select from the same OpenCode catalog rows; OpenCode's
    // title call uses `small_model`, which sandbox-env pins to the turn model.
    const supported = [OPENCODE_GLM_5_3_MODEL_ID, "z-ai/glm-5.2", OPENCODE_KIMI_K3_MODEL_ID];
    const forwarded: string[] = [];
    const token = openRouterToken("sbx-or-catalog");
    try {
      for (const model of supported) {
        const response = await handleOpenRouterLlmProxy(
          request(token, { model, messages: [], stream: true }),
          deps({
            upstreamFetch: async (req) => {
              forwarded.push(((await req.json()) as { model: string }).model);
              return new Response("{}", { headers: { "content-type": "application/json" } });
            },
          }),
        );
        expect(response.status).toBe(200);
      }
      expect(forwarded).toEqual(supported);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("rejects a model outside Studio's OpenCode catalog before any upstream spend", async () => {
    const token = openRouterToken("sbx-or-offcatalog");
    let upstreamCalls = 0;
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, { model: "openai/o1-pro", messages: [{ role: "user", content: "hi" }] }),
        deps({
          upstreamFetch: async () => {
            upstreamCalls++;
            return new Response("{}");
          },
        }),
      );
      expect(response.status).toBe(403);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("rejects OpenRouter fallback routing that could reach another model", async () => {
    const token = openRouterToken("sbx-or-fallback");
    let upstreamCalls = 0;
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, {
          model: OPENCODE_GLM_5_3_MODEL_ID,
          models: [OPENCODE_GLM_5_3_MODEL_ID, "anthropic/claude-opus-5"],
          messages: [],
        }),
        deps({
          upstreamFetch: async () => {
            upstreamCalls++;
            return new Response("{}");
          },
        }),
      );
      expect(response.status).toBe(403);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("rejects a body without a model and a non-JSON body", async () => {
    const token = openRouterToken("sbx-or-nomodel");
    try {
      const missing = await handleOpenRouterLlmProxy(request(token, { messages: [] }), deps({}));
      expect(missing.status).toBe(403);
      const malformed = await handleOpenRouterLlmProxy(
        new Request(CHAT_PATH, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: "not json",
        }),
        deps({}),
      );
      expect(malformed.status).toBe(400);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("refuses an oversized body by declared length and by streamed bytes, before any upstream call", async () => {
    const token = openRouterToken("sbx-or-oversize");
    let upstreamCalls = 0;
    const upstream = deps({
      upstreamFetch: async () => {
        upstreamCalls++;
        return new Response("{}");
      },
    });
    try {
      const declared = await handleOpenRouterLlmProxy(
        new Request(CHAT_PATH, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "Content-Length": String(OPENROUTER_LLM_MAX_REQUEST_BYTES + 1),
          },
          body: "{}",
        }),
        upstream,
      );
      expect(declared.status).toBe(413);

      // No Content-Length: the cap must hold while the body streams in.
      const chunk = new Uint8Array(1024 * 1024).fill(0x20);
      let sent = 0;
      const streamed = await handleOpenRouterLlmProxy(
        new Request(CHAT_PATH, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent > OPENROUTER_LLM_MAX_REQUEST_BYTES * 2) return controller.close();
              sent += chunk.byteLength;
              controller.enqueue(chunk);
            },
          }),
          duplex: "half",
        } as RequestInit),
        upstream,
      );
      expect(streamed.status).toBe(413);
      expect(sent).toBeLessThanOrEqual(OPENROUTER_LLM_MAX_REQUEST_BYTES + 2 * chunk.byteLength);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("the bodyless model list still passes through", async () => {
    const token = openRouterToken("sbx-or-models");
    try {
      const response = await handleOpenRouterLlmProxy(
        new Request("https://worker.example.com/proxy/llm-openrouter/api/v1/models", {
          headers: { Authorization: `Bearer ${token}` },
        }),
        deps({ upstreamFetch: async () => Response.json({ data: [] }) }),
      );
      expect(response.status).toBe(200);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("forwards a catalog model and always asks OpenRouter for usage accounting", async () => {
    const token = openRouterToken("sbx-or-usage-include");
    let forwarded: Record<string, unknown> | null = null;
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, { model: OPENCODE_KIMI_K3_MODEL_ID, messages: [], usage: { include: false } }),
        deps({
          upstreamFetch: async (req) => {
            forwarded = (await req.json()) as Record<string, unknown>;
            return new Response("{}", { headers: { "content-type": "application/json" } });
          },
        }),
      );
      expect(response.status).toBe(200);
      expect(forwarded).toMatchObject({ model: OPENCODE_KIMI_K3_MODEL_ID, usage: { include: true } });
    } finally {
      await revokeSandboxToken(token);
    }
  });
});

describe("OpenRouter LLM broker sbx_ usage capture", () => {
  test("a non-streamed completion produces an attributed floor row with OpenRouter's cost", async () => {
    const token = openRouterToken("sbx-or-json");
    const { rows, record } = recorderStub();
    const body = JSON.stringify({
      id: "gen-1",
      model: OPENCODE_GLM_5_3_MODEL_ID,
      choices: [{ message: { role: "assistant", content: "ok" } }],
      usage: {
        prompt_tokens: 1200,
        prompt_tokens_details: { cached_tokens: 200 },
        completion_tokens: 300,
        cost: 0.0042,
      },
    });
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, { model: OPENCODE_GLM_5_3_MODEL_ID, messages: [] }),
        deps({
          upstreamFetch: async () => new Response(body, { headers: { "content-type": "application/json" } }),
          recordSandboxLlmUsage: record,
        }),
      );
      expect(await response.text()).toBe(body);
      await Bun.sleep(5);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "openrouter",
        ctx: { sandboxName: "sbx-or-json", sessionId: SESSION_ID, turnScope: TURN_ID },
        usage: {
          model: OPENCODE_GLM_5_3_MODEL_ID,
          inputTokens: 1000,
          cacheReadInputTokens: 200,
          outputTokens: 300,
          providerCostUsd: 0.0042,
        },
      });
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("a streamed completion produces one floor row from the final usage chunk", async () => {
    const token = openRouterToken("sbx-or-sse");
    const { rows, record } = recorderStub();
    const sse =
      `data: ${JSON.stringify({ id: "gen-2", model: OPENCODE_KIMI_K3_MODEL_ID, choices: [{ delta: { content: "o" } }] })}\n\n` +
      `data: ${JSON.stringify({
        id: "gen-2",
        model: OPENCODE_KIMI_K3_MODEL_ID,
        choices: [],
        usage: { prompt_tokens: 500, completion_tokens: 80, cost: 0.0027 },
      })}\n\ndata: [DONE]\n\n`;
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, { model: OPENCODE_KIMI_K3_MODEL_ID, messages: [], stream: true }),
        deps({
          upstreamFetch: async () => new Response(sse, { headers: { "content-type": "text/event-stream" } }),
          recordSandboxLlmUsage: record,
        }),
      );
      await response.text();
      await Bun.sleep(5);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "openrouter",
        usage: { model: OPENCODE_KIMI_K3_MODEL_ID, inputTokens: 500, outputTokens: 80, providerCostUsd: 0.0027 },
      });
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("the host OpenCode lane, scoped to the provider's own session id, writes no sandbox row", async () => {
    const token = issueSandboxToken("opencode-host-lane", "ses_provider", RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER);
    const { rows, record } = recorderStub();
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, { model: OPENCODE_GLM_5_3_MODEL_ID, messages: [] }),
        deps({
          upstreamFetch: async () =>
            Response.json({ model: OPENCODE_GLM_5_3_MODEL_ID, usage: { prompt_tokens: 1, completion_tokens: 1 } }),
          recordSandboxLlmUsage: record,
        }),
      );
      expect(response.status).toBe(200);
      await response.text();
      await Bun.sleep(5);
      expect(rows).toHaveLength(0);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("a client that disconnects before the usage chunk is still billed for the generation", async () => {
    const token = openRouterToken("sbx-or-abort");
    const { rows, record } = recorderStub();
    const encoder = new TextEncoder();
    let releaseTail: () => void = () => {};
    const tailReleased = new Promise<void>((resolve) => {
      releaseTail = resolve;
    });
    const upstreamBody = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({ model: OPENCODE_GLM_5_3_MODEL_ID, choices: [{ delta: { content: "x" } }] })}\n\n`,
          ),
        );
        await tailReleased;
        controller.enqueue(
          encoder.encode(
            `data: ${JSON.stringify({
              model: OPENCODE_GLM_5_3_MODEL_ID,
              choices: [],
              usage: { prompt_tokens: 9000, completion_tokens: 4000, cost: 0.03 },
            })}\n\ndata: [DONE]\n\n`,
          ),
        );
        controller.close();
      },
    });
    const client = new AbortController();
    try {
      const response = await handleOpenRouterLlmProxy(
        request(token, { model: OPENCODE_GLM_5_3_MODEL_ID, messages: [], stream: true }, client.signal),
        deps({
          upstreamFetch: async () => new Response(upstreamBody, { headers: { "content-type": "text/event-stream" } }),
          recordSandboxLlmUsage: record,
        }),
      );
      const reader = response.body?.getReader();
      await reader?.read();
      client.abort();
      // A tee branch cancel settles only once both branches are done; the
      // client side does not wait for it.
      void reader?.cancel();
      releaseTail();
      await Bun.sleep(10);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.usage).toMatchObject({ inputTokens: 9000, outputTokens: 4000, providerCostUsd: 0.03 });
    } finally {
      await revokeSandboxToken(token);
    }
  });
});
