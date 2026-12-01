import { describe, expect, test } from "bun:test";
import { toBreakdown, toRecentPlan } from "../application/read-planner-review.ts";
import type { RecentPlanRow } from "../infra/planner-review-repository.ts";

/** Admin's review of what the planner asked (#4878): the pure shaping of the rows. */

const ROW: RecentPlanRow = {
  taskId: "t",
  createdAt: "2026-11-14T10:00:00.000Z",
  request: "Logo for my bakery",
  requestTruncated: false,
  persona: "brand_designer",
  category: "logo_identity",
  outcome: "questions",
  taskType: "brand_kit",
  planOutcome: null,
  rounds: [],
};

describe("a recent plan", () => {
  test("says what became of it", () => {
    expect(toRecentPlan({ ...ROW, planOutcome: "build" }).result).toBe("built");
    expect(toRecentPlan({ ...ROW, planOutcome: "skip" }).result).toBe("skipped");
    expect(toRecentPlan({ ...ROW, outcome: "complete" }).result).toBe("straight");
    expect(toRecentPlan({ ...ROW, outcome: "failed" }).result).toBe("failed");
    expect(toRecentPlan(ROW).result).toBe("open");
  });

  test("reads each round's questions and whether each was answered; a round it cannot read is left out", () => {
    const question = (id: string) => ({
      id,
      topic: id === "q1" ? "personality" : "colors",
      header: id,
      text: `${id}?`,
      kind: "choice",
      options: [
        { id: "a", label: "A" },
        { id: "b", label: "B" },
      ],
      allow_other: true,
    });
    const plan = toRecentPlan({
      ...ROW,
      rounds: [
        { questions: [question("q1"), question("q2")], answers: { q1: { option_ids: ["a"] }, q2: { text: "  " } } },
        "not a round",
      ],
    });
    expect(plan.categoryLabel).toBe("Logo & Identity");
    expect(plan.questions.map((entry) => [entry.round, entry.topic, entry.answered])).toEqual([
      [1, "personality", true],
      [1, "colors", false],
    ]);
  });
});

test("the breakdown rounds the average and computes its rates, with none it cannot compute", () => {
  expect(
    toBreakdown({
      persona: "graphic_designer",
      category: "nope",
      plans: 3,
      avgQuestions: 4.666,
      asked: [1, 0, 2, 0],
      straight: 1,
      builds: 0,
      skips: 0,
      medianFirstQuestionMs: 2_500.4,
    }),
  ).toEqual({
    persona: "graphic_designer",
    category: "nope",
    categoryLabel: null,
    plans: 3,
    avgQuestions: 4.7,
    asked: [1, 0, 2, 0],
    straightRate: 0.333,
    skipRate: null,
    medianFirstQuestionMs: 2_500,
  });
});
