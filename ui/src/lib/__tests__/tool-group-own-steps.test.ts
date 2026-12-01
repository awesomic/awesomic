import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { ownToolGroupSteps } from "../tool-group-own-steps";

function envelope(seq: number, content: Record<string, unknown>): AgentEventEnvelope {
  return {
    id: `envelope-${seq}`,
    sessionId: "session-1",
    seq,
    role: "assistant",
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    messageType: String(content.type),
    content,
  } as AgentEventEnvelope;
}

const callA = envelope(10, { type: "tool_use", toolName: "Read", toolUseId: "a", input: {} });
const text = envelope(11, { type: "message", text: "and the other file" });
const callB = envelope(12, { type: "tool_use", toolName: "Read", toolUseId: "b", input: {} });
const resultA = envelope(13, { type: "tool_result", toolUseId: "a", output: "ok", isError: false });

describe("ownToolGroupSteps", () => {
  it("leaves out a later group's call that sits inside the range before this group's result", () => {
    const steps = ownToolGroupSteps([callA, text, callB, resultA], {
      callCount: 1,
      thinkingCount: 0,
      subagentCount: 0,
    });
    expect(steps.map((step) => step.seq)).toEqual([10, 11, 13]);
  });

  it("keeps every step a group counts, thoughts and sub-agents included", () => {
    const thought = envelope(14, { type: "thinking", text: "hmm" });
    const child = envelope(15, { type: "sub_agent", kind: "started", agentName: "explorer" });
    const steps = ownToolGroupSteps([callA, thought, child, callB], {
      callCount: 2,
      thinkingCount: 1,
      subagentCount: 1,
    });
    expect(steps).toEqual([callA, thought, child, callB]);
  });
});
