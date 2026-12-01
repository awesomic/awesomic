import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { BRIEF_PLANNER_CATALOG, planRound } from "@/agent/brief-planner/planner.ts";
import { BRIEF_PLANNER_PLAYBOOK, BRIEF_PLANNER_TOPICS, briefDeliverable } from "@/agent/brief-planner/playbook.ts";
import { type PlannerModel, taskTypeLabel } from "@/modules/planner/index.ts";

/** The approved question playbook (#4467) as the planner harness reads it (#4715). */
describe("the playbook as the planner's catalog", () => {
  // The nine approved categories, then the remix and "Anything else", with the
  // "Must" column in the order the playbook lists it. The name, the website and what
  // the business does are client basics asked before it (#4876); the rows that
  // named the website keep it, since it decides who gets the no-website stand-ins.
  const TABLE: Array<[string, string[]]> = [
    ["landing_page", ["website", "goal"]],
    ["website", ["website", "goal"]],
    ["deck", ["website", "purpose", "audience"]],
    ["video", ["placement", "length"]],
    ["image", ["subject", "usage"]],
    ["brand_kit", ["personality", "colors"]],
    ["social", ["platform", "offer"]],
    ["email", ["email_type", "cta"]],
    ["app", ["audience", "jobs"]],
    ["print", ["medium", "size"]],
    ["site_build", ["design_file", "build_platform"]],
    ["copy", ["goal", "audience"]],
    ["remix", ["website", "goal"]],
    ["other", ["goal", "audience"]],
  ];

  test("every approved category has its row and its must-ask topics", () => {
    for (const [id, mustAsk] of TABLE) expect(briefDeliverable(id)?.mustAsk).toEqual(mustAsk);
    expect(BRIEF_PLANNER_PLAYBOOK.map((entry) => entry.id).sort()).toEqual(TABLE.map(([id]) => id).sort());
  });

  test("every topic a row names is a topic with its own markers", () => {
    const topics = new Set(BRIEF_PLANNER_TOPICS.map((topic) => topic.id));
    for (const entry of BRIEF_PLANNER_PLAYBOOK) {
      for (const topic of [...entry.mustAsk, ...entry.niceToHave]) expect(topics.has(topic)).toBe(true);
    }
  });

  test("the design task types are the playbook rows; the remix and 'Something else' are not among them", () => {
    expect(BRIEF_PLANNER_CATALOG.taskTypes.map((type) => type.id)).toEqual(TABLE.slice(0, 12).map(([id]) => id));
    expect(BRIEF_PLANNER_CATALOG.remix.id).toBe("remix");
  });

  test("a task type's hints are its topics, the ones it needs first", () => {
    const landing = BRIEF_PLANNER_CATALOG.taskTypes.find((type) => type.id === "landing_page");
    expect(landing?.hints).toEqual([
      "website",
      "goal",
      "audience",
      "sections",
      "reference",
      "build_platform",
      "colors",
    ]);
  });

  test("the web task types carry the Web/UI designer's topics (#4877)", () => {
    const hints = (id: string) => BRIEF_PLANNER_CATALOG.taskTypes.find((type) => type.id === id)?.hints ?? [];
    expect(hints("website")).toEqual(expect.arrayContaining(["scope", "sections", "build_platform", "reference"]));
    expect(hints("app")).toEqual(expect.arrayContaining(["jobs", "build_platform", "scope", "reference"]));
    for (const id of ["deck", "video", "image", "brand_kit", "social", "email"]) {
      expect(hints(id)).not.toContain("scope");
      expect(hints(id)).not.toContain("build_platform");
    }
  });

  // Each persona guide's checklists, and the task types a request each one covers may be classified as.
  const CHECKLIST_TASK_TYPES: Record<string, Array<[string, string[]]>> = {
    "web-ui-designer.md": [
      ["Landing Page", ["landing_page"]],
      ["Website & App", ["website", "app"]],
      ["Mobile App", ["app"]],
    ],
    "brand-designer.md": [["Logo & Identity", ["brand_kit"]]],
    "graphic-designer.md": [
      ["Banner & Digital ads", ["social"]],
      ["Print & Packing", ["print"]],
      ["Presentation", ["deck"]],
      ["Email", ["email"]],
      ["Book", ["print"]],
    ],
    "illustrator.md": [
      ["Custom illustration", ["image"]],
      ["Photo & Image", ["image"]],
      ["AI Photo Session", ["image"]],
    ],
    "motion-designer.md": [
      ["Motion", ["video"]],
      ["3D Motion", ["video"]],
      ["Video Production", ["video"]],
      ["AI Video", ["video"]],
      ["Video Recording", ["video"]],
    ],
    "no-code-developer.md": [
      ["Webflow (and Framer)", ["site_build"]],
      ["WordPress", ["site_build"]],
      ["Webflow & App", ["site_build"]],
    ],
    "copywriter.md": [
      ["Copywriting", ["copy"]],
      ["SEO & AEO", ["copy"]],
    ],
  };

  /** The topics the real rules keep for a task type when the model proposes each of `topics` once. */
  async function keptTopics(taskType: string, topics: readonly string[]): Promise<string[]> {
    const model: PlannerModel = {
      model: "fake",
      ask: async () => ({
        ok: true,
        usage: null,
        reply: {
          intent: "x",
          taskType,
          complete: false,
          businessDescribed: true,
          plan: [],
          questions: topics.map((topic) => ({
            topic,
            header: topic,
            text: topic,
            options: ["A", "B"],
            recommended: 0,
          })),
        },
      }),
    };
    const result = await planRound(
      { prompt: "x", deliverable: taskType, answers: [], brand: null, roundNumber: 1 },
      { model },
    );
    return result.questions.map((question) => question.topic);
  }

  test("every topic a persona checklist names is one the rules keep for its task types", async () => {
    for (const [file, checklists] of Object.entries(CHECKLIST_TASK_TYPES)) {
      const guide = readFileSync(new URL(`../../../modules/planner/guides/${file}`, import.meta.url), "utf8");
      for (const [checklist, taskTypes] of checklists) {
        const line = guide.split("\n").find((entry) => entry.startsWith(`- ${checklist}:`));
        expect({ file, checklist, found: line !== undefined }).toEqual({ file, checklist, found: true });
        const named = [...new Set([...(line ?? "").matchAll(/\[([a-z_]+)\]/g)].map((match) => match[1] ?? ""))];
        expect(named.length).toBeGreaterThan(0);
        for (const taskType of taskTypes) {
          expect({ file, checklist, taskType, kept: (await keptTopics(taskType, named)).sort() }).toEqual({
            file,
            checklist,
            taskType,
            kept: [...named].sort(),
          });
        }
      }
    }
  });

  test("a logo may ask about a font licence (#4879), and no other task type does", () => {
    const asking = BRIEF_PLANNER_CATALOG.taskTypes.filter((type) => type.hints.includes("font_license"));
    expect(asking.map((type) => type.id)).toEqual(["brand_kit"]);
    const guide = readFileSync(new URL("../../../modules/planner/guides/brand-designer.md", import.meta.url), "utf8");
    expect(guide).toContain("[font_license]");
  });

  test("every persona guide's checklists are paired with task types", () => {
    const guides = readdirSync(new URL("../../../modules/planner/guides/", import.meta.url)).filter(
      (file) => !["basics.md", "generalist.md"].includes(file),
    );
    expect(guides.sort()).toEqual(Object.keys(CHECKLIST_TASK_TYPES).sort());
  });

  test("the no-website stand-ins reach only the task types that had them on main", () => {
    const withWebsite = BRIEF_PLANNER_CATALOG.taskTypes.filter((type) => type.hints.includes("website"));
    expect(withWebsite.map((type) => type.id)).toEqual(["landing_page", "website", "deck"]);
    expect(BRIEF_PLANNER_CATALOG.remix.hints).toContain("website");
    expect(BRIEF_PLANNER_CATALOG.noWebsiteTopics).toEqual(["personality", "style"]);
  });

  test("a logo and copy skip the website basic; every other task type asks it", () => {
    const skipping = BRIEF_PLANNER_CATALOG.taskTypes.filter((type) => type.skipBasics?.includes("website"));
    expect(skipping.map((type) => type.id)).toEqual(["brand_kit", "copy"]);
  });

  test("a task type has one name for the person; the model may read a longer description of it", () => {
    const email = BRIEF_PLANNER_CATALOG.taskTypes.find((type) => type.id === "email");
    expect(taskTypeLabel(BRIEF_PLANNER_CATALOG, "email")).toBe(email?.label ?? "missing");
    expect(email?.label).toBe(BRIEF_PLANNER_PLAYBOOK.find((entry) => entry.id === "email")?.label ?? "missing");
    expect(email?.modelDescription).toContain("designed");
    expect(taskTypeLabel(BRIEF_PLANNER_CATALOG, "remix")).toBe(BRIEF_PLANNER_CATALOG.remix.label);
    expect(taskTypeLabel(BRIEF_PLANNER_CATALOG, "not-a-type")).toBeNull();
    expect(taskTypeLabel(BRIEF_PLANNER_CATALOG, null)).toBeNull();
  });

  test("a remix asks only its own topics, and 'changes' is a remix-only topic", () => {
    expect(BRIEF_PLANNER_CATALOG.remix.hints).toEqual(["website", "brand", "goal", "changes"]);
    expect(BRIEF_PLANNER_CATALOG.remixOnlyTopics).toEqual(["changes"]);
  });
});
