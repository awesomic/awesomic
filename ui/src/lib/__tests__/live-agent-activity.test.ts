import { describe, expect, it } from "bun:test";
import {
  AGENT_ACTIVITY_EVENT,
  AGENT_ACTIVITY_PHASE_THINKING,
  AGENT_ACTIVITY_PHASE_TOOL,
  type AgentEventEnvelope,
  type AgentEventPayload,
  parseAgentActivityEvent,
} from "../../api/agent-session";
import { snakeToCamel } from "../../api/case";
import {
  isLiveTurnId,
  LIVE_TOOL_PHASE_PRECEDING_ROW_GRACE_MS,
  type LiveAgentActivity,
  liveActivityFromEvent,
  settleLiveActivity,
} from "../live-agent-activity";
import { LIVE_AGENT_READY_LABEL, liveActivityLabel, liveActivityNow } from "../live-agent-activity-label";

function envelope(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `event-${seq}`,
    sessionId: "session-1",
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: `2026-11-20T12:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}

const PROVIDER_INIT = {
  provider: "claude" as const,
  model: "claude-sonnet-5",
  toolCount: 34,
  toolNames: [],
  mcpServerCount: 2,
  mcpServerNames: ["browser", "quality"],
};
const THINKING: LiveAgentActivity = { phase: "thinking" };
/** When the page received a tool phase, on the test clock. */
const T0 = 1_000_000;
const toolPhase = (toolName: string, receivedAtMs = T0): LiveAgentActivity => ({
  phase: "tool",
  toolName,
  receivedAtMs,
});
const READY: LiveAgentActivity = { phase: "ready" };

describe("agent.activity wire event", () => {
  it("pins the wire literals mirrored from the worker", () => {
    expect(AGENT_ACTIVITY_EVENT).toBe("agent.activity");
    expect(AGENT_ACTIVITY_PHASE_THINKING).toBe("thinking");
    expect(AGENT_ACTIVITY_PHASE_TOOL).toBe("tool");
  });

  it("parses the snake_case wire payload after the API case conversion", () => {
    const tool = parseAgentActivityEvent(
      snakeToCamel({
        type: "agent.activity",
        session_id: "s-1",
        turn_id: "t-1",
        phase: "tool",
        tool_name: "WebSearch",
      }),
    );
    expect(liveActivityFromEvent(tool, T0)).toEqual(toolPhase("WebSearch"));
    const thinking = parseAgentActivityEvent(
      snakeToCamel({ type: "agent.activity", session_id: "s-1", turn_id: "t-1", phase: "thinking" }),
    );
    expect(liveActivityFromEvent(thinking, T0)).toEqual(THINKING);
  });

  it("rejects an event that names no turn", () => {
    expect(() => parseAgentActivityEvent({ type: "agent.activity", sessionId: "s-1", phase: "thinking" })).toThrow();
    expect(() =>
      parseAgentActivityEvent({ type: "agent.activity", sessionId: "s-1", turnId: "", phase: "thinking" }),
    ).toThrow();
  });

  it("rejects an unknown phase and a tool phase without a tool name", () => {
    expect(() =>
      parseAgentActivityEvent({ type: "agent.activity", sessionId: "s-1", turnId: "t-1", phase: "writing" }),
    ).toThrow();
    expect(() =>
      parseAgentActivityEvent({ type: "agent.activity", sessionId: "s-1", turnId: "t-1", phase: "tool" }),
    ).toThrow();
    expect(() =>
      parseAgentActivityEvent({ type: "agent.activity", sessionId: "s-1", turnId: "t-1", phase: "tool", toolName: "" }),
    ).toThrow();
  });
});

describe("settleLiveActivity", () => {
  it("turns the first-turn provider-init row into 'ready' and never downgrades a live phase", () => {
    const init = envelope(2, { type: "lifecycle", status: "running", providerInit: PROVIDER_INIT });
    expect(settleLiveActivity(null, [init])).toEqual(READY);
    expect(settleLiveActivity(THINKING, [init])).toBe(THINKING);
  });

  it("keeps the phase across running rows that carry no news", () => {
    const current: LiveAgentActivity = toolPhase("Read");
    expect(settleLiveActivity(current, [envelope(3, { type: "lifecycle", status: "running" })])).toBe(current);
    expect(settleLiveActivity(null, [envelope(3, { type: "lifecycle", status: "running" })])).toBeNull();
  });

  it("clears when the durable block arrives", () => {
    expect(settleLiveActivity(THINKING, [envelope(4, { type: "thinking", text: "Planning the page" })])).toBeNull();
    expect(
      settleLiveActivity(toolPhase("Write"), [
        envelope(4, { type: "tool_use", toolName: "Write", toolUseId: "toolu_1", input: {} }),
      ]),
    ).toBeNull();
    expect(settleLiveActivity(READY, [envelope(4, { type: "message", role: "assistant", text: "Done" })])).toBeNull();
  });

  it("a thinking or text row written just before the tool never wipes the tool's phase", () => {
    // Real order: the tool phase reaches the page first; the CLI persists the block before it 4–12 ms later.
    const tool = toolPhase("Write");
    const justAfter = T0 + 10;
    expect(settleLiveActivity(tool, [envelope(4, { type: "thinking", text: "Plan the page" })], justAfter)).toBe(tool);
    expect(
      settleLiveActivity(
        tool,
        [envelope(4, { type: "message", role: "assistant", text: "Creating the file now." })],
        justAfter,
      ),
    ).toBe(tool);
    expect(
      settleLiveActivity(
        tool,
        [envelope(4, { type: "thinking", text: "x" })],
        T0 + LIVE_TOOL_PHASE_PRECEDING_ROW_GRACE_MS,
      ),
    ).toBe(tool);
    expect(settleLiveActivity(READY, [envelope(4, { type: "thinking", text: "Plan the page" })], justAfter)).toBeNull();
    expect(
      settleLiveActivity(THINKING, [envelope(4, { type: "message", role: "assistant", text: "Done" })], justAfter),
    ).toBeNull();
  });

  it("a thinking or text row that lands after the window is newer than the tool and clears it", () => {
    // A cut tool stream retried as plain text: its answer must not leave the tool's label behind.
    const tool = toolPhase("Write");
    const later = T0 + 5_000;
    expect(
      settleLiveActivity(tool, [envelope(4, { type: "message", role: "assistant", text: "Done" })], later),
    ).toBeNull();
    expect(settleLiveActivity(tool, [envelope(4, { type: "thinking", text: "Next step" })], later)).toBeNull();
  });

  it("every other visible row clears a tool phase", () => {
    const tool: LiveAgentActivity = toolPhase("Bash");
    const rows: AgentEventPayload[] = [
      { type: "tool_result", toolUseId: "toolu_1", output: "ok", isError: false },
      { type: "file_write", path: "index.html", size: 10, mimeType: "text/html" },
      { type: "error", message: "boom", recoverable: false },
    ];
    for (const row of rows) expect(settleLiveActivity(tool, [envelope(4, row)])).toBeNull();
    expect(
      settleLiveActivity(THINKING, [
        envelope(4, { type: "tool_use", toolName: "Write", toolUseId: "toolu_1", input: {} }),
      ]),
    ).toBeNull();
  });

  it("clears on a new user message and whenever the turn stops running", () => {
    expect(settleLiveActivity(THINKING, [envelope(5, { type: "message", role: "user", text: "Next" })])).toBeNull();
    for (const status of ["idle", "error", "interrupted", "queued", "awaiting_user", "archived"] as const) {
      expect(settleLiveActivity(THINKING, [envelope(5, { type: "lifecycle", status })])).toBeNull();
    }
  });

  it("a later row in the same batch wins: init then thinking block leaves nothing to show", () => {
    expect(
      settleLiveActivity(null, [
        envelope(2, { type: "lifecycle", status: "running", providerInit: PROVIDER_INIT }),
        envelope(3, { type: "thinking", text: "Planning" }),
      ]),
    ).toBeNull();
  });
});

describe("isLiveTurnId", () => {
  const answer = (seq: number) =>
    envelope(seq, {
      type: "agent_answer",
      questionId: "q-1",
      selectedOptionIds: [],
      selectedOptions: [],
      text: "Blue",
    });

  it("accepts the newest root user message's id, and nothing before any turn", () => {
    expect(isLiveTurnId([], "event-1")).toBe(false);
    const helperMessage = { ...envelope(4, { type: "message", role: "user", text: "helper" }), subagentId: "agent-1" };
    const envelopes = [
      envelope(1, { type: "message", role: "user", text: "First" }),
      envelope(2, { type: "message", role: "assistant", text: "Done" }),
      envelope(3, { type: "message", role: "user", text: "Second" }),
      helperMessage,
      envelope(5, { type: "lifecycle", status: "running" }),
    ];
    expect(isLiveTurnId(envelopes, "event-3")).toBe(true);
    expect(isLiveTurnId(envelopes, "event-1")).toBe(false);
    expect(isLiveTurnId(envelopes, "event-4")).toBe(false);
  });

  it("accepts a question-resume turn, which runs under its answer's id", () => {
    const envelopes = [
      envelope(1, { type: "message", role: "user", text: "Build it" }),
      envelope(2, { type: "lifecycle", status: "idle" }),
      answer(3),
      envelope(4, { type: "lifecycle", status: "running" }),
    ];
    expect(isLiveTurnId(envelopes, "event-3")).toBe(true);
  });

  it("keeps the original turn when an answer arrives while it is still live", () => {
    const envelopes = [
      envelope(1, { type: "message", role: "user", text: "Build it" }),
      envelope(2, { type: "lifecycle", status: "running" }),
      answer(3),
    ];
    expect(isLiveTurnId(envelopes, "event-1")).toBe(true);
  });

  it("refuses an answer from before the newest user message", () => {
    const envelopes = [
      envelope(1, { type: "message", role: "user", text: "Build it" }),
      answer(2),
      envelope(3, { type: "message", role: "user", text: "Next" }),
    ];
    expect(isLiveTurnId(envelopes, "event-2")).toBe(false);
    expect(isLiveTurnId(envelopes, "event-3")).toBe(true);
  });
});

describe("live phase words", () => {
  it("the Summary's now line uses the card's own words for the started tool", () => {
    expect(liveActivityNow(READY)).toBe(LIVE_AGENT_READY_LABEL);
    expect(liveActivityNow(THINKING)).toBe("Thinking");
    expect(liveActivityNow(toolPhase("WebSearch"))).toBe("Searching the web");
    expect(liveActivityNow(toolPhase("Grep"))).toBe("Searching the code");
    expect(liveActivityNow(toolPhase("Read"))).toBe("Reading files");
    expect(liveActivityNow(toolPhase("Bash"))).toBe("Running a command");
  });

  it("the pending row says the same, still under way; ready is a state", () => {
    expect(liveActivityLabel(READY)).toBe("Agent ready");
    expect(liveActivityLabel(THINKING)).toBe("Thinking…");
    expect(liveActivityLabel(toolPhase("WebSearch"))).toBe("Searching the web…");
    expect(liveActivityLabel(toolPhase("generate_image"))).toBe("Creating an image…");
  });
});
