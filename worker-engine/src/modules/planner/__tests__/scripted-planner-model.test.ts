import { describe, expect, test } from "bun:test";
import { BRIEF_PLANNER_CATALOG } from "@/agent/brief-planner/planner.ts";
import { PICK_FOR_ME_LABEL } from "@/shared/types/brief-plan.ts";
import { type PlanRoundRequest, planRound } from "../application/plan-round.ts";
import { PLANNER_MODEL } from "../infra/anthropic-planner-model.ts";
import { createPlannerModel } from "../infra/planner-model.ts";
import {
  createScriptedPlannerModel,
  isLocalScriptedPlannerEnabled,
  SCRIPTED_PLANNER_MODEL,
} from "../infra/scripted-planner-model.ts";

/**
 * The local-only scripted planner (#4710): never chosen in Production, and in
 * a local checkout it reaches every planner flow through the real rules.
 */

const LOCAL = { LOCAL_SCRIPTED_PLANNER: "true", LOCAL_DEV_AUTH_SHORTCUTS: "true", NODE_ENV: "development" };

describe("the scripted planner's guard", () => {
  test("needs all three: the flag, a non-production NODE_ENV and the local-checkout opt-in", () => {
    expect(isLocalScriptedPlannerEnabled(LOCAL)).toBe(true);
    expect(isLocalScriptedPlannerEnabled({ ...LOCAL, NODE_ENV: "production" })).toBe(false);
    expect(isLocalScriptedPlannerEnabled({ ...LOCAL, LOCAL_DEV_AUTH_SHORTCUTS: undefined })).toBe(false);
    expect(isLocalScriptedPlannerEnabled({ ...LOCAL, LOCAL_SCRIPTED_PLANNER: "1" })).toBe(false);
    expect(isLocalScriptedPlannerEnabled({})).toBe(false);
  });

  test("without it, the planner is Claude Haiku 5.5", () => {
    expect(createPlannerModel({ ...LOCAL, NODE_ENV: "production" }).model).toBe(PLANNER_MODEL);
    expect(createPlannerModel(LOCAL).model).toBe(SCRIPTED_PLANNER_MODEL);
  });
});

function request(words: string, overrides: Partial<PlanRoundRequest> = {}): PlanRoundRequest {
  return {
    prompt: words,
    words,
    roundNumber: 1,
    taskType: null,
    templateTitle: null,
    answers: [],
    answeredTopics: [],
    askedTopics: [],
    websiteKnown: false,
    brandBlock: null,
    noWebsite: false,
    ...overrides,
  };
}

