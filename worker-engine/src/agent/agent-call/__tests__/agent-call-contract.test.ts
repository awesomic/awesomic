import { describe, expect, test } from "bun:test";
import { AGENT_TAGS, createAgentCallInput, isAgentCallMode, isAgentCallStatus } from "../contract.ts";

describe("AgentCall contract", () => {
  test("the two typed composer tags start their own providers", () => {
    expect(AGENT_TAGS).toEqual({ codex: { provider: "codex" }, claude: { provider: "claude" } });
  });

  test("keys child calls by provider: all four registered providers, read-only by default", () => {
    for (const provider of ["claude", "codex", "cursor", "opencode"] as const) {
      expect(createAgentCallInput({ occurrenceId: `occ-${provider}`, provider, prompt: "go" })).toMatchObject({
        provider,
        mode: "read_only",
        depth: 0,
      });
    }
    expect(() => createAgentCallInput({ occurrenceId: "occ-x", provider: "neo" as never, prompt: "go" })).toThrow(
      "Unknown AgentCall provider",
    );
  });

  test("rejects unknown modes at the boundary", () => {
    expect(isAgentCallMode("read_only")).toBe(true);
    expect(isAgentCallMode("workspace_write")).toBe(true);
    expect(isAgentCallMode("danger")).toBe(false);
    expect(isAgentCallStatus("timed_out")).toBe(true);
    expect(isAgentCallStatus("queued")).toBe(false);
  });

  test("normalizes input with default mode and max depth", () => {
    expect(
      createAgentCallInput({
        occurrenceId: "occ-1",
        provider: "codex",
        prompt: "review this",
      }),
    ).toMatchObject({
      occurrenceId: "occ-1",
      provider: "codex",
      prompt: "review this",
      mode: "read_only",
      depth: 0,
    });
  });

  test("accepts provider-owned models and rejects mismatches", () => {
    expect(
      createAgentCallInput({
        occurrenceId: "occ-1",
        provider: "codex",
        prompt: "review",
        model: "gpt-6.1-sol",
      }).model,
    ).toBe("gpt-6.1-sol");

    expect(() =>
      createAgentCallInput({
        occurrenceId: "occ-2",
        provider: "codex",
        prompt: "review",
        model: "claude-opus-5",
      }),
    ).toThrow("model is not supported for provider");

    expect(() =>
      createAgentCallInput({
        occurrenceId: "occ-3",
        provider: "claude",
        prompt: "review",
        model: "claude-fable-5",
      }),
    ).toThrow("model is not selectable for new turns");
  });

  test("blocks nested depth above Release 1 limit", () => {
    expect(() =>
      createAgentCallInput({
        occurrenceId: "occ-1",
        provider: "codex",
        prompt: "review this",
        depth: 2,
      }),
    ).toThrow("AgentCall recursion depth exceeded");
  });
});
