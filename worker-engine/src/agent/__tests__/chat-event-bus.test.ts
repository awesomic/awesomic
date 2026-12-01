/**
 * chat-event-bus.ts — in-memory pub/sub.
 */

import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { createChatEventBus, SESSION_COST_WARNING_EVENT, sessionCostWarningEvent } from "../chat-event-bus.ts";

function env(sessionId: string, seq: number, text: string): AgentEventEnvelope {
  return {
    id: `e-${seq}`,
    session_id: sessionId,
    seq,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

describe("createChatEventBus", () => {
  test("publish fans out only to subscribers of that session", () => {
    const bus = createChatEventBus();
    const aReceived: AgentEventEnvelope[] = [];
    const bReceived: AgentEventEnvelope[] = [];
    bus.subscribe("session-A", (e) => aReceived.push(e));
    bus.subscribe("session-B", (e) => bReceived.push(e));

    bus.publish(env("session-A", 1, "a1"));
    bus.publish(env("session-B", 1, "b1"));
    bus.publish(env("session-A", 2, "a2"));

    expect(aReceived.map((e) => e.seq)).toEqual([1, 2]);
    expect(bReceived.map((e) => e.seq)).toEqual([1]);
  });

  test("subscribe returns an unsubscribe function", () => {
    const bus = createChatEventBus();
    const received: AgentEventEnvelope[] = [];
    const off = bus.subscribe("S", (e) => received.push(e));
    bus.publish(env("S", 1, "x"));
    off();
    bus.publish(env("S", 2, "y"));
    expect(received).toHaveLength(1);
    expect(bus.subscriberCount("S")).toBe(0);
  });

  test("a throwing subscriber does NOT block the publisher", () => {
    const bus = createChatEventBus();
    let bReceived = false;
    bus.subscribe("S", () => {
      throw new Error("boom");
    });
    bus.subscribe("S", () => {
      bReceived = true;
    });
    expect(() => bus.publish(env("S", 1, "x"))).not.toThrow();
    expect(bReceived).toBe(true);
  });

  test("subscriberCount reflects current subscriptions", () => {
    const bus = createChatEventBus();
    expect(bus.subscriberCount("S")).toBe(0);
    const off1 = bus.subscribe("S", () => undefined);
    const off2 = bus.subscribe("S", () => undefined);
    expect(bus.subscriberCount("S")).toBe(2);
    off1();
    expect(bus.subscriberCount("S")).toBe(1);
    off2();
    expect(bus.subscriberCount("S")).toBe(0);
  });

  test("shutdown clears every subscriber", () => {
    const bus = createChatEventBus();
    bus.subscribe("S", () => undefined);
    bus.subscribe("T", () => undefined);
    bus.shutdown();
    expect(bus.subscriberCount("S")).toBe(0);
    expect(bus.subscriberCount("T")).toBe(0);
  });
});

describe("sessionCostWarningEvent", () => {
  test("pins the wire literal and payload shape (cost guardrail side-event)", () => {
    expect(SESSION_COST_WARNING_EVENT).toBe("session_cost_warning");
    expect(sessionCostWarningEvent("hard", 51.2, 50)).toEqual({
      type: "session_cost_warning",
      payload: { level: "hard", costUsd: 51.2, thresholdUsd: 50 },
    });
  });

  test("delivers through the side channel to subscribers", () => {
    const bus = createChatEventBus();
    const received: unknown[] = [];
    bus.subscribeSide("S", (e) => received.push(e));
    bus.publishSide("S", sessionCostWarningEvent("warn", 12, 10));
    expect(received).toEqual([
      { type: "session_cost_warning", payload: { level: "warn", costUsd: 12, thresholdUsd: 10 } },
    ]);
  });
});
