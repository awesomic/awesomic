import type { BudgetPauseSnapshot } from "./budget-pause-snapshot.ts";
import type { CreateQuestionInput, PendingAgentQuestion } from "./questions.ts";

/** Durable pending-question marker used only by the server-owned budget flow. */
export const SESSION_BUDGET_QUESTION_SOURCE = "studio:session-check-in";
export const SESSION_BUDGET_CONTINUE_OPTION_ID = "continue";
export const SESSION_BUDGET_WRAP_UP_OPTION_ID = "wrap_up";

export type SessionBudgetDecision = "continue" | "wrap_up";

export function buildBudgetDecisionQuestion(
  snapshot: BudgetPauseSnapshot,
): Pick<CreateQuestionInput, "toolUseId" | "header" | "question" | "options" | "multiSelect" | "allowFreeText"> {
  return {
    toolUseId: SESSION_BUDGET_QUESTION_SOURCE,
    header: "Paused to check in",
    question: `This task has been running for a while. Keep going?\n${progressLine(snapshot)}`,
    options: [
      {
        id: SESSION_BUDGET_CONTINUE_OPTION_ID,
        label: "Continue",
        description: "Resume from the current workspace state.",
      },
      {
        id: SESSION_BUDGET_WRAP_UP_OPTION_ID,
        label: "Wrap up with what's done",
        description: "Stop here and keep the completed work.",
      },
    ],
    multiSelect: false,
    allowFreeText: false,
  };
}

export function isSessionBudgetQuestion(question: Pick<PendingAgentQuestion, "toolUseId">): boolean {
  return question.toolUseId === SESSION_BUDGET_QUESTION_SOURCE;
}

export function sessionBudgetDecision(selectedOptionIds: readonly string[]): SessionBudgetDecision {
  if (selectedOptionIds.length !== 1) {
    throw new Error("Expected exactly one session budget decision");
  }
  if (selectedOptionIds[0] === SESSION_BUDGET_CONTINUE_OPTION_ID) return "continue";
  if (selectedOptionIds[0] === SESSION_BUDGET_WRAP_UP_OPTION_ID) return "wrap_up";
  throw new Error("Expected exactly one session budget decision");
}

export function buildBudgetWrapUpMessage(snapshot: BudgetPauseSnapshot): string {
  return [
    "Wrapped up with what's done.",
    "",
    section("Done", snapshot.completed, "No completed plan items were recorded."),
    "",
    section("Not done", snapshot.pending, "No pending plan items were recorded."),
    "",
    "Not verified:",
    "- Verification status was not recorded for this paused session.",
    "",
    section("Files", snapshot.files, "No produced files were recorded."),
  ].join("\n");
}

function progressLine(snapshot: BudgetPauseSnapshot): string {
  return `Progress: ${snapshot.completed.length} completed · ${snapshot.pending.length} pending · ${snapshot.files.length} files produced`;
}

function section(title: string, values: readonly string[], empty: string): string {
  return `${title}:\n${values.length > 0 ? values.map((value) => `- ${value}`).join("\n") : `- ${empty}`}`;
}
