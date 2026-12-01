import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { supersededConversationErrorIds, supersededEnvelopeErrorIds } from "../superseded-agent-errors";

function env(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date(Date.UTC(2026, 8, 3, 7, 0, 0, seq)).toISOString(),
  };
}

function item(
  seq: number,
  partial: Partial<TaskConversationItem> & { type: TaskConversationItem["type"] },
): TaskConversationItem {
  return {
    id: `item-${seq}`,
    epochIndex: 1,
    seq,
    createdAt: new Date(Date.UTC(2026, 8, 3, 7, 0, 0, seq)).toISOString(),
    ...partial,
  } as TaskConversationItem;
}

function message(seq: number, role: "user" | "assistant"): TaskConversationItem {
  return item(seq, { type: "message", sourceSessionId: "session-1", role, text: `${role} ${seq}`, model: null });
}

function errorItem(seq: number, recoverable: boolean): TaskConversationItem {
  return item(seq, { type: "error", message: "The agent turn failed. Please retry.", recoverable, causeCode: null });
}

function providerErrorItem(seq: number): TaskConversationItem {
  return item(seq, {
    type: "error",
    message: "provider failed",
    recoverable: true,
    causeCode: null,
    provider: "codex",
  });
}

describe("supersededConversationErrorIds", () => {
  test("hides a recoverable error once a later assistant reply exists", () => {
    const ids = supersededConversationErrorIds([message(1, "user"), errorItem(2, true), message(3, "assistant")]);
    expect(ids).toEqual(new Set(["item-2"]));
  });

  test("keeps a recoverable error with no later assistant reply", () => {
    const ids = supersededConversationErrorIds([message(1, "user"), message(2, "assistant"), errorItem(3, true)]);
    expect(ids.size).toBe(0);
  });

  test("never hides a non-recoverable error", () => {
    const ids = supersededConversationErrorIds([errorItem(1, false), message(2, "assistant")]);
    expect(ids.size).toBe(0);
  });

  test("never hides a provider error after a later reply", () => {
    const ids = supersededConversationErrorIds([providerErrorItem(1), message(2, "assistant")]);
    expect(ids.size).toBe(0);
  });

  test("a later user message alone does not hide the error", () => {
    const ids = supersededConversationErrorIds([errorItem(1, true), message(2, "user")]);
    expect(ids.size).toBe(0);
  });

  test("one reply settles every recoverable error before it, later errors stay", () => {
    const ids = supersededConversationErrorIds([
      errorItem(1, true),
      errorItem(2, true),
      message(3, "assistant"),
      errorItem(4, true),
    ]);
    expect(ids).toEqual(new Set(["item-1", "item-2"]));
  });
});

describe("supersededEnvelopeErrorIds", () => {
  test("hides a recoverable live error once a later assistant reply streams in", () => {
    const ids = supersededEnvelopeErrorIds([
      env(1, { type: "message", role: "user", text: "Build it" }),
      env(2, { type: "error", message: "provider failed", recoverable: true }),
      env(3, { type: "message", role: "assistant", text: "Done." }),
    ]);
    expect(ids).toEqual(new Set(["env-2"]));
  });

  test("keeps a trailing recoverable live error", () => {
    const ids = supersededEnvelopeErrorIds([
      env(1, { type: "message", role: "user", text: "Build it" }),
      env(2, { type: "error", message: "provider failed", recoverable: true }),
    ]);
    expect(ids.size).toBe(0);
  });

  test("never hides a provider error after a later live reply", () => {
    const ids = supersededEnvelopeErrorIds([
      env(1, { type: "error", message: "provider failed", recoverable: true, provider: "claude" }),
      env(2, { type: "message", role: "assistant", text: "Done." }),
    ]);
    expect(ids.size).toBe(0);
  });
});
