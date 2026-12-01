import { describe, expect, test } from "bun:test";
import { RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC } from "@/runtime/runtime-wire.ts";
import { handleAnthropicProxy } from "../handler.ts";
import type {
  RecordSandboxLlmUsage,
  SandboxLlmUsageContext,
  SandboxLlmUsageDisposition,
} from "../sandbox-llm-usage-recorder.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";
import type { ObservedLlmUsage } from "../usage-capture.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01";
const TURN_ID = "11111111-2222-4333-8444-555555555555";
const MODEL = "claude-sonnet-4-5";
function request(token: string) {
  return new Request("https://worker.example.com/proxy/anthropic/v1/messages", {
    method: "POST",
    headers: { "x-api-key": token, "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages: [] }),
  });
}

describe("thin anthropic sbx_ usage capture", () => {
  test("forwards without a spend gate and records broker-observed usage", async () => {
    const token = issueSandboxToken("sbx-thin-usage", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC, TURN_ID);
    const rows: Array<{ ctx: SandboxLlmUsageContext; usage: ObservedLlmUsage }> = [];
    const record: RecordSandboxLlmUsage = (ctx, _provider, usage) => rows.push({ ctx, usage });
    try {
      const response = await handleAnthropicProxy(request(token), {
        upstreamFetch: async () =>
          new Response(
            JSON.stringify({
              model: MODEL,
              usage: { input_tokens: 100, output_tokens: 50 },
            }),
            { status: 200 },
          ),
        getApiKey: () => "real-key",
        admitSandboxLlmRequest: async () => true,
        recordSandboxLlmUsage: record,
      });

      expect(response.status).toBe(200);
      await response.json();
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.usage).toMatchObject({ model: MODEL, inputTokens: 100, outputTokens: 50 });
      expect(rows[0]?.ctx).toMatchObject({ sessionId: SESSION_ID, turnScope: TURN_ID });
      expect(rows[0]?.ctx.attemptId).not.toBe("");
      expect(rows[0]?.ctx.tokenIdentity).not.toBe("");
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("records a non-billable observation when an accepted stream aborts before usage", async () => {
    const token = issueSandboxToken("sbx-thin-abort", SESSION_ID, RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC, TURN_ID);
    const rows: Array<{
      ctx: SandboxLlmUsageContext;
      usage: ObservedLlmUsage;
      disposition: SandboxLlmUsageDisposition | undefined;
    }> = [];
    const record: RecordSandboxLlmUsage = (ctx, _provider, usage, disposition) =>
      rows.push({ ctx, usage, disposition });
    const ac = new AbortController();
    const body = JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hello" }] });
    const req = new Request("https://worker.example.com/proxy/anthropic/v1/messages", {
      method: "POST",
      headers: { "x-api-key": token, "Content-Type": "application/json" },
      body,
      signal: ac.signal,
    });
    try {
      const response = await handleAnthropicProxy(req, {
        upstreamFetch: async () =>
          new Response(new ReadableStream<Uint8Array>({ start() {} }), {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          }),
        getApiKey: () => "real-key",
        admitSandboxLlmRequest: async () => true,
        recordSandboxLlmUsage: record,
      });

      expect(response.status).toBe(200);
      void response.body?.getReader().read();
      ac.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.usage).toEqual({
        model: MODEL,
        inputTokens: Math.max(1, Math.ceil(Buffer.byteLength(body) / 4)),
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
        providerCostUsd: undefined,
      });
      expect(rows[0]?.disposition).toBe("observability_only");
    } finally {
      await revokeSandboxToken(token);
    }
  });
});
