import { describe, expect, test } from "bun:test";
import {
  buildBudgetDecisionQuestion,
  buildBudgetWrapUpMessage,
  SESSION_BUDGET_CONTINUE_OPTION_ID,
  SESSION_BUDGET_QUESTION_SOURCE,
  SESSION_BUDGET_WRAP_UP_OPTION_ID,
  sessionBudgetDecision,
} from "../budget-question.ts";

const SNAPSHOT = {
  completed: ["Drafted the homepage", "Checked responsive layout"],
  pending: ["Run browser QA"],
  files: ["index.html", "styles.css"],
};

describe("session budget decision question", () => {
  test("builds a provider-hidden Continue/Wrap up question with a truthful progress line", () => {
    const question = buildBudgetDecisionQuestion(SNAPSHOT);

    expect(SESSION_BUDGET_QUESTION_SOURCE).toBe("studio:session-check-in");
    expect(question).toEqual({
      toolUseId: SESSION_BUDGET_QUESTION_SOURCE,
      header: "Paused to check in",
      question:
        "This task has been running for a while. Keep going?\nProgress: 2 completed · 1 pending · 2 files produced",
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
    });
    expect(JSON.stringify(question)).not.toMatch(/\$|budget|usd|10/i);
  });

  test("accepts exactly one named decision", () => {
    expect(sessionBudgetDecision([SESSION_BUDGET_CONTINUE_OPTION_ID])).toBe("continue");
    expect(sessionBudgetDecision([SESSION_BUDGET_WRAP_UP_OPTION_ID])).toBe("wrap_up");
    expect(() => sessionBudgetDecision([])).toThrow("one session budget decision");
    expect(() => sessionBudgetDecision([SESSION_BUDGET_CONTINUE_OPTION_ID, SESSION_BUDGET_WRAP_UP_OPTION_ID])).toThrow(
      "one session budget decision",
    );
  });

  test("builds a worker-authored handoff without money or invented verification", () => {
    const message = buildBudgetWrapUpMessage(SNAPSHOT);

    expect(message).toContain("Done:\n- Drafted the homepage\n- Checked responsive layout");
    expect(message).toContain("Not done:\n- Run browser QA");
    expect(message).toContain("Not verified:\n- Verification status was not recorded");
    expect(message).toContain("Files:\n- index.html\n- styles.css");
    expect(message).not.toMatch(/\$|budget|usd|10/i);
  });
});