describe("the scripted flows, through the real rules", () => {
  const deps = () => ({ catalog: BRIEF_PLANNER_CATALOG, model: createScriptedPlannerModel({ delayMs: 0 }) });

  test("a short landing page asks the client basics, then the goal, then references", async () => {
    const result = await planRound(request("I need a landing page for my bakery"), deps());
    expect(result.status).toBe("questions");
    expect(result.questions.map((question) => [question.topic, question.kind])).toEqual([
      ["name", "text"],
      ["website", "url"],
      ["about_business", "open_text"],
      ["goal", "choice"],
      ["reference", "url"],
    ]);
    expect(result.questions[2]?.hints?.length).toBeGreaterThan(0);
    expect(result.planSteps.length).toBeGreaterThan(0);
  });

  test("a landing page that names its site skips the website but keeps the name card", async () => {
    const result = await planRound(request("Landing page for sunnysidefarm.com", { websiteKnown: true }), deps());
    expect(result.questions.map((question) => question.topic)).toEqual(["name", "about_business", "goal", "reference"]);
  });

  test("a logo asks the name, about the business, its personality and the colours, never a website", async () => {
    const result = await planRound(request("Logo for my bakery in São Paulo"), deps());
    expect(result.questions.map((question) => [question.topic, question.layer])).toEqual([
      ["name", "base"],
      ["about_business", "base"],
      ["personality", "task_type"],
      ["colors", "task_type"],
    ]);
    expect(result.questions[3]?.options[0]?.label).toStartWith(`${PICK_FOR_ME_LABEL}: `);
    expect(result.deliverable).toBe("brand_kit");
    expect(result.record).toMatchObject({ category: "logo_identity", persona: "brand_designer" });
  });

  test("a cold email is the copywriter's: the offer and the tone, as copy", async () => {
    const result = await planRound(request("Write a cold email to a hotel manager about our services"), deps());
    expect(result.questions.map((question) => question.topic)).toEqual(["content", "tone"]);
    expect(result.deliverable).toBe("copy");
    expect(result.record).toMatchObject({ category: "copywriting", persona: "copywriter" });
  });

  for (const [prompt, persona, taskType] of [
    ["I need a landing page for my bakery", "web_ui_designer", "landing_page"],
    ["A flyer for our yoga open day", "graphic_designer", "print"],
    ["A mascot illustration for our coding school", "illustrator", "image"],
    ["A 30 second video ad for our app", "motion_designer", "video"],
    ["Build our site in Webflow from the Figma file", "no_code_developer", "site_build"],
  ] as const) {
    test(`"${prompt}" reaches the ${persona}'s questions`, async () => {
      const result = await planRound(request(prompt), deps());
      expect(result.status).toBe("questions");
      expect(result.deliverable).toBe(taskType);
      expect(result.record.persona).toBe(persona);
    });
  }

  for (const [prompt, intentWord, paletteStart] of [
    ["I need a landing page for my bakery", "landing page", "sage #9CAF88"],
    ["A flyer for our yoga open day", "flyer", "sunrise #F6A03C"],
    ["A mascot illustration for our coding school", "illustration", "grape #6A4C93"],
    ["A 30 second video ad for our app", "video", "night #1D2440"],
  ] as const) {
    test(`"${prompt}": after 'I don't have a website yet' the follow-up keeps its own brief and asks the colours, Pick for me first`, async () => {
      const result = await planRound(
        request(prompt, {
          roundNumber: 2,
          noWebsite: true,
          websiteKnown: true,
          askedTopics: ["name", "website"],
          answeredTopics: ["name", "website"],
          answers: [{ header: "Website", answer: "I don't have a website yet" }],
        }),
        deps(),
      );
      expect(result.questions.map((question) => question.topic)).toEqual(["colors"]);
      expect(result.questions[0]?.options[0]?.label).toStartWith(`${PICK_FOR_ME_LABEL}: ${paletteStart}`);
      expect(result.summary?.toLowerCase()).toContain(intentWord);
      if (intentWord !== "landing page") expect(result.planSteps.join(" ")).not.toContain("page desktop");
    });
  }

  test("a logo's follow-up reads like a logo brief, not a landing page", async () => {
    const result = await planRound(request("Logo for my bakery", { roundNumber: 2, websiteKnown: true }), deps());
    expect(result.status).toBe("ready");
    expect(result.summary).toContain("logo");
    expect(result.planSteps.join(" ")).not.toContain("Design the page");
  });

  test("a personal text is the copywriter's personal flow: occasion, tone, length, none of the basics", async () => {
    const result = await planRound(request("Write a birthday message for my sister"), deps());
    expect(result.deliverable).toBe("copy");
    expect(result.record).toMatchObject({ category: "copywriting", persona: "copywriter" });
    expect(result.questions.map((question) => question.topic)).toEqual(["content", "tone", "copy_length"]);
  });

  for (const [prompt, taskType, persona] of [
    ["Create a landing page for a wedding venue", "landing_page", "web_ui_designer"],
    ["Design a wedding logo for our bakery", "brand_kit", "brand_designer"],
    ["Write a birthday email to my team", "copy", "copywriter"],
    ["I need a business card for my bakery", "print", "graphic_designer"],
    ["A gift card for my store", "print", "graphic_designer"],
  ] as const) {
    test(`"${prompt}" is a business flow, not a personal text`, async () => {
      const result = await planRound(request(prompt), deps());
      expect(result.deliverable).toBe(taskType);
      expect(result.record.persona).toBe(persona);
      expect(result.summary).not.toContain("personal message");
    });
  }

  test("a thank-you note and a card for someone are personal texts", async () => {
    for (const prompt of [
      "Write a thank-you note to our neighbour",
      "A card for my grandmother's 90th",
      "Write a message for my friends",
      "A gift card for my mum",
      "A card for my parents",
      "A note for my family",
    ]) {
      const result = await planRound(request(prompt), deps());
      expect(result.summary).toContain("personal message");
    }
  });

  test("a blog post is the copywriter's blog flow: six questions at most", async () => {
    const result = await planRound(request("Write a blog post about our new menu"), deps());
    expect(result.deliverable).toBe("copy");
    expect(result.summary).toContain("blog post");
    expect(result.questions.map((question) => question.topic)).toEqual([
      "name",
      "about_business",
      "goal",
      "tone",
      "copy_length",
      "keywords",
    ]);
  });

  test("the no-code design card offers a way on without a link", async () => {
    const result = await planRound(request("Build our site in Webflow from the Figma file"), deps());
    const design = result.questions.find((question) => question.topic === "design_file");
    expect(design?.kind).toBe("url");
    expect(design?.options.map((option) => option.label)).toEqual([
      "I'll share the file later",
      "No design yet: design it too",
    ]);
  });

  test("a long, detailed request goes straight to build", async () => {
    const long = `Pitch deck for Nimbus, ${"with every detail it needs ".repeat(10)}`;
    const result = await planRound(request(long), deps());
    expect(result.status).toBe("ready");
    expect(result.questions).toEqual([]);
  });

  for (const [prompt, reason] of [
    ["landing page, planner error", "provider_error"],
    ["landing page, no credit", "no_credit"],
    ["landing page, unusable", "unusable_reply"],
  ] as const) {
    test(`"${prompt}" fails with ${reason} once, then Try again plans`, async () => {
      const model = createScriptedPlannerModel({ delayMs: 0 });
      const first = await planRound(request(prompt), { catalog: BRIEF_PLANNER_CATALOG, model });
      expect(first).toMatchObject({ status: "failed", failure: reason });
      const second = await planRound(request(prompt, { attempt: 2 }), { catalog: BRIEF_PLANNER_CATALOG, model });
      expect(second.status).toBe("questions");
    });
  }

  test("it streams thinking, then writing, like the real model", async () => {
    const events: string[] = [];
    await planRound(request("I need a landing page"), { ...deps(), onProgress: (event) => events.push(event.type) });
    expect(events).toEqual(["thinking", "thinking", "thinking", "writing"]);
  });
});
