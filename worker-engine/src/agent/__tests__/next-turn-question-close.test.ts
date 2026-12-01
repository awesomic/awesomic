import { describe, expect, test } from "bun:test";
import { QUESTION_NEXT_TURN_TOOL_RESULT, SOMIC_QUESTION_TOOL } from "../capabilities/question-tool.ts";
import { SOMIC_TRENDS_SUBMIT_TOOL } from "../capabilities/trends-submit-draft.ts";
import {
  isNextTurnQuestionToolResult,
  isQuestionToolName,
  questionToolCallKey,
  shouldCloseProviderAfterNextTurnQuestion,
} from "../next-turn-question-close.ts";

describe("next-turn question close", () => {
  const questionToolUseIds = new Set(["\u0000question-1"]);
  test.each([
    ["Claude text blocks", [{ type: "text", text: QUESTION_NEXT_TURN_TOOL_RESULT }]],
    ["Codex MCP wrapper", { content: [{ type: "text", text: QUESTION_NEXT_TURN_TOOL_RESULT }] }],
    [
      "Cursor MCP result",
      { success: { content: [{ text: { text: QUESTION_NEXT_TURN_TOOL_RESULT } }], isError: false } },
    ],
    ["OpenCode string", QUESTION_NEXT_TURN_TOOL_RESULT],
  ])("recognises the %s tool-result output", (_providerShape, output) => {
    expect(
      isNextTurnQuestionToolResult(
        {
          type: "tool_result",
          toolUseId: "question-1",
          output,
          isError: false,
        },
        questionToolUseIds,
      ),
    ).toBe(true);
  });

  test.each([
    ["partial text", `${QUESTION_NEXT_TURN_TOOL_RESULT.slice(0, 20)}...`, false],
    ["other text", "The user answered already.", false],
    ["live answer", "The user selected: Continue", false],
    ["errored result", QUESTION_NEXT_TURN_TOOL_RESULT, true],
    ["unrelated event", undefined, false],
  ] as const)("rejects %s", (_case, output, isError) => {
    expect(
      isNextTurnQuestionToolResult(
        output === undefined
          ? { type: "message", role: "assistant", text: QUESTION_NEXT_TURN_TOOL_RESULT }
          : { type: "tool_result", toolUseId: "question-1", output, isError },
        questionToolUseIds,
      ),
    ).toBe(false);
  });

  test("does not arm for an unrelated tool with the identical output", () => {
    expect(
      isNextTurnQuestionToolResult(
        { type: "tool_result", toolUseId: "bash-1", output: QUESTION_NEXT_TURN_TOOL_RESULT, isError: false },
        questionToolUseIds,
      ),
    ).toBe(false);
  });

  test("matches only the registered question tool names", () => {
    expect(isQuestionToolName(SOMIC_QUESTION_TOOL)).toBe(true);
    expect(isQuestionToolName(SOMIC_TRENDS_SUBMIT_TOOL)).toBe(true);
    expect(isQuestionToolName("mcp__trends__other")).toBe(false);
    expect(isQuestionToolName("Read")).toBe(false);
  });

  test("keeps identical tool ids isolated by subagent and arms the owning subagent", () => {
    const subagentQuestionIds = new Set([questionToolCallKey("child-a", "question-1")]);
    const result = (subagentId: string) => ({
      type: "tool_result" as const,
      toolUseId: "question-1",
      output: QUESTION_NEXT_TURN_TOOL_RESULT,
      isError: false,
      subagentId,
    });

    expect(isNextTurnQuestionToolResult(result("child-b"), subagentQuestionIds)).toBe(false);
    expect(isNextTurnQuestionToolResult(result("child-a"), subagentQuestionIds)).toBe(true);
  });

  test.each([
    ["sandbox completion after the result", true, true, "session.completed", true],
    ["host completion after the result", false, true, "session.completed", false],
    ["sandbox completion without the result", true, false, "session.completed", false],
    ["sandbox error after the result", true, true, "session.error", false],
    ["sandbox budget stop after the result", true, true, "session.budget_exceeded", false],
  ] as const)("%s: close=%s", (_case, sandboxed, observed, terminalType, expected) => {
    expect(
      shouldCloseProviderAfterNextTurnQuestion({
        sandboxed,
        nextTurnQuestionObserved: observed,
        terminalType,
      }),
    ).toBe(expected);
  });
});
