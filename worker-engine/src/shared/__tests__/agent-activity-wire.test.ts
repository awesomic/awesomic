import { describe, expect, test } from "bun:test";
import {
  AGENT_ACTIVITY_EVENT,
  AGENT_ACTIVITY_PHASE_THINKING,
  AGENT_ACTIVITY_PHASE_TOOL,
  agentActivitySideEvent,
} from "../agent-activity-wire.ts";

describe("agent.activity wire", () => {
  test("pins the wire literals and the snake_case payload (parsed by ui/src/api/agent-session.ts)", () => {
    expect(AGENT_ACTIVITY_EVENT).toBe("agent.activity");
    expect(AGENT_ACTIVITY_PHASE_THINKING).toBe("thinking");
    expect(AGENT_ACTIVITY_PHASE_TOOL).toBe("tool");
    const scope = { sessionId: "S", turnId: "T" };
    expect(agentActivitySideEvent(scope, { phase: "thinking" })).toEqual({
      type: "agent.activity",
      payload: { type: "agent.activity", session_id: "S", turn_id: "T", phase: "thinking" },
    });
    expect(agentActivitySideEvent(scope, { phase: "tool", toolName: "mcp__studio__deploy_preview" })).toEqual({
      type: "agent.activity",
      payload: {
        type: "agent.activity",
        session_id: "S",
        turn_id: "T",
        phase: "tool",
        tool_name: "mcp__studio__deploy_preview",
      },
    });
  });
});
