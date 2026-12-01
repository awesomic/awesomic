import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import { buildSubAgentRuns } from "../sub-agent-runs";
import { SUB_AGENT_STOPPED_CAUSE } from "../sub-agent-status";

const CHILD = "4b8f7d2e-0000-4000-8000-000000000001";

function env(seq: number, content: AgentEventPayload, subagentId: string | null = null): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "tool_result" ? "tool" : content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId,
    createdAt: `2026-06-29T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

function lifecycle(seq: number, kind: "started" | "completed" | "errored", extra: Partial<AgentEventPayload> = {}) {
  return env(seq, {
    type: "sub_agent",
    kind,
    agentName: "Codex",
    subagentId: CHILD,
    model: "gpt-5.5",
    ...extra,
  } as AgentEventPayload);
}

const toolUse = env(2, { type: "tool_use", toolUseId: "t1", toolName: "Read", input: {} } as AgentEventPayload, CHILD);
const reply = env(3, { type: "message", role: "assistant", text: " Found 3 bugs. " } as AgentEventPayload, CHILD);

describe("buildSubAgentRuns", () => {
  test("a started child is running with its steps and no end time", () => {
    const [run] = buildSubAgentRuns([lifecycle(1, "started"), toolUse]);
    expect(run?.status).toBe("running");
    expect(run?.provider).toBe("codex");
    expect(run?.agentName).toBe("Codex");
    expect(run?.steps).toEqual([toolUse]);
    expect(run?.endedAtMs).toBeNull();
    expect(run?.startedAtMs).toBe(Date.parse("2026-06-29T12:00:01.000Z"));
  });

  test("a completed child reports done, its elapsed span, and its final reply", () => {
    const [run] = buildSubAgentRuns([lifecycle(1, "started"), toolUse, reply, lifecycle(9, "completed")]);
    expect(run?.status).toBe("completed");
    expect(run?.finalAnswer).toBe("Found 3 bugs.");
    expect((run?.endedAtMs ?? 0) - (run?.startedAtMs ?? 0)).toBe(8_000);
    expect(run?.failureCause).toBeNull();
  });

  test("a user stop is stopped, a real error is failed with its cause", () => {
    const [stopped] = buildSubAgentRuns([
      lifecycle(1, "started"),
      lifecycle(2, "errored", { failureCause: SUB_AGENT_STOPPED_CAUSE }),
    ]);
    expect(stopped?.status).toBe("stopped");
    expect(stopped?.failureCause).toBeNull();
    const [failed] = buildSubAgentRuns([
      lifecycle(1, "started"),
      lifecycle(2, "errored", { failureCause: "Timed out" }),
    ]);
    expect(failed?.status).toBe("failed");
    expect(failed?.failureCause).toBe("Timed out");
  });

  test("a Cursor route shows its execution provider; OpenCode maps by name", () => {
    const [cursor] = buildSubAgentRuns([lifecycle(1, "started", { agentName: "Cursor", executionProvider: "cursor" })]);
    expect(cursor?.provider).toBe("cursor");
    const [opencode] = buildSubAgentRuns([lifecycle(1, "started", { agentName: "OpenCode" })]);
    expect(opencode?.provider).toBe("opencode");
  });

  test("Fusion children and subagent rows without a lifecycle event are not runs", () => {
    const fusion = env(
      1,
      { type: "tool_use", toolUseId: "f", toolName: "Read", input: {} } as AgentEventPayload,
      "codex-1",
    );
    expect(buildSubAgentRuns([fusion, toolUse])).toEqual([]);
  });

  test("a message followed by more tool calls is narration, not the reply, unless the child completed", () => {
    const narration = env(
      3,
      { type: "message", role: "assistant", text: "Let me check the config." } as AgentEventPayload,
      CHILD,
    );
    const laterTool = env(
      4,
      { type: "tool_use", toolUseId: "t2", toolName: "Bash", input: {} } as AgentEventPayload,
      CHILD,
    );
    const [running] = buildSubAgentRuns([lifecycle(1, "started"), toolUse, narration, laterTool]);
    expect(running?.finalAnswer).toBeNull();
    expect(running?.finalEnvelope).toBeNull();
    const [done] = buildSubAgentRuns([
      lifecycle(1, "started"),
      toolUse,
      narration,
      laterTool,
      lifecycle(5, "completed"),
    ]);
    expect(done?.finalAnswer).toBe("Let me check the config.");
    expect(done?.finalEnvelope).toBe(narration);
    const [answered] = buildSubAgentRuns([lifecycle(1, "started"), laterTool, reply]);
    expect(answered?.finalAnswer).toBe("Found 3 bugs.");
    expect(answered?.finalEnvelope).toBe(reply);
  });
});
