import { QUESTION_NEXT_TURN_TOOL_RESULT, SOMIC_QUESTION_TOOL } from "./capabilities/question-tool.ts";
import { SOMIC_TRENDS_SUBMIT_TOOL } from "./capabilities/trends-submit-draft.ts";
import type { NormalizedEvent } from "./providers/normalized-event.ts";

type ProviderTerminalEventType = "session.completed" | "session.error" | "session.budget_exceeded";

function containsExactNextTurnQuestionResult(output: unknown): boolean {
  if (output === QUESTION_NEXT_TURN_TOOL_RESULT) return true;
  if (Array.isArray(output)) return output.some(containsExactNextTurnQuestionResult);
  if (!output || typeof output !== "object") return false;

  const record = output as Record<string, unknown>;
  if (record.type === "text" && record.text === QUESTION_NEXT_TURN_TOOL_RESULT) return true;
  return (
    containsExactNextTurnQuestionResult(record.content) ||
    containsExactNextTurnQuestionResult(record.success) ||
    containsExactNextTurnQuestionResult(record.text)
  );
}

export const questionToolCallKey = (subagentId: string | undefined, toolUseId: string) =>
  `${subagentId ?? ""}\u0000${toolUseId}`;

/** The tools that can show a next-turn question card: ask the user, and the Trends confirmation. */
export function isQuestionToolName(toolName: string): boolean {
  return toolName === SOMIC_QUESTION_TOOL || toolName === SOMIC_TRENDS_SUBMIT_TOOL;
}

export function isNextTurnQuestionToolResult(event: NormalizedEvent, questionToolUseIds: ReadonlySet<string>): boolean {
  return (
    event.type === "tool_result" &&
    !event.isError &&
    questionToolUseIds.has(questionToolCallKey(event.subagentId, event.toolUseId)) &&
    containsExactNextTurnQuestionResult(event.output)
  );
}

export function shouldCloseProviderAfterNextTurnQuestion(input: {
  sandboxed: boolean;
  nextTurnQuestionObserved: boolean;
  terminalType: ProviderTerminalEventType;
}): boolean {
  return input.sandboxed && input.nextTurnQuestionObserved && input.terminalType === "session.completed";
}
