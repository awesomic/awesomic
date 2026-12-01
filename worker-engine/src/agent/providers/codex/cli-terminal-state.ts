import { isCodexRetryNotice } from "./event-mapper.ts";

/**
 * Tracks the terminal shape of one `codex exec --json` stream.
 *
 * Codex can emit `turn.completed` before its outer CLI process finishes. A
 * non-zero process exit after that event is only safe to preserve when the
 * provider actually produced a final assistant response after its last tool
 * result. Otherwise a commentary message followed by tool work can look like
 * a successful turn even though the user never received a final answer.
 */
export type CodexCliTerminalEvent = "completed" | "failed";

export interface CodexCliTerminalState {
  sequence: number;
  terminalEvent: CodexCliTerminalEvent | null;
  lastAssistantMessageSequence: number | null;
  lastToolResultSequence: number | null;
}

const CODEX_FOLLOW_UP_TOOL_RESULT_TYPES: ReadonlySet<string> = new Set([
  "command_execution",
  "mcp_tool_call",
  "web_search",
  "function_call",
  "custom_tool_call",
]);

export function createCodexCliTerminalState(): CodexCliTerminalState {
  return {
    sequence: 0,
    terminalEvent: null,
    lastAssistantMessageSequence: null,
    lastToolResultSequence: null,
  };
}

/** Records one parsed stdout JSON event without retaining provider text. */
export function observeCodexCliEvent(state: CodexCliTerminalState, raw: unknown): void {
  if (!raw || typeof raw !== "object") return;
  const event = raw as Record<string, unknown>;
  const type = typeof event.type === "string" ? event.type : typeof event.event === "string" ? event.event : "";

  if (type === "turn.completed" || type === "session.completed") {
    state.terminalEvent = "completed";
    return;
  }
  if (type === "turn.failed" || type === "thread.error" || type === "session.error" || type === "error") {
    // A retry notice is the CLI still working, exactly as the mapper reads it.
    if (isCodexRetryNotice(raw)) return;
    state.terminalEvent = "failed";
    return;
  }
  if (type !== "item.completed") return;

  const item = event.item;
  if (!item || typeof item !== "object") return;
  const record = item as Record<string, unknown>;
  const itemType = typeof record.type === "string" ? record.type : "";
  state.sequence += 1;

  if (itemType === "agent_message" && typeof record.text === "string" && record.text.trim().length > 0) {
    state.lastAssistantMessageSequence = state.sequence;
    return;
  }
  if (CODEX_FOLLOW_UP_TOOL_RESULT_TYPES.has(itemType)) {
    state.lastToolResultSequence = state.sequence;
  }
}

export function hasCodexCliFinalAssistantMessage(state: CodexCliTerminalState): boolean {
  if (state.terminalEvent !== "completed" || state.lastAssistantMessageSequence === null) return false;
  return state.lastToolResultSequence === null || state.lastAssistantMessageSequence > state.lastToolResultSequence;
}
