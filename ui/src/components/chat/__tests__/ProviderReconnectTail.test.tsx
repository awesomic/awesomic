import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { AgentEventEnvelope } from "../../../api/agent-session";
import { ProviderReconnectTail, providerReconnectLabel } from "../ProviderReconnectTail";

function row(seq: number, content: AgentEventEnvelope["content"]): AgentEventEnvelope {
  return {
    id: `row-${seq}`,
    sessionId: "session-1",
    seq,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-08T05:33:33.000Z",
  } as AgentEventEnvelope;
}

const work = row(1, { type: "message", role: "assistant", text: "working" } as AgentEventEnvelope["content"]);
const reconnect = row(2, {
  type: "lifecycle",
  status: "running",
  providerReconnect: { attempt: 2, maxAttempts: 10, retryAt: "2026-10-08T05:34:18.000Z" },
} as AgentEventEnvelope["content"]);
const label = providerReconnectLabel({ attempt: 2, maxAttempts: 10, retryAt: "2026-10-08T05:34:18.000Z" });

describe("ProviderReconnectTail", () => {
  test("a dropped run waiting to resume shows a calm reconnecting status, not an error", () => {
    const html = renderToString(<ProviderReconnectTail envelopes={[work, reconnect]} hasPriorRows />);
    expect(label).toBe("Connection to the agent dropped. Reconnecting, try 2 of 10…");
    expect(html).toContain(label);
    expect(html).toContain('role="status"');
  });

  test("a model at capacity says the model is busy and Studio will retry, not that a connection dropped", () => {
    const busy = row(2, {
      type: "lifecycle",
      status: "running",
      providerReconnect: {
        attempt: 1,
        maxAttempts: 10,
        retryAt: "2026-10-08T05:34:18.000Z",
        cause: "provider_capacity",
      },
    } as AgentEventEnvelope["content"]);
    const html = renderToString(<ProviderReconnectTail envelopes={[work, busy]} hasPriorRows />);
    expect(html).toContain("The model is busy right now. Studio will retry, try 1 of 10…");
    expect(html).not.toContain("dropped");
  });

  test("disappears as soon as the resumed run writes anything", () => {
    const resumed = row(3, { type: "message", role: "assistant", text: "back" } as AgentEventEnvelope["content"]);
    expect(renderToString(<ProviderReconnectTail envelopes={[work, reconnect, resumed]} hasPriorRows />)).toBe("");
  });

  test("disappears when the turn ends, whatever order rows arrive in", () => {
    const ended = row(3, { type: "lifecycle", status: "error" } as AgentEventEnvelope["content"]);
    expect(renderToString(<ProviderReconnectTail envelopes={[ended, work, reconnect]} hasPriorRows />)).toBe("");
  });

  test("renders nothing for a turn that never dropped", () => {
    expect(renderToString(<ProviderReconnectTail envelopes={[work]} hasPriorRows={false} />)).toBe("");
  });
});
