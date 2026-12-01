import { describe, expect, test } from "bun:test";
import {
  estimateUnreportedTurnUsage,
  reportsUsageOnlyAtTurnEnd,
  type TranscriptSizeRow,
} from "../unreported-turn-usage-estimate.ts";

function row(seq: number, role: string, messageType: string, chars: number): TranscriptSizeRow {
  return { seq, role, messageType, chars };
}

describe("estimateUnreportedTurnUsage", () => {
  test("sizes each model call by the conversation it was sent and counts the turn's own output", () => {
    const rows = [
      row(1, "user", "message", 400), // earlier turn
      row(2, "assistant", "message", 400),
      row(3, "user", "message", 80), // this turn's prompt
      row(4, "assistant", "thinking", 40), // call 1 sent rows 1-3: 880 chars
      row(5, "assistant", "message", 120),
      row(6, "assistant", "tool_use", 60),
      row(7, "tool", "tool_result", 2000),
      row(8, "assistant", "message", 200), // call 2 sent rows 1-7 minus thinking: 3060 chars
    ];
    expect(estimateUnreportedTurnUsage({ rows, turnSeq: 3, contextFromSeq: 0 })).toEqual({
      modelCalls: 2,
      inputTokens: Math.ceil((880 + 3060) / 4),
      outputTokens: Math.ceil((40 + 120 + 60 + 200) / 4),
    });
  });

  test("tool calls in one response are one model call", () => {
    const rows = [
      row(1, "user", "message", 100),
      row(2, "assistant", "tool_use", 40),
      row(3, "assistant", "tool_use", 40),
      row(4, "tool", "tool_result", 400),
      row(5, "tool", "tool_result", 400),
    ];
    expect(estimateUnreportedTurnUsage({ rows, turnSeq: 1, contextFromSeq: 0 })?.modelCalls).toBe(1);
  });

  test("the conversation starts at the newest compaction boundary", () => {
    const rows = [
      row(1, "user", "message", 10_000),
      row(2, "system", "compact_boundary", 300),
      row(3, "user", "message", 100),
      row(4, "assistant", "message", 20),
    ];
    expect(estimateUnreportedTurnUsage({ rows, turnSeq: 3, contextFromSeq: 2 })?.inputTokens).toBe(Math.ceil(400 / 4));
  });

  test("the next user message ends the turn", () => {
    const rows = [
      row(1, "user", "message", 100),
      row(2, "assistant", "message", 40),
      row(3, "user", "message", 100),
      row(4, "assistant", "message", 4_000),
    ];
    expect(estimateUnreportedTurnUsage({ rows, turnSeq: 1, contextFromSeq: 0 })?.outputTokens).toBe(10);
  });

  test("a turn that stored no model output has nothing to estimate", () => {
    const rows = [row(1, "user", "message", 100), row(2, "system", "lifecycle", 50), row(3, "system", "error", 80)];
    expect(estimateUnreportedTurnUsage({ rows, turnSeq: 1, contextFromSeq: 0 })).toBeNull();
  });
});

describe("reportsUsageOnlyAtTurnEnd", () => {
  test("admits Cursor alone: Claude and Codex report a running total, OpenCode per call", () => {
    expect(reportsUsageOnlyAtTurnEnd("cursor")).toBe(true);
    for (const provider of ["claude", "codex", "opencode"] as const) {
      expect(reportsUsageOnlyAtTurnEnd(provider)).toBe(false);
    }
  });
});
