import { describe, expect, test } from "bun:test";
import { BRIEF_PLANNER_CATALOG, planRound } from "@/agent/brief-planner/planner.ts";
import type { PlannerModel } from "@/modules/planner/index.ts";

/**
 * Copy's client basics are the model's call (#4884): a business's blog post
 * asks who the business is; a personal text needs none of the basics, and the
 * rules never force them, as `guides/copywriter.md` says.
 */

function modelProposing(topics: string[]): PlannerModel {
  return {
    model: "fake",
    ask: async () => ({
      ok: true,
      usage: null,
      reply: {
        category: "copywriting",
        intent: "A text.",
        taskType: "copy",
        complete: false,
        // A personal text describes no business either: the verdict alone must not add the about card.
        businessDescribed: false,
        plan: [],
        questions: topics.map((topic) => ({
          topic,
          header: topic,
          text: `${topic}?`,
          options: ["One", "Two"],
          recommended: 0,
        })),
      },
    }),
  };
}

const ask = (prompt: string, topics: string[]) =>
  planRound({ prompt, deliverable: null, answers: [], brand: null, roundNumber: 1 }, { model: modelProposing(topics) });

describe("copy and the client basics", () => {
  test("copy is the one task type whose basics are optional", () => {
    const optional = BRIEF_PLANNER_CATALOG.taskTypes.filter((type) => type.basicsOptional === true);
    expect(optional.map((type) => type.id)).toEqual(["copy"]);
  });

  test("a business's blog post asks the name and about the business the model proposed", async () => {
    const result = await ask("Write a blog post about our new menu", ["name", "about_business", "goal", "tone"]);
    expect(result.questions.map((question) => question.topic)).toEqual(["name", "about_business", "goal", "tone"]);
  });

  test("a personal text asks no basics: the rules add no about card", async () => {
    const result = await ask("Write a birthday message for my sister", ["tone", "copy_length"]);
    expect(result.deliverable).toBe("copy");
    expect(result.questions.map((question) => question.topic)).toEqual(["tone", "copy_length"]);
  });

  test("a design task type still gets the about card the model left out", async () => {
    const landing: PlannerModel = {
      model: "fake",
      ask: async () => ({
        ok: true,
        usage: null,
        reply: {
          category: "landing_page",
          intent: "A page.",
          taskType: "landing_page",
          complete: false,
          businessDescribed: false,
          plan: [],
          questions: [{ topic: "goal", header: "Goal", text: "Goal?", options: ["A", "B"], recommended: 0 }],
        },
      }),
    };
    const result = await planRound(
      { prompt: "A landing page for my bakery", deliverable: null, answers: [], brand: null, roundNumber: 1 },
      { model: landing },
    );
    expect(result.questions.map((question) => question.topic)).toContain("about_business");
  });
});
