import { describe, expect, test } from "bun:test";
import { PICK_FOR_ME_LABEL } from "@/shared/types/brief-plan.ts";
import { planRound } from "../application/plan-round.ts";
import type { PlannerCatalog } from "../domain/catalog.ts";
import {
  NOT_A_TASK,
  PLANNER_CATEGORIES,
  PLANNER_CATEGORY_IDS,
  PLANNER_PERSONAS,
  parsePlannerCategory,
  personaCategories,
  personaForCategory,
} from "../domain/personas.ts";
import type { PlannerModel, PlannerModelOutcome } from "../infra/anthropic-planner-model.ts";
import {
  BASICS_GUIDE_FILE,
  loadPlannerGuides,
  MAX_GUIDE_CHARS,
  PERSONA_GUIDE_FILES,
  PLANNER_GUIDES,
} from "../infra/planner-guides.ts";
import { buildPlannerPrompt, PLANNER_SYSTEM_PROMPT, plannerSystemPrompt } from "../infra/planner-prompt.ts";
import { PLANNER_REPLY_SCHEMA, parsePlannerReply } from "../infra/planner-reply.ts";

/** The categories of Awesomic's task form, as the issue lists them (#4877). */
const TASK_FORM_LABELS = [
  "Landing Page",
  "Website & App",
  "Mobile App",
  "Logo & Identity",
  "Banner & Digital ads",
  "Print & Packing",
  "Presentation",
  "Email",
  "Book",
  "Custom illustration",
  "Photo & Image",
  "AI Photo Session",
  "Motion",
  "3D Motion",
  "Video Production",
  "AI Video",
  "Video Recording",
  "Webflow",
  "WordPress",
  "Webflow & App",
  "Copywriting",
  "SEO & AEO",
  "QA",
  "Other",
];

