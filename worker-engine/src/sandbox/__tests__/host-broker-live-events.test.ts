import { afterEach, describe, expect, test } from "bun:test";
import type { ChatSideEvent } from "@/agent/chat-event-bus.ts";
import { type HostBrokerProxyDeps, routeHostBrokerProxies } from "@/api/server-listen.ts";
import { RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC } from "@/runtime/runtime-wire.ts";
import { issueSandboxToken, revokeSandboxToken } from "@/sandbox/proxy/tokens.ts";

const originalFetch = globalThis.fetch;
const originalKey = process.env.ANTHROPIC_API_KEY;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = originalKey;
});

describe("host Anthropic broker live side events", () => {
  test("publishes the brokered text deltas and the model's live phase on the chat side channel", async () => {
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const turnId = "44444444-4444-4444-8444-444444444444";
    const token = issueSandboxToken("sandbox-broker-live", sessionId, RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC, turnId);
    const body = [
      `data: ${JSON.stringify({ type: "message_start", message: { id: "msg_broker" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "thinking" } })}`,
      ``,
      `data: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hi" } })}`,
      ``,
    ].join("\n");
    process.env.ANTHROPIC_API_KEY = "sk-ant-test";
    globalThis.fetch = (async () =>
      new Response(body, { headers: { "content-type": "text/event-stream" } })) as unknown as typeof fetch;
    const published: Array<{ sessionId: string; event: ChatSideEvent }> = [];
    const deps = {
      sandboxBrokerEnabled: true,
      anthropicMaxRequestBytes: 0,
      admitSandboxLlmRequest: async () => true,
      chatEventBus: {
        publishSide: (target: string, event: ChatSideEvent) => published.push({ sessionId: target, event }),
      },
    } as unknown as HostBrokerProxyDeps;

    try {
      const req = new Request("https://worker.example.com/proxy/anthropic/v1/messages", {
        method: "POST",
        headers: { "x-api-key": token },
        body: "{}",
      });
      const res = await routeHostBrokerProxies(req, new URL(req.url).pathname, deps);
      expect(await res?.text()).toBe(body);
      for (let attempt = 0; attempt < 200 && published.length < 2; attempt++) await Bun.sleep(1);

      expect(published).toEqual([
        {
          sessionId,
          event: {
            type: "agent.activity",
            payload: { type: "agent.activity", session_id: sessionId, turn_id: turnId, phase: "thinking" },
          },
        },
        {
          sessionId,
          event: {
            type: "message.delta",
            payload: { type: "message.delta", sessionId, messageId: "msg_broker", textDelta: "Hi" },
          },
        },
      ]);
    } finally {
      revokeSandboxToken(token);
    }
  });
});
