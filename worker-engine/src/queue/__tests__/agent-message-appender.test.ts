import { describe, expect, test } from "bun:test";
import type { AgentSessionStore, TerminalMessageInput } from "@/agent/session.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { appendSyntheticAssistantMessage, syntheticAssistantNoticeKey } from "../agent-message-appender.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";

function envelopeFor(message: TerminalMessageInput): AgentEventEnvelope {
  return {
    ...message,
    id: "22222222-2222-4222-8222-222222222222",
    seq: 9,
  };
}

describe("appendSyntheticAssistantMessage", () => {
  test("persists the notice under the delivery identity before publishing it", async () => {
    const attempted: Array<{ turnId: string; input: TerminalMessageInput }> = [];
    const published: AgentEventEnvelope[] = [];
    const store = {
      appendTerminalMessages: async (turnId: string, messages: readonly TerminalMessageInput[]) => {
        const message = messages[0];
        if (!message) throw new Error("expected one message");
        attempted.push({ turnId, input: message });
        return [{ envelope: envelopeFor(message), inserted: true }];
      },
    } satisfies Pick<AgentSessionStore, "appendTerminalMessages">;

    await appendSyntheticAssistantMessage({
      store,
      bus: { publish: (event) => published.push(event) },
      sessionId: SESSION_ID,
      turnId: "turn-a:delivery:0",
      text: "One project file still needs attention.",
    });

    expect(attempted).toHaveLength(1);
    expect(attempted[0]).toMatchObject({
      turnId: "turn-a:delivery:0",
      input: {
        idempotencyKey: syntheticAssistantNoticeKey("One project file still needs attention."),
        session_id: SESSION_ID,
        content: { type: "message", role: "assistant", text: "One project file still needs attention." },
      },
    });
    expect(published.map((event) => event.seq)).toEqual([9]);
  });

  test("does not publish a replayed notice twice", async () => {
    const published: AgentEventEnvelope[] = [];
    const store = {
      appendTerminalMessages: async (_turnId: string, messages: readonly TerminalMessageInput[]) => {
        const message = messages[0];
        if (!message) throw new Error("expected one message");
        return [{ envelope: envelopeFor(message), inserted: false }];
      },
    } satisfies Pick<AgentSessionStore, "appendTerminalMessages">;

    await appendSyntheticAssistantMessage({
      store,
      bus: { publish: (event) => published.push(event) },
      sessionId: SESSION_ID,
      turnId: "turn-a:delivery:0",
      text: "One project file still needs attention.",
    });

    expect(published).toEqual([]);
  });

  test("keeps two different notices from one turn as two rows", async () => {
    // Same rule as appendTerminalMessagesInTransaction: one row per (turn, key),
    // and a reused identity with different content is refused.
    const rows = new Map<string, string>();
    const published: AgentEventEnvelope[] = [];
    const store = {
      appendTerminalMessages: async (turnId: string, messages: readonly TerminalMessageInput[]) => {
        const message = messages[0];
        if (!message) throw new Error("expected one message");
        const identity = `${turnId}\0${message.idempotencyKey}`;
        const content = JSON.stringify(message.content);
        const existing = rows.get(identity);
        if (existing !== undefined && existing !== content) throw new Error("identity reused with different content");
        rows.set(identity, content);
        return [{ envelope: envelopeFor(message), inserted: existing === undefined }];
      },
    } satisfies Pick<AgentSessionStore, "appendTerminalMessages">;
    const bus = { publish: (event: AgentEventEnvelope) => published.push(event) };
    const append = (text: string) =>
      appendSyntheticAssistantMessage({ store, bus, sessionId: SESSION_ID, turnId: "turn-a", text });

    await append("Some project files could not be pulled from the computer.");
    await append("Another chat saved over two files while this turn ran.");
    await append("Another chat saved over two files while this turn ran.");

    expect(rows.size).toBe(2);
    expect(published.map((event) => event.content)).toEqual([
      { type: "message", role: "assistant", text: "Some project files could not be pulled from the computer." },
      { type: "message", role: "assistant", text: "Another chat saved over two files while this turn ran." },
    ]);
  });
});
