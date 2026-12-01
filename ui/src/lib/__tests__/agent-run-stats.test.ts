import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "@/api/agent-session";
import { buildAgentRunStats, formatModelName, formatRunTokenCount, hasAgentTurnOutput } from "../agent-run-stats";
import { buildAgentSessionTimeline } from "../agent-session-timeline";

describe("formatModelName", () => {
  test("labels each provider with its own display name", () => {
    expect(formatModelName("z-ai/glm-5.2", "opencode")).toBe("z-ai/glm-5.2 via OpenCode");
    expect(formatModelName("gpt-5.5", "codex")).toBe("gpt-5.5 via Codex");
    expect(formatModelName("claude-opus-4-8[1m]", "claude")).toBe("claude-opus-4-8[1m] via Claude Code");
  });

  test("never mislabels OpenCode as Codex", () => {
    expect(formatModelName("z-ai/glm-5.2", "opencode")).not.toContain("Codex");
  });
});

function envelope(
  id: string,
  type: AgentEventPayload["type"],
  createdAt: string,
  content: AgentEventPayload,
): AgentEventEnvelope {
  return {
    id,
    sessionId: "session-1",
    seq: Number(id.replace(/\D/g, "")) || 1,
    role: type === "tool_result" ? "tool" : type === "message" ? "assistant" : "system",
    messageType: type,
    content,
    parentId: null,
    subagentId: null,
    createdAt,
  };
}

