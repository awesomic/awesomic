import { describe, expect, test } from "bun:test";
import { type PlanRoundInput, planRound } from "@/agent/brief-planner/planner.ts";
import { capTemplateTitle, MAX_TEMPLATE_TITLE_CHARS } from "@/agent/brief-planner/remix.ts";
import type { PlannerModel } from "@/modules/planner/index.ts";

/**
 * The brief planner's live behaviour that the harness rewrite (#4715) must
 * keep: the playbook catalog, the remix, the brand and the template title,
 * through the real harness and rules. The model is scripted: no test here
 * ever calls a real model.
 */

interface ScriptedQuestion {
  topic: string;
  header?: string;
  text?: string;
}

/** A model that proposes these questions and keeps every prompt it was sent. */
function scripted(
  reply: { taskType: string | null; complete?: boolean; questions?: ScriptedQuestion[] },
  prompts: string[] = [],
): PlannerModel {
  return {
    model: "scripted",
    ask: async (prompt) => {
      prompts.push(prompt.user);
      return {
        ok: true,
        usage: null,
        reply: {
          intent: "A page.",
          taskType: reply.taskType,
          complete: reply.complete ?? false,
          plan: [],
          questions: (reply.questions ?? []).map((question) => ({
            topic: question.topic,
            header: question.header ?? question.topic,
            text: question.text ?? `What about the ${question.topic}?`,
            options: ["One", "Two"],
            recommended: 0,
          })),
        },
      };
    },
  };
}

function input(overrides: Partial<PlanRoundInput> = {}): PlanRoundInput {
  return {
    prompt: "A site for our bakery",
    deliverable: null,
    answers: [],
    brand: null,
    roundNumber: 1,
    ...overrides,
  };
}

const SAVED_BRAND = { name: "Roastery", logoUrl: null, colors: [], tagline: null };

describe("the playbook catalog", () => {
  test("a deliverable the model names in words becomes the playbook id", async () => {
    const result = await planRound(input(), { model: scripted({ taskType: "Landing page", complete: true }) });
    expect(result.deliverable).toBe("landing_page");
  });

  test("a website or reference question keeps its url card", async () => {
    const result = await planRound(input({ prompt: "A landing page" }), {
      model: scripted({ taskType: "landing_page", questions: [{ topic: "reference" }, { topic: "goal" }] }),
    });
    const kinds = Object.fromEntries(result.questions.map((question) => [question.topic, question.kind]));
    expect(kinds).toEqual({ reference: "url", goal: "choice" });
  });
});

describe("the website", () => {
  test("a prompt with a URL never gets the website question", async () => {
    const result = await planRound(
      // The service names the client's own site (`namesOwnSite`) and says so.
      input({
        prompt: "Redesign https://example.com the way https://another.example.org does it",
        websiteAnswered: true,
      }),
      { model: scripted({ taskType: "website", questions: [{ topic: "website" }, { topic: "audience" }] }) },
    );
    const topics = result.questions.map((question) => question.topic);
    expect(topics).not.toContain("website");
    expect(topics).toContain("audience");
  });

  test("a saved brand also keeps the website question away", async () => {
    const result = await planRound(input({ brand: SAVED_BRAND }), {
      model: scripted({ taskType: "website", questions: [{ topic: "website" }] }),
    });
    expect(result.questions).toEqual([]);
  });
});

describe("a remix (AWE-245)", () => {
  const TREND = "66666666-6666-4666-8666-666666666666";
  const remix = (overrides: Partial<PlanRoundInput> = {}) =>
    input({ prompt: "Make it mine", deliverable: "remix", templateTitle: "Roastery landing", ...overrides });

  test("a remix for a team with a saved brand is not asked for its website, and stays a remix", async () => {
    const result = await planRound(remix({ brand: SAVED_BRAND }), {
      model: scripted({ taskType: "landing_page", questions: [{ topic: "website" }] }),
    });
    expect(result.questions).toEqual([]);
    expect(result.status).toBe("ready");
    expect(result.deliverable).toBe("remix");
  });

  for (const [title, topic] of [
    ["Bakery brand refresh", "brand"],
    ["Conversion goal landing", "goal"],
    ["Change the hero", "changes"],
  ] as const) {
    test(`the template's title "${title}" never answers the ${topic} question for the client`, async () => {
      const prompts: string[] = [];
      const result = await planRound(
        remix({ prompt: `Remix “${title}” from this project.\n/showcase/${TREND}`, templateTitle: title }),
        { model: scripted({ taskType: "remix", questions: [{ topic }] }, prompts) },
      );
      expect(result.questions.map((question) => question.topic)).toEqual([topic]);
      // The title reaches the model once, inside the template's own block.
      expect(prompts[0]?.split(title)).toHaveLength(2);
      expect(prompts[0]).toContain(`<untrusted_data source="template">\n${title}\n</untrusted_data>`);
    });
  }
});

test("a template title longer than the cap is cut at a word break with an ellipsis", () => {
  const long = `${"Roastery ".repeat(30)}landing`;
  const capped = capTemplateTitle(long);
  expect(capped.length).toBeLessThanOrEqual(MAX_TEMPLATE_TITLE_CHARS);
  expect(capped.endsWith("Roastery…")).toBe(true);
  expect(capTemplateTitle("  Roastery   landing ")).toBe("Roastery landing");
});
