import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import {
  type AgentFusionProvider,
  agentFusionMentionLabel,
  agentFusionModelChoices,
  agentFusionModelLabel,
  agentFusionTag,
  buildAgentFusionParticipants,
  findAgentFusionMentionToken,
  getAgentFusionSuggestions,
  parseAgentFusionMentions,
  replaceAgentFusionMentionToken,
  segmentAgentFusionMentions,
} from "../agent-fusion-ui";
import { agentModelPickerGroups, DEFAULT_AGENT_MODEL_TOGGLES } from "../agent-model-toggles";
import { getDefaultAgentModelForProvider } from "../agent-models";

function env(
  seq: number,
  content: AgentEventPayload,
  subagentId: string | null = null,
  parentId: string | null = null,
): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "tool_result" ? "tool" : content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId,
    subagentId,
    createdAt: `2026-06-29T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

describe("agent fusion UI helpers", () => {
  test("parses duplicate known tags without deduping", () => {
    expect(parseAgentFusionMentions("@codex/gpt-6.1-sol @codex @claude/claude-opus-5-5 review")).toEqual([
      { provider: "codex", rawText: "@codex/gpt-6.1-sol", index: 0, model: "gpt-6.1-sol" },
      { provider: "codex", rawText: "@codex", index: 19 },
      { provider: "claude", rawText: "@claude/claude-opus-5-5", index: 26, model: "claude-opus-5-5" },
    ]);
  });

  test("maps a tag naming a retired model to its successor, like the worker parser", () => {
    expect(parseAgentFusionMentions("@claude/claude-opus-5 @claude/claude-fable-5 review")).toEqual([
      { provider: "claude", rawText: "@claude/claude-opus-5", index: 0, model: "claude-opus-5-5" },
      { provider: "claude", rawText: "@claude/claude-fable-5", index: 22, model: "claude-fable-5-2" },
    ]);
  });

  test("does not highlight emails, urls, unknown tags, or inline code", () => {
    const text = "email a@codex.com visit https://x.test/@claude use `@codex` then @neo and @claude";

    expect(parseAgentFusionMentions(text)).toEqual([
      { provider: "claude", rawText: "@claude", index: text.lastIndexOf("@claude") },
    ]);
  });

  test("segments inline mentions for user prompt rendering", () => {
    expect(segmentAgentFusionMentions("Ask @codex/gpt-6.1-sol and @claude")).toEqual([
      { kind: "text", text: "Ask ", index: 0 },
      { kind: "mention", text: "@codex/gpt-6.1-sol", provider: "codex", model: "gpt-6.1-sol", index: 4 },
      { kind: "text", text: " and ", index: 22 },
      { kind: "mention", text: "@claude", provider: "claude", index: 27 },
    ]);
  });

  test("renders a `:mode` suffix as literal text, matching the backend tag parser (no silent write)", () => {
    // Parity guard against drift: the backend agent-tags parser must classify
    // this identically — `@codex` is the only mention, `:write …` stays text.
    expect(segmentAgentFusionMentions("@codex:write apply the fix")).toEqual([
      { kind: "mention", text: "@codex", provider: "codex", index: 0 },
      { kind: "text", text: ":write apply the fix", index: 6 },
    ]);
  });

  test("captures unknown and provider-mismatched qualified models for backend validation", () => {
    expect(parseAgentFusionMentions("@codex/claude-opus-5-5 @claude/not-a-model")).toEqual([
      {
        provider: "codex",
        rawText: "@codex/claude-opus-5-5",
        index: 0,
        model: "claude-opus-5-5",
      },
      {
        provider: "claude",
        rawText: "@claude/not-a-model",
        index: 23,
        model: "not-a-model",
      },
    ]);
  });

  test("keeps every slash qualifier explicit while leaving punctuation readable", () => {
    expect(
      parseAgentFusionMentions(
        "@codex/ @codex//bad @codex/GPT-6.1-SOL @codex/gpt-6.1-sol/ @codex/gpt-6.1-sol, review",
      ).map(({ rawText, model }) => ({ rawText, model })),
    ).toEqual([
      { rawText: "@codex/", model: "" },
      { rawText: "@codex//bad", model: "/bad" },
      { rawText: "@codex/GPT-6.1-SOL", model: "GPT-6.1-SOL" },
      { rawText: "@codex/gpt-6.1-sol/", model: "gpt-6.1-sol/" },
      { rawText: "@codex/gpt-6.1-sol", model: "gpt-6.1-sol" },
    ]);
    expect(segmentAgentFusionMentions("@codex/gpt-6.1-sol. review")).toEqual([
      { kind: "mention", text: "@codex/gpt-6.1-sol", provider: "codex", model: "gpt-6.1-sol", index: 0 },
      { kind: "text", text: ". review", index: 18 },
    ]);
  });

  // Server parity (worker-engine agent-tags mentionRanges): a teammate or project
  // named like an agent is a person/project tag, not a Fusion participant.
  test("ignores @handles inside person and project mention tokens", () => {
    const userId = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    const projectId = "0f8fad5b-d9cb-469f-a165-70867728950e";
    const text = `ask [@claude](/u/${userId}) and [@codex](/projects/${projectId}) then @codex`;

    expect(parseAgentFusionMentions(text).map(({ rawText, index }) => ({ rawText, index }))).toEqual([
      { rawText: "@codex", index: text.lastIndexOf("@codex") },
    ]);
    expect(segmentAgentFusionMentions(text).filter((segment) => segment.kind === "mention")).toHaveLength(1);
    // A malformed token is not a mention, so its handle still tags the agent.
    expect(parseAgentFusionMentions("[@claude](/u/not-a-uuid)")).toHaveLength(1);
  });

  test("finds and replaces the current composer mention token", () => {
    const token = findAgentFusionMentionToken("please ask @co", 14);

    expect(token).toEqual({ start: 11, end: 14, query: "co" });
    expect(getAgentFusionSuggestions(token?.query ?? "")).toEqual(["codex"]);
    expect(token ? replaceAgentFusionMentionToken("please ask @co", token, "codex") : null).toEqual({
      value: "please ask @codex ",
      cursor: 18,
    });
  });

  test("inserts a picked model as the slash-qualified tag the parser reads back", () => {
    const token = findAgentFusionMentionToken("please ask @co", 14);
    if (!token) throw new Error("missing token");
    const next = replaceAgentFusionMentionToken("please ask @co", token, "codex", "gpt-6.1-sol");
    expect(next).toEqual({ value: "please ask @codex/gpt-6.1-sol ", cursor: 30 });
    expect(parseAgentFusionMentions(next.value)).toEqual([
      { provider: "codex", rawText: "@codex/gpt-6.1-sol", index: 11, model: "gpt-6.1-sol" },
    ]);
  });

  test("every model the menu offers round-trips through the tag parser, for both agents", () => {
    const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", null);
    for (const provider of ["codex", "claude"] as const satisfies readonly AgentFusionProvider[]) {
      const choices = agentFusionModelChoices(provider, groups);
      expect(choices.length).toBeGreaterThan(1);
      for (const choice of choices) {
        const tag = agentFusionTag(provider, choice.id);
        expect(parseAgentFusionMentions(`${tag}, review this.`)).toEqual([
          { provider, rawText: tag, index: 0, model: choice.id },
        ]);
      }
    }
  });

  test("offers only the agent's own models, marks its default, and honors the team allowlist", () => {
    const groups = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", null);
    const codex = agentFusionModelChoices("codex", groups);
    expect(codex.every((choice) => choice.id.startsWith("gpt-"))).toBe(true);
    expect(codex.filter((choice) => choice.isDefault).map((choice) => choice.id)).toEqual([
      getDefaultAgentModelForProvider("codex"),
    ]);
    const claude = agentFusionModelChoices("claude", groups);
    expect(claude.every((choice) => choice.id.startsWith("claude-"))).toBe(true);
    expect(claude.filter((choice) => choice.isDefault).map((choice) => choice.id)).toEqual([
      getDefaultAgentModelForProvider("claude"),
    ]);

    const teamOnly = agentModelPickerGroups(DEFAULT_AGENT_MODEL_TOGGLES, "", ["gpt-6-luna", "claude-opus-5-5"]);
    expect(agentFusionModelChoices("codex", teamOnly).map((choice) => choice.id)).toEqual(["gpt-6-luna"]);
    expect(agentFusionModelChoices("claude", teamOnly).map((choice) => choice.id)).toEqual(["claude-opus-5-5"]);
    expect(agentFusionTag("claude")).toBe("@claude");
  });

  test("lists one suggestion per matching provider", () => {
    expect(getAgentFusionSuggestions("")).toEqual(["codex", "claude"]);
    expect(getAgentFusionSuggestions("cl")).toEqual(["claude"]);
  });

  test("formats qualified mentions with the friendly model label", () => {
    const segment = segmentAgentFusionMentions("@claude/claude-opus-5-5")[0];
    expect(segment?.kind === "mention" ? agentFusionMentionLabel(segment) : null).toBe("@claude · Opus 5.5");
  });

  test("builds sequential participants from duplicate child runtime ids", () => {
    const participants = buildAgentFusionParticipants([
      env(1, { type: "thinking", text: "reading" }, "codex-a"),
      env(2, { type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: {} }, "codex-a"),
      env(3, { type: "tool_result", toolUseId: "tool-1", output: "ok", isError: false }, "codex-a", "env-2"),
      env(4, { type: "message", role: "assistant", text: "Codex A", model: "gpt-6.1-sol" }, "codex-a"),
      env(5, { type: "message", role: "assistant", text: "Codex B", model: "gpt-5.3-codex" }, "codex-b"),
      env(6, { type: "message", role: "assistant", text: "Claude", model: "claude-sonnet-5" }, "claude-c"),
    ]);

    expect(participants.map((participant) => participant.label)).toEqual(["Codex #1", "Codex #2", "Claude #1"]);
    expect(participants.map((participant) => participant.modelLabel)).toEqual([
      "GPT-6.1 Sol",
      "Codex Spark 5.3",
      "Sonnet 5",
    ]);
    expect(participants[0]?.summary).toBe("1 step, 1 note");
    expect(participants.map((participant) => participant.finalAnswer)).toEqual(["Codex A", "Codex B", "Claude"]);
  });

  test("shows a lifecycle-started participant's concrete model while it is still running", () => {
    const participants = buildAgentFusionParticipants([
      env(
        1,
        {
          type: "sub_agent",
          kind: "started",
          agentName: "Codex",
          subagentId: "codex-a",
          model: "gpt-6.1-sol",
        },
        "codex-a",
      ),
    ]);

    expect(participants[0]?.status).toBe("running");
    expect(participants[0]?.modelLabel).toBe("GPT-6.1 Sol");
  });

  test("prefers the terminal provider-reported model over the initially requested model", () => {
    const participants = buildAgentFusionParticipants([
      env(
        1,
        {
          type: "sub_agent",
          kind: "started",
          agentName: "Codex",
          subagentId: "codex-a",
          model: "gpt-6.1-sol",
        },
        "codex-a",
      ),
      env(
        2,
        {
          type: "sub_agent",
          kind: "completed",
          agentName: "Codex",
          subagentId: "codex-a",
          model: "gpt-5.6-terra",
        },
        "codex-a",
      ),
    ]);

    expect(participants[0]?.modelLabel).toBe("GPT-5.6 Terra");
  });

  test("shows a fallback model as soon as the provider switches during a running child", () => {
    const participants = buildAgentFusionParticipants([
      env(
        1,
        {
          type: "sub_agent",
          kind: "started",
          agentName: "Codex",
          subagentId: "codex-a",
          model: "gpt-6.1-sol",
        },
        "codex-a",
      ),
      env(
        2,
        {
          type: "model_fallback",
          trigger: "model_refusal",
          direction: "sticky",
          originalModel: "gpt-6.1-sol",
          fallbackModel: "gpt-5.6-terra",
          category: "safety",
          explanation: "provider fallback",
        },
        "codex-a",
      ),
    ]);

    expect(participants[0]?.status).toBe("running");
    expect(participants[0]?.modelLabel).toBe("GPT-5.6 Terra");
  });

  test("stays completed when a child recovered from a transient tool error", () => {
    // Regression: a recovered-from `isError` tool_result must NOT override the
    // terminal `sub_agent: completed`. This is the "both Fusion children show
    // failed despite completing" bug (seen in Production) — Codex hit a missing
    // `playwright` module mid-run yet finished its work.
    const participants = buildAgentFusionParticipants([
      env(1, { type: "sub_agent", kind: "started", agentName: "Codex", subagentId: "codex-a" }, "codex-a"),
      env(2, { type: "tool_use", toolName: "Bash", toolUseId: "t1", input: {} }, "codex-a"),
      env(
        3,
        { type: "tool_result", toolUseId: "t1", output: "Cannot find module 'playwright'", isError: true },
        "codex-a",
        "env-2",
      ),
      env(4, { type: "message", role: "assistant", text: "done", model: "gpt-6.1-sol" }, "codex-a"),
      env(5, { type: "sub_agent", kind: "completed", agentName: "Codex", subagentId: "codex-a" }, "codex-a"),
    ]);

    expect(participants[0]?.status).toBe("completed");
  });

  test("marks a participant failed only when its terminal sub_agent event errored", () => {
    const participants = buildAgentFusionParticipants([
      env(1, { type: "sub_agent", kind: "started", agentName: "Claude", subagentId: "claude-a" }, "claude-a"),
      env(2, { type: "tool_use", toolName: "Read", toolUseId: "t1", input: {} }, "claude-a"),
      env(3, { type: "tool_result", toolUseId: "t1", output: "ok", isError: false }, "claude-a", "env-2"),
      env(4, { type: "sub_agent", kind: "errored", agentName: "Claude", subagentId: "claude-a" }, "claude-a"),
    ]);

    expect(participants[0]?.status).toBe("failed");
  });

  test("a participant the user stopped reads as stopped, not failed", () => {
    const participants = buildAgentFusionParticipants([
      env(1, { type: "sub_agent", kind: "started", agentName: "Codex", subagentId: "codex-a" }, "codex-a"),
      env(
        2,
        { type: "sub_agent", kind: "errored", agentName: "Codex", subagentId: "codex-a", failureCause: "Stopped" },
        "codex-a",
      ),
    ]);

    expect(participants[0]?.status).toBe("stopped");
  });

  test("counts file writes with deletedAt null in participant summaries", () => {
    const participants = buildAgentFusionParticipants([
      env(
        1,
        { type: "file_write", path: "src/app.ts", size: 42, mimeType: "text/typescript", deletedAt: null },
        "codex-a",
      ),
    ]);

    expect(participants[0]?.summary).toBe("1 file");
  });

  test("names a replay-only model by the model that ran, never its successor", () => {
    expect(agentFusionModelLabel("gpt-6.1-sol")).toBe("GPT-6.1 Sol");
    expect(agentFusionModelLabel("gpt-5.5")).toBe("GPT-5.5");
    expect(agentFusionModelLabel("gpt-5.6-sol")).toBe("GPT-5.6 Sol");
    expect(agentFusionModelLabel("claude-opus-5")).toBe("Opus 5");
    expect(agentFusionModelLabel("claude-opus-4-8")).toBe("Opus 4.8");
  });
});