describe("buildAgentRunStats", () => {
  test("uses provider-init identity instead of the picker once Cursor starts", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "idle",
        providerInit: {
          provider: "cursor",
          model: "cursor/gpt-5.6-terra-high",
          toolCount: 1,
          toolNames: ["Read"],
          mcpServerCount: 0,
          mcpServerNames: [],
        },
      }),
    ]);
    expect(stats.effectiveProvider).toBe("cursor");
    expect(stats.effectiveModel).toBe("cursor/gpt-5.6-terra-high");
  });

  test("uses the persisted Cursor assistant model when Cursor has no provider-init lifecycle", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "studio",
        provider: "codex",
      }),
      envelope("e3", "message", "2026-05-27T20:00:02.000Z", {
        type: "message",
        role: "assistant",
        text: "Cursor completed the turn.",
        model: "cursor/gpt-5.6-terra-high",
      }),
      envelope("e4", "lifecycle", "2026-05-27T20:00:03.000Z", {
        type: "lifecycle",
        status: "idle",
        usage: { model: "cursor/gpt-5.6-terra-high", inputTokens: 1, outputTokens: 1 },
      }),
    ]);
    expect(stats.effectiveProvider).toBe("cursor");
    expect(stats.effectiveModel).toBe("cursor/gpt-5.6-terra-high");
  });

  test("summarizes counts, duration, terminal status, and terminal token usage", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "codex",
      }),
      envelope("e3", "tool_use", "2026-05-27T20:00:05.000Z", {
        type: "tool_use",
        toolName: "Read",
        toolUseId: "tu1",
        input: { file_path: "ui/src/App.tsx" },
      }),
      envelope("e4", "tool_result", "2026-05-27T20:00:09.000Z", {
        type: "tool_result",
        toolUseId: "tu1",
        output: "ok",
        isError: false,
      }),
      envelope("e5", "file_write", "2026-05-27T20:00:11.000Z", {
        type: "file_write",
        path: "ui/src/App.tsx",
        size: 100,
        mimeType: "text/typescript",
      }),
      envelope("e6", "lifecycle", "2026-05-27T20:00:12.000Z", {
        type: "lifecycle",
        status: "idle",
        usage: {
          model: "claude-opus-4-7",
          inputTokens: 70,
          outputTokens: 19475,
          cacheReadInputTokens: 7958138,
          cacheCreationInputTokens: 163462,
          costUsd: 1.23,
        },
      }),
    ]);

    expect(stats).toMatchObject({
      status: "idle",
      isTerminal: true,
      toolCount: 1,
      messageCount: 1,
      fileCount: 1,
      totalLabel: "11s",
      authSource: "user_subscription",
      authProvider: "codex",
      usage: {
        model: "claude-opus-4-7",
        inputTokens: 70,
        outputTokens: 19475,
        cacheReadInputTokens: 7958138,
        cacheCreationInputTokens: 163462,
      },
    });
  });

  test("falls back to transcript stats when no usage was persisted", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Hello" }),
    ]);

    expect(stats.usage).toBeNull();
    expect(stats.totalLabel).toBeNull();
    expect(stats.messageCount).toBe(1);
    expect(stats.authSource).toBeNull();
    expect(stats.authProvider).toBeNull();
    expect(stats.authTurn).toBeNull();
  });

  test("counts a message another chat's agent delivered once, as its labeled note", () => {
    const text = "Hi from the talent chat";
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", {
        type: "message",
        role: "assistant",
        text,
        agentPost: { sourceTaskId: "chat-talent", sourceTitle: "New talent task" },
      }),
      envelope("e2", "message", "2026-05-27T20:00:01.000Z", {
        type: "message",
        role: "user",
        text,
        projectChatDeliveryDepth: 1,
      }),
    ]);

    expect(stats.messageCount).toBe(1);
  });

  test("produces identical output whether the timeline is rebuilt or reused", () => {
    const envelopes = [
      envelope("e1", "lifecycle", "2026-05-27T20:00:00.000Z", { type: "lifecycle", status: "running" }),
      envelope("e2", "message", "2026-05-27T20:00:03.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e3", "tool_use", "2026-05-27T20:00:05.000Z", {
        type: "tool_use",
        toolName: "Read",
        toolUseId: "tu1",
        input: { file_path: "ui/src/App.tsx" },
      }),
      envelope("e4", "lifecycle", "2026-05-27T20:00:12.000Z", { type: "lifecycle", status: "idle" }),
    ];

    const rebuilt = buildAgentRunStats(envelopes);
    const reused = buildAgentRunStats(envelopes, buildAgentSessionTimeline(envelopes));

    expect(reused).toEqual(rebuilt);
  });

  test("scopes funding to the latest root turn and accepts terminal provenance", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "First" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "codex",
      }),
      envelope("e3", "lifecycle", "2026-05-27T20:00:10.000Z", { type: "lifecycle", status: "idle" }),
      envelope("e4", "message", "2026-05-27T20:01:00.000Z", { type: "message", role: "user", text: "Second" }),
      envelope("e5", "lifecycle", "2026-05-27T20:01:01.000Z", { type: "lifecycle", status: "queued" }),
      envelope("e6", "lifecycle", "2026-05-27T20:01:02.000Z", {
        type: "lifecycle",
        status: "error",
        authSource: "studio",
        provider: "claude",
      }),
    ]);

    expect(stats.authSource).toBe("studio");
    expect(stats.authProvider).toBe("claude");
    // The latest root message, not the first turn's, is what the selection is keyed by.
    expect(stats.authTurn).toEqual({ sessionId: "session-1", messageId: "e4" });
  });

  test("keys funding to the question answer that started the turn, not the message before it", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "claude",
      }),
      envelope("e3", "lifecycle", "2026-05-27T20:00:10.000Z", { type: "lifecycle", status: "idle" }),
      envelope("e4", "agent_answer", "2026-05-27T20:01:00.000Z", {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "Blue",
      }),
      envelope("e5", "lifecycle", "2026-05-27T20:01:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "custom_proxy",
        provider: "claude",
      }),
      envelope("e6", "lifecycle", "2026-05-27T20:01:10.000Z", { type: "lifecycle", status: "idle" }),
    ]);

    expect(stats.authSource).toBe("custom_proxy");
    expect(stats.authTurn).toEqual({ sessionId: "session-1", messageId: "e4" });
  });

  test("an answer the running turn consumed keeps the funding on the message that started it", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "claude",
      }),
      envelope("e3", "agent_answer", "2026-05-27T20:00:05.000Z", {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "Blue",
      }),
      envelope("e4", "lifecycle", "2026-05-27T20:00:10.000Z", { type: "lifecycle", status: "idle" }),
    ]);

    expect(stats.authTurn).toEqual({ sessionId: "session-1", messageId: "e1" });
  });

  test("keeps current-turn funding through an auth-less recovery lifecycle", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "Build it" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "claude",
      }),
      envelope("e3", "lifecycle", "2026-05-27T20:00:02.000Z", { type: "lifecycle", status: "running" }),
      envelope("e4", "lifecycle", "2026-05-27T20:00:10.000Z", { type: "lifecycle", status: "idle" }),
    ]);

    expect(stats.authSource).toBe("user_subscription");
    expect(stats.authProvider).toBe("claude");
  });

  test("does not leak an older turn's funding into a newer unattributed turn", () => {
    const stats = buildAgentRunStats([
      envelope("e1", "message", "2026-05-27T20:00:00.000Z", { type: "message", role: "user", text: "First" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:01.000Z", {
        type: "lifecycle",
        status: "running",
        authSource: "user_subscription",
        provider: "codex",
      }),
      envelope("e3", "lifecycle", "2026-05-27T20:00:10.000Z", { type: "lifecycle", status: "idle" }),
      envelope("e4", "message", "2026-05-27T20:01:00.000Z", { type: "message", role: "user", text: "Second" }),
      envelope("e5", "lifecycle", "2026-05-27T20:01:01.000Z", { type: "lifecycle", status: "queued" }),
      envelope("e6", "lifecycle", "2026-05-27T20:01:02.000Z", { type: "lifecycle", status: "error" }),
    ]);

    expect(stats.authSource).toBeNull();
    expect(stats.authProvider).toBeNull();
  });

  test("reports active run status, thinking count, and ignores deleted file writes", () => {
    const envelopes = [
      envelope("e1", "lifecycle", "2026-05-27T20:00:00.000Z", { type: "lifecycle", status: "queued" }),
      envelope("e2", "lifecycle", "2026-05-27T20:00:02.000Z", { type: "lifecycle", status: "running" }),
      envelope("e3", "thinking", "2026-05-27T20:00:05.000Z", { type: "thinking", text: "Planning..." }),
      envelope("e4", "file_write", "2026-05-27T20:00:08.000Z", {
        type: "file_write",
        path: "images/deleted.png",
        size: 10,
        mimeType: "image/png",
        deletedAt: "2026-05-27T20:00:09.000Z",
      }),
      envelope("e5", "file_write", "2026-05-27T20:00:10.000Z", {
        type: "file_write",
        path: "images/final.png",
        size: 100,
        mimeType: "image/png",
      }),
    ];
    const stats = buildAgentRunStats(
      envelopes,
      buildAgentSessionTimeline(envelopes, { locale: "en-US", timeZone: "UTC" }),
    );

    expect(stats).toMatchObject({
      status: "running",
      isTerminal: false,
      thinkingCount: 1,
      fileCount: 1,
      startedAtLabel: "8:00 PM",
      totalLabel: null,
      usage: null,
    });
  });
});

