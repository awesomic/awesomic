import { describe, expect, test } from "bun:test";
import {
  createCodexCliTerminalState,
  hasCodexCliFinalAssistantMessage,
  observeCodexCliEvent,
} from "../cli-terminal-state.ts";

describe("Codex CLI terminal state", () => {
  test("recognizes an assistant response after the final tool result", () => {
    const state = createCodexCliTerminalState();
    observeCodexCliEvent(state, { type: "item.completed", item: { type: "command_execution" } });
    observeCodexCliEvent(state, { type: "item.completed", item: { type: "agent_message", text: "Done." } });
    observeCodexCliEvent(state, { type: "turn.completed" });

    expect(state.terminalEvent).toBe("completed");
    expect(hasCodexCliFinalAssistantMessage(state)).toBe(true);
  });

  test("does not mistake commentary before a tool result for a final answer", () => {
    const state = createCodexCliTerminalState();
    observeCodexCliEvent(state, {
      type: "item.completed",
      item: { type: "agent_message", text: "I will inspect it." },
    });
    observeCodexCliEvent(state, { type: "item.completed", item: { type: "command_execution" } });
    observeCodexCliEvent(state, { type: "turn.completed" });

    expect(state.terminalEvent).toBe("completed");
    expect(hasCodexCliFinalAssistantMessage(state)).toBe(false);
  });

  test("records a terminal provider failure instead of a prior completion", () => {
    const state = createCodexCliTerminalState();
    observeCodexCliEvent(state, { type: "turn.completed" });
    observeCodexCliEvent(state, { type: "error", message: "late terminal failure" });

    expect(state.terminalEvent).toBe("failed");
    expect(hasCodexCliFinalAssistantMessage(state)).toBe(false);
  });

  test("a stream-retry notice is not a terminal event, but the give-up after it is", () => {
    const state = createCodexCliTerminalState();
    observeCodexCliEvent(state, {
      type: "error",
      message: "Reconnecting... 1/2 (stream disconnected before completion: idle timeout waiting for SSE)",
    });
    // The CLI can die right here. If the notice had counted as `failed`, the
    // adapters would read that as "the provider already reported its failure"
    // and end the turn with no error at all.
    expect(state.terminalEvent).toBeNull();

    observeCodexCliEvent(state, {
      type: "error",
      message: "stream disconnected before completion: idle timeout waiting for SSE",
    });
    expect(state.terminalEvent).toBe("failed");
  });
});
