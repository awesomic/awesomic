import { describe, expect, test } from "bun:test";
import {
  MAX_CONCURRENT_RUN_AGENT_CALLS,
  MAX_RUN_AGENT_ATTEMPTS_PER_TURN,
  MAX_RUN_AGENT_CALLS_PER_TURN,
  parseRunAgentCall,
  parseRunAgentOutcome,
  parseRunAgentRequest,
  RUN_AGENT_PROMPT_MAX,
  RUN_AGENT_TOOL,
  RUN_AGENT_TOOL_DESCRIPTION,
  runAgentPermittedModelsNote,
  runAgentToolResult,
} from "../contract.ts";

/**
 * Claude Code shows the model only this many characters of an MCP tool's
 * description (its `CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH` default, checked in
 * the 2.1.286 and 2.1.287 binaries around the sandbox's 2.1.293) and replaces the
 * rest with "… [truncated]".
 */
const CLAUDE_CODE_MCP_DESCRIPTION_MAX = 2048;

describe("run_agent contract", () => {
  test("the turn's models note names every model, or says to do the work alone when none is left", () => {
    const models = [
      "gpt-6.1-sol",
      "gpt-6-astra",
      "gpt-5.6-terra",
      "gpt-6-luna",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "z-ai/glm-5.3",
    ];
    expect(runAgentPermittedModelsNote(models, { isolatedOnly: false })).toBe(
      "Sub-agents: `run_agent` can start only these models in this turn: gpt-6.1-sol, gpt-6-astra, gpt-5.6-terra, gpt-6-luna, claude-opus-5-5, claude-sonnet-5-5, z-ai/glm-5.3. Pass one of them as `run_agent`'s `model` (an agent's default may not be one of them); any other is refused. These ids are for `run_agent` only: a built-in sub-agent tool (such as Claude's Agent tool) takes only the model names its own schema lists.",
    );
    expect(runAgentPermittedModelsNote(["claude-opus-5-5"], { isolatedOnly: true })).toBe(
      "Sub-agents: `run_agent` can start only these models in this turn: claude-opus-5-5. Pass one of them as `run_agent`'s `model` (an agent's default may not be one of them); any other is refused. A sub-agent cannot work in this chat's folder, so also pass `isolated: true`. These ids are for `run_agent` only: a built-in sub-agent tool (such as Claude's Agent tool) takes only the model names its own schema lists.",
    );
    expect(runAgentPermittedModelsNote([], { isolatedOnly: false })).toBe(
      "Sub-agents: `run_agent` cannot start any model in this turn, so do the work yourself.",
    );
  });

  test("the note's ids are scoped to run_agent, so Claude does not pass them to its built-in Agent tool", () => {
    for (const isolatedOnly of [false, true]) {
      const note = runAgentPermittedModelsNote(["claude-opus-5-5", "claude-sonnet-5-5"], { isolatedOnly });
      // An unscoped "as `model`" is what Claude applied to its Agent tool, whose
      // `model` takes only its own short names (sonnet, opus, haiku, fable).
      expect(note).not.toContain("as `model`");
      expect(note).toContain("Pass one of them as `run_agent`'s `model`");
      expect(note).toEndWith(
        "These ids are for `run_agent` only: a built-in sub-agent tool (such as Claude's Agent tool) takes only the model names its own schema lists.",
      );
    }
  });

  test("the agent-facing tool name is pinned", () => {
    expect(RUN_AGENT_TOOL).toBe("mcp__agents__run_agent");
  });

  test("parses a request: defaults to the shared folder, trims the model, ignores unknown fields", () => {
    expect(parseRunAgentRequest({ prompt: "review", model: " gpt-6.1-sol ", effort: "high", extra: 1 })).toEqual({
      ok: true,
      value: { prompt: "review", model: "gpt-6.1-sol", effort: "high", isolated: false },
    });
    expect(parseRunAgentRequest({ prompt: "review", agent: "opencode", isolated: true })).toEqual({
      ok: true,
      value: { prompt: "review", agent: "opencode", isolated: true },
    });
  });

  test("refuses malformed requests with a reason the agent can act on", () => {
    for (const raw of [
      null,
      "review",
      {},
      { prompt: "   " },
      { prompt: "x".repeat(RUN_AGENT_PROMPT_MAX + 1) },
      { prompt: "x", agent: "gemini" },
      { prompt: "x", model: "" },
      { prompt: "x", model: 5 },
      { prompt: "x", effort: "max" },
      { prompt: "x", isolated: "yes" },
    ]) {
      const parsed = parseRunAgentRequest(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(/run_agent/);
    }
  });

  test("a call with agent_id alone waits for that sub-agent; anything else starts one", () => {
    expect(parseRunAgentCall({ agent_id: " child-1 " })).toEqual({ ok: true, value: { agent_id: "child-1" } });
    expect(parseRunAgentCall({ prompt: "review" })).toEqual({ ok: true, value: { prompt: "review", isolated: false } });
    for (const raw of [
      { agent_id: "" },
      { agent_id: 5 },
      { agent_id: "x".repeat(121) },
      { agent_id: "a", prompt: "b" },
      { agent_id: "a", model: "gpt-6.1-sol" },
      { agent_id: "a", isolated: true },
    ]) {
      const parsed = parseRunAgentCall(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(/run_agent/);
    }
  });

  test("parses outcomes strictly", () => {
    const ok = {
      ok: true,
      result: { status: "completed", text: "done", provider: "codex", model: null, files_changed: ["a.html"] },
    };
    expect(parseRunAgentOutcome(ok)).toEqual(ok as never);
    expect(parseRunAgentOutcome({ ok: false, error: "no" })).toEqual({ ok: false, error: "no" });
    expect(parseRunAgentOutcome({ ok: true, result: { ...ok.result, status: "queued" } })).toBeNull();
    expect(parseRunAgentOutcome({ ok: true, result: { ...ok.result, provider: "gemini" } })).toBeNull();
    expect(parseRunAgentOutcome({ ok: true, result: { ...ok.result, files_changed: [1] } })).toBeNull();
    expect(parseRunAgentOutcome({ ok: false })).toBeNull();
    const running = {
      ok: true,
      result: { status: "running", agent_id: "child-1", text: "", provider: "codex", model: null },
    };
    expect(parseRunAgentOutcome(running)).toEqual(running as never);
    expect(parseRunAgentOutcome({ ok: true, result: { ...running.result, agent_id: "" } })).toBeNull();
    // The remaining starts cross workers with the answer; a malformed count is no outcome.
    const counted = { ok: true, result: { ...running.result, starts_left: 5 } };
    expect(parseRunAgentOutcome(counted)).toEqual(counted as never);
    for (const starts_left of [-1, 1.5, "5", null]) {
      expect(parseRunAgentOutcome({ ok: true, result: { ...running.result, starts_left } })).toBeNull();
    }
  });

  test("the turn's other sub-agents cross workers with an answer; a malformed list is no outcome", () => {
    const running = {
      ok: true,
      result: { status: "running", agent_id: "child-2", text: "", provider: "codex", model: null, starts_left: 6 },
    };
    const listed = {
      ok: true,
      result: { ...running.result, other_sub_agents: [{ agent_id: "child-1", status: "completed" }] },
    };
    expect(parseRunAgentOutcome(listed)).toEqual(listed as never);
    for (const other_sub_agents of [
      [{ agent_id: "child-1", status: "queued" }],
      [{ agent_id: "", status: "completed" }],
      [{ status: "completed" }],
      ["child-1"],
      { agent_id: "child-1", status: "completed" },
    ]) {
      expect(parseRunAgentOutcome({ ok: true, result: { ...running.result, other_sub_agents } })).toBeNull();
    }
  });

  test("a queued sibling crosses workers as running with its queued seconds; a malformed count is no outcome", () => {
    const running = {
      ok: true,
      result: { status: "running", agent_id: "child-1", text: "", provider: "codex", model: null },
    };
    const queued = {
      ok: true,
      result: {
        ...running.result,
        other_sub_agents: [{ agent_id: "child-2", status: "running", queued_for_seconds: 725 }],
      },
    };
    expect(parseRunAgentOutcome(queued)).toEqual(queued as never);
    for (const queued_for_seconds of [-1, 1.5, "725", null]) {
      const other_sub_agents = [{ agent_id: "child-2", status: "running", queued_for_seconds }];
      expect(parseRunAgentOutcome({ ok: true, result: { ...running.result, other_sub_agents } })).toBeNull();
    }
    // Only a sub-agent that has not started queues: a settled one carrying it is no outcome.
    for (const status of ["interrupted", "completed", "failed", "timed_out"]) {
      const other_sub_agents = [{ agent_id: "child-2", status, queued_for_seconds: 725 }];
      expect(parseRunAgentOutcome({ ok: true, result: { ...running.result, other_sub_agents } })).toBeNull();
    }
  });

  test("the description says a dropped wait, in the words Codex reports it, is waited again", () => {
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain(
      "if a wait fails or drops (e.g. `Transport closed`), wait again with the same `agent_id`",
    );
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain("other_sub_agents (wait for any listed one whose answer you lack)");
  });

  test("a refusal is an error result; a run's own status travels in the JSON", () => {
    expect(runAgentToolResult({ ok: false, error: "not allowed" })).toEqual({
      content: [{ type: "text", text: "not allowed" }],
      isError: true,
    });
    const result = { status: "failed", text: "boom", provider: "claude", model: "claude-sonnet-5-5" } as const;
    expect(runAgentToolResult({ ok: true, result })).toEqual({
      content: [{ type: "text", text: JSON.stringify(result) }],
    });
  });

  test("the whole description reaches a Claude agent: it fits Claude Code's MCP description cut", () => {
    expect(RUN_AGENT_TOOL_DESCRIPTION.length).toBeLessThanOrEqual(CLAUDE_CODE_MCP_DESCRIPTION_MAX);
  });

  test("the per-turn limits come first, from the constants the turn enforces, with what counts", () => {
    const limit = `at most ${MAX_RUN_AGENT_CALLS_PER_TURN} sub-agents in total and run ${MAX_CONCURRENT_RUN_AGENT_CALLS} at once`;
    const sentences = RUN_AGENT_TOOL_DESCRIPTION.split(/(?<=\.) /);
    // Right after the one-line purpose, before any usage detail the agent plans with.
    expect(sentences[1]).toContain(limit);
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain("Every start that launches one counts");
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain(
      "waits, a repeat of a start you have not waited on yet, and refused starts do not",
    );
    expect(RUN_AGENT_TOOL_DESCRIPTION).toContain(`at most ${MAX_RUN_AGENT_ATTEMPTS_PER_TURN} start calls in all`);
  });
});