describe("formatRunTokenCount", () => {
  test("formats exact token counts with grouping", () => {
    expect(formatRunTokenCount(70)).toBe("70");
    expect(formatRunTokenCount(19_475)).toBe("19,475");
    expect(formatRunTokenCount(undefined)).toBe("Not reported");
  });
});

describe("hasAgentTurnOutput", () => {
  const at = "2026-05-27T20:00:00.000Z";
  const person = envelope("e1", "message", at, { type: "message", role: "user", text: "Can you take this?" });

  test("is false for a session only people wrote in, even once it settled idle", () => {
    expect(hasAgentTurnOutput([])).toBe(false);
    expect(
      hasAgentTurnOutput([
        person,
        envelope("e2", "message", at, { type: "message", role: "user", text: "On it" }),
        envelope("e3", "lifecycle", at, { type: "lifecycle", status: "idle" }),
      ]),
    ).toBe(false);
  });

  test("is true once the agent replied or started a turn", () => {
    expect(
      hasAgentTurnOutput([person, envelope("e2", "message", at, { type: "message", role: "assistant", text: "Done" })]),
    ).toBe(true);
    expect(
      hasAgentTurnOutput([person, envelope("e2", "lifecycle", at, { type: "lifecycle", status: "running" })]),
    ).toBe(true);
  });
});