describe("task categories", () => {
  test("are the task form's categories, in its order, plus not a task", () => {
    expect(PLANNER_CATEGORIES.map((category): string => category.label)).toEqual(TASK_FORM_LABELS);
    expect(PLANNER_CATEGORY_IDS).toEqual([...PLANNER_CATEGORIES.map((category) => category.id), NOT_A_TASK]);
    for (const id of PLANNER_CATEGORY_IDS) expect(id).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  test("the model may name a category by its id or its label, case and spacing aside", () => {
    expect(parsePlannerCategory("landing_page")).toBe("landing_page");
    expect(parsePlannerCategory("Landing Page")).toBe("landing_page");
    expect(parsePlannerCategory(" website & app ")).toBe("website_app");
    expect(parsePlannerCategory("3D Motion")).toBe("motion_3d");
    expect(parsePlannerCategory("SEO & AEO")).toBe("seo_aeo");
    expect(parsePlannerCategory("not a task")).toBe(NOT_A_TASK);
    for (const { id, label } of PLANNER_CATEGORIES) {
      expect(parsePlannerCategory(id)).toBe(id);
      expect(parsePlannerCategory(label)).toBe(id);
    }
  });

  test("anything else is no category: never a crash", () => {
    for (const value of ["Podcast", "", "   ", "landing", null, undefined, 3, { id: "landing_page" }]) {
      expect(parsePlannerCategory(value)).toBeNull();
    }
  });
});

describe("category → persona", () => {
  // Every category and its persona (#4877–#4884), written out so a change is a decision.
  const EXPECTED: Record<string, string> = {
    landing_page: "web_ui_designer",
    website_app: "web_ui_designer",
    mobile_app: "web_ui_designer",
    logo_identity: "brand_designer",
    banner_digital_ads: "graphic_designer",
    print_packing: "graphic_designer",
    presentation: "graphic_designer",
    email: "graphic_designer",
    book: "graphic_designer",
    custom_illustration: "illustrator",
    photo_image: "illustrator",
    ai_photo_session: "illustrator",
    motion: "motion_designer",
    motion_3d: "motion_designer",
    video_production: "motion_designer",
    ai_video: "motion_designer",
    video_recording: "motion_designer",
    webflow: "no_code_developer",
    wordpress: "no_code_developer",
    webflow_app: "no_code_developer",
    copywriting: "copywriter",
    seo_aeo: "copywriter",
    qa: "generalist",
    other: "generalist",
    not_a_task: "generalist",
  };

  test("every category goes to its persona", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual([...PLANNER_CATEGORY_IDS].sort());
    for (const category of PLANNER_CATEGORY_IDS)
      expect<string>(personaForCategory(category)).toBe(EXPECTED[category] ?? "missing");
  });

  test("no category falls back to the generalist", () => {
    expect(personaForCategory(null)).toBe("generalist");
  });

  test("every category belongs to exactly one persona", () => {
    const owned = PLANNER_PERSONAS.flatMap((persona) => personaCategories(persona));
    expect([...owned].sort()).toEqual([...PLANNER_CATEGORY_IDS].sort());
  });
});

describe("guides", () => {
  test("load every persona's guide and the basics, trimmed", () => {
    const read: string[] = [];
    const guides = loadPlannerGuides((file) => {
      read.push(file);
      return `\n  text of ${file}  \n`;
    });
    expect(read.sort()).toEqual([BASICS_GUIDE_FILE, ...Object.values(PERSONA_GUIDE_FILES)].sort());
    expect(guides.basics).toBe(`text of ${BASICS_GUIDE_FILE}`);
    expect(guides.personas.web_ui_designer).toBe("text of web-ui-designer.md");
  });

  test("a missing, empty or overlong guide stops the planner from loading", () => {
    expect(() => loadPlannerGuides(() => "  \n")).toThrow("is empty");
    expect(() => loadPlannerGuides(() => "x".repeat(MAX_GUIDE_CHARS + 1))).toThrow("is over");
    expect(() =>
      loadPlannerGuides(() => {
        throw new Error("ENOENT");
      }),
    ).toThrow("ENOENT");
  });

  test("the shipped guides load, and each stays under about 1.5k tokens", () => {
    for (const text of [PLANNER_GUIDES.basics, ...Object.values(PLANNER_GUIDES.personas)]) {
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(MAX_GUIDE_CHARS);
    }
    expect(PLANNER_GUIDES.basics).toContain("What's your company, business or idea called?");
    expect(PLANNER_GUIDES.personas.web_ui_designer).toContain("Mobile App");
  });
});

describe("the system prompt", () => {
  test("keeps the client basics where main had them, between the questions and the plan", () => {
    // main's basics (#4876), as they moved into guides/basics.md (#4877). Two changes since, on purpose:
    // copy is a task type now, so "plain text" no longer skips them (#4884), and the colours line (#4879).
    const BASICS = `- Client basics, for work made for a business, a brand or a person's project; skip each one the request, the brand or an answer already gives, and all three for a question or a small edit:
  - name: "What's your company, business or idea called?" options [] (the card offers "No name yet"). A website address alone does not give the name: still ask it.
  - website: "Do you have a website? I'll grab your logo and colours from it." options []. Never for a logo or identity.
  - about_business: whenever "business_described" is false. "Tell us a bit more about it. The more we know, the more it'll feel like yours." options [] (the card shows hints). For personal or non-business work, ask about the idea or the occasion instead, with 3 to 5 short hints as options.
  - colors: `;
    expect(PLANNER_GUIDES.basics.startsWith(BASICS)).toBe(true);
    // The brief reads the palette by this prefix (`pickedPaletteLine`).
    expect(PLANNER_GUIDES.basics).toContain(
      `Your first option, and the one you recommend, is "${PICK_FOR_ME_LABEL}: "`,
    );
    expect(PLANNER_SYSTEM_PROMPT).toContain("on a colours card that is always the Pick for me palette");
    expect(PLANNER_SYSTEM_PROMPT).toContain(
      `never add an "Other" option.\n${PLANNER_GUIDES.basics}\n- "plan": 2 to 5 short steps`,
    );
  });

  test("holds every guide once, every category and the persona index", () => {
    const occurrences = (text: string) => PLANNER_SYSTEM_PROMPT.split(text).length - 1;
    expect(occurrences(PLANNER_GUIDES.basics)).toBe(1);
    for (const persona of PLANNER_PERSONAS) {
      expect(occurrences(PLANNER_GUIDES.personas[persona])).toBe(1);
      expect(occurrences(`## Persona guide: ${persona}`)).toBe(1);
    }
    for (const { id, label } of PLANNER_CATEGORIES) expect(PLANNER_SYSTEM_PROMPT).toContain(`- ${id}: ${label}`);
    expect(PLANNER_SYSTEM_PROMPT).toContain("- web_ui_designer: landing_page, website_app, mobile_app");
    expect(PLANNER_SYSTEM_PROMPT).toContain("- generalist: qa, other, not_a_task");
  });

  test("stays the same for every request", () => {
    const catalog: PlannerCatalog = {
      topics: [],
      taskTypes: [{ id: "landing_page", label: "Landing page", hints: ["goal"] }],
      remix: { id: "remix", label: "Remix", hints: [] },
      remixOnlyTopics: [],
      noWebsiteTopics: [],
    };
    const system = (words: string, roundNumber: number) =>
      buildPlannerPrompt({
        catalog,
        words,
        roundNumber,
        taskType: null,
        hintTopics: [],
        remix: false,
        templateTitle: null,
        answers: roundNumber > 1 ? [{ header: "Goal", answer: "Sell" }] : [],
        brandBlock: null,
        noWebsite: false,
      }).system;
    expect(system("A logo", 1)).toBe(PLANNER_SYSTEM_PROMPT);
    expect(system("An app for dog walkers", 2)).toBe(PLANNER_SYSTEM_PROMPT);
    expect(plannerSystemPrompt(PLANNER_GUIDES)).toBe(PLANNER_SYSTEM_PROMPT);
  });
});

describe("the reply's category", () => {
  const base = {
    intent: "A page.",
    task_type: null,
    complete: true,
    business_described: true,
    questions: [],
    plan: [],
  };

  test("is asked for first, from the closed list", () => {
    expect(PLANNER_REPLY_SCHEMA.required[0]).toBe("category");
    expect(Object.keys(PLANNER_REPLY_SCHEMA.properties)[0]).toBe("category");
    expect(PLANNER_REPLY_SCHEMA.properties.category.enum).toEqual(PLANNER_CATEGORY_IDS);
  });

  test("a known one is kept; an unknown or missing one reads as none", () => {
    const parse = (extra: Record<string, unknown>) => {
      const parsed = parsePlannerReply(JSON.stringify({ ...base, ...extra }));
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.reply.category;
    };
    expect(parse({ category: "mobile_app" })).toBe("mobile_app");
    expect(parse({ category: "Not a task" })).toBe(NOT_A_TASK);
    expect(parse({ category: "Podcast" })).toBeNull();
    expect(parse({ category: 7 })).toBeNull();
    expect(parse({})).toBeNull();
  });
});

describe("the round's record", () => {
  const catalog: PlannerCatalog = {
    topics: [],
    taskTypes: [{ id: "landing_page", label: "Landing page", hints: ["goal"] }],
    remix: { id: "remix", label: "Remix", hints: [] },
    remixOnlyTopics: [],
    noWebsiteTopics: [],
  };
  const request = {
    prompt: "A landing page",
    words: "A landing page",
    roundNumber: 1,
    taskType: null,
    templateTitle: null,
    answers: [],
    answeredTopics: [],
    askedTopics: [],
    websiteKnown: false,
    brandBlock: null,
    noWebsite: false,
  };
  const model = (outcome: PlannerModelOutcome): PlannerModel => ({ model: "fake", ask: async () => outcome });
  const answered = (category: unknown): PlannerModelOutcome => {
    const parsed = parsePlannerReply(
      JSON.stringify({
        category,
        intent: "A landing page.",
        task_type: "landing_page",
        complete: true,
        business_described: true,
        questions: [],
        plan: [],
      }),
    );
    if (!parsed.ok) throw new Error(parsed.error);
    return { ok: true, reply: parsed.reply, usage: null };
  };

  test("carries the category and its persona", async () => {
    const result = await planRound(request, { catalog, model: model(answered("Landing Page")) });
    expect(result.record).toMatchObject({ category: "landing_page", persona: "web_ui_designer" });
  });

  test("an unknown category is interviewed by the generalist", async () => {
    const result = await planRound(request, { catalog, model: model(answered("Podcast")) });
    expect(result.record).toMatchObject({ category: null, persona: "generalist" });
  });

  test("a failed call records neither", async () => {
    const result = await planRound(request, {
      catalog,
      model: model({ ok: false, reason: "provider_error", usage: null }),
    });
    expect(result.record).toMatchObject({ category: null, persona: null });
  });
});
