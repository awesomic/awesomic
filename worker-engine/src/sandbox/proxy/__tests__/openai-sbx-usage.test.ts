import { describe, expect, test } from "bun:test";
import { handleOpenAIProxy } from "../handler.ts";
import type { RecordSandboxLlmUsage, SandboxLlmUsageContext } from "../sandbox-llm-usage-recorder.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";
import type { ObservedLlmUsage } from "../usage-capture.ts";

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeee01";
const TURN_ID = "11111111-2222-4333-8444-555555555555";

function request(token: string, stream: boolean): Request {
  return new Request("https://worker.example.com/proxy/openai/v1/responses", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-5.5", input: "Build the thing", stream }),
  });
}

function recorderStub() {
  const rows: Array<{ ctx: SandboxLlmUsageContext; provider: string; usage: ObservedLlmUsage }> = [];
  const record: RecordSandboxLlmUsage = (ctx, provider, usage) => rows.push({ ctx, provider, usage });
  return { rows, record };
}

async function settleCapture(response: Response): Promise<void> {
  await response.text();
  await Bun.sleep(5);
}

describe("thin OpenAI sbx_ usage capture", () => {
  test("a non-streamed Responses payload produces an attributed floor row with cached tokens", async () => {
    const token = issueSandboxToken("sbx-thin-openai-json", SESSION_ID, undefined, TURN_ID);
    const { rows, record } = recorderStub();
    const body = JSON.stringify({
      id: "resp_1",
      model: "gpt-5.5",
      usage: {
        input_tokens: 120,
        input_tokens_details: { cached_tokens: 20 },
        output_tokens: 30,
      },
    });
    try {
      const response = await handleOpenAIProxy(request(token, false), {
        upstreamFetch: async () => new Response(body, { headers: { "content-type": "application/json" } }),
        getApiKey: () => "host-platform-key",
        admitSandboxLlmRequest: async () => true,
        recordSandboxLlmUsage: record,
      });

      expect(await response.text()).toBe(body);
      await Bun.sleep(5);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "openai",
        ctx: { sandboxName: "sbx-thin-openai-json", sessionId: SESSION_ID, turnScope: TURN_ID },
        usage: {
          model: "gpt-5.5",
          inputTokens: 100,
          cacheReadInputTokens: 20,
          outputTokens: 30,
        },
      });
      expect(rows[0]?.ctx.attemptId).not.toBe("");
      expect(rows[0]?.ctx.tokenIdentity).not.toBe("");
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("a streamed response.completed frame produces one floor row", async () => {
    const token = issueSandboxToken("sbx-thin-openai-sse", SESSION_ID, undefined, TURN_ID);
    const { rows, record } = recorderStub();
    const event = `data: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_2",
        model: "gpt-5.6-terra",
        usage: {
          input_tokens: 250,
          input_tokens_details: { cached_tokens: 75 },
          output_tokens: 40,
        },
      },
    })}\n\ndata: [DONE]\n\n`;
    try {
      const response = await handleOpenAIProxy(request(token, true), {
        upstreamFetch: async () =>
          new Response(event, { status: 200, headers: { "content-type": "text/event-stream" } }),
        getApiKey: () => "host-platform-key",
        admitSandboxLlmRequest: async () => true,
        recordSandboxLlmUsage: record,
      });

      await settleCapture(response);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        provider: "openai",
        usage: {
          model: "gpt-5.6-terra",
          inputTokens: 175,
          cacheReadInputTokens: 75,
          outputTokens: 40,
        },
      });
    } finally {
      await revokeSandboxToken(token);
    }
  });
});
