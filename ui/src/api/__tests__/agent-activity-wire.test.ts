import { describe, expect, test } from "bun:test";
import { agentActivitySideEvent } from "../../../../worker-engine/src/shared/agent-activity-wire.ts";
import { AGENT_ACTIVITY_EVENT, parseAgentActivityEvent } from "../agent-session";
import { snakeToCamel } from "../case";

/**
 * The worker builds `agent.activity`; this page parses it. Both halves are run
 * here, through the same JSON hop and case conversion the SSE stream applies, so
 * a field renamed on either side fails this test instead of silently dropping
 * every live phase. The worker half pins the same literals in
 * `worker-engine/src/shared/__tests__/agent-activity-wire.test.ts`.
 */
function overTheWire(event: ReturnType<typeof agentActivitySideEvent>) {
  return parseAgentActivityEvent(snakeToCamel(JSON.parse(JSON.stringify(event.payload)) as unknown));
}

describe("agent.activity across the worker and the page", () => {
  const scope = { sessionId: "session-1", turnId: "turn-1" };

  test("a thinking phase arrives with its session and turn", () => {
    const event = agentActivitySideEvent(scope, { phase: "thinking" });
    expect(event.type).toBe(AGENT_ACTIVITY_EVENT);
    expect(overTheWire(event)).toEqual({
      type: AGENT_ACTIVITY_EVENT,
      sessionId: "session-1",
      turnId: "turn-1",
      phase: "thinking",
    });
  });

  test("a tool phase arrives with the tool's name", () => {
    expect(
      overTheWire(agentActivitySideEvent(scope, { phase: "tool", toolName: "mcp__studio__deploy_preview" })),
    ).toEqual({
      type: AGENT_ACTIVITY_EVENT,
      sessionId: "session-1",
      turnId: "turn-1",
      phase: "tool",
      toolName: "mcp__studio__deploy_preview",
    });
  });
});
