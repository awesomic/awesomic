import { describe, expect, test } from "bun:test";
import { planRound } from "@/agent/brief-planner/planner.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createBriefPlannerHandlers, validateAnswersForRound } from "@/api/routes/brief-planner.ts";
import type { PgPool } from "@/db/pool.ts";
import type { PlannerModel } from "@/modules/planner/index.ts";
import { BRIEF_PLAN_VERSION, BRIEF_PLAN_VERSION_HEADER, type BriefRound } from "@/shared/types/brief-plan.ts";
import { plannerClaimQuery } from "./planner-claims-fake.ts";

/**
 * The four scenarios of the approved prototype (#4710), through the start
 * route: the real harness, the real playbook catalog and the real rules, with
 * a scripted model in place of the customer's Claude model. The script is what a good
 * model reply looks like — including questions the request already answers,
 * which the rules must drop. No database, no model.
 */

const OWNER = "11111111-1111-4111-8111-111111111111";
const TASK = "33333333-3333-4333-8333-333333333333";

interface Scripted {
  intent: string;
  taskType: string | null;
  complete: boolean;
  plan: string[];
  questions: Array<{ topic: string; header: string; text: string; options: string[] }>;
}

function scriptedModel(script: Scripted): PlannerModel {
  return {
    model: "scripted-haiku",
    ask: async () => ({
      ok: true,
      usage: { inputTokens: 900, outputTokens: 200 },
      reply: { ...script, questions: script.questions.map((question) => ({ ...question, recommended: 0 })) },
    }),
  };
}

interface FakeDb {
  plan: Record<string, unknown> | null;
  decisions: unknown[][];
}

/** The rows the start route reads, and the two writes it makes. */
function makePool(db: FakeDb): PgPool {
  const query = async (sql: string, params: unknown[] = []) => {
    const claim = plannerClaimQuery(db, sql, params);
    if (claim) return claim;
    if (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) {
      return {
        rows: [
          { id: TASK, created_by: OWNER, team_id: null, source: "agent", project_id: null, agent_provider: "claude" },
        ],
      };
    }
    if (sql.includes("FROM tasks WHERE id = $1")) {
      return { rows: [{ created_by: OWNER, team_id: null, project_id: null, kind: "agent", parent_task_id: null }] };
    }
    if (sql.includes("AS first_turn")) return { rows: [{ first_turn: true }] };
    if (sql.includes("FROM brief_planner_settings")) {
      return { rows: [{ enabled: true, enabled_since: new Date(), updated_by: null, updated_at: new Date() }] };
    }
    if (sql.includes("FROM task_brief_plans WHERE task_id = $1")) return { rows: db.plan ? [db.plan] : [] };
    if (sql.includes("INSERT INTO task_brief_plans")) {
      db.plan = {
        task_id: params[0],
        user_id: params[1],
        team_id: params[2] ?? null,
        prompt: params[3],
        model_id: params[4] ?? null,
        brand: null,
        status: params[6],
        rounds: JSON.parse(params[7] as string),
        deliverable: params[8] ?? null,
        summary: params[9] ?? null,
        planner_error: params[10] ?? null,
        submission_context: null,
        outcome: null,
        build_message_id: null,
        created_at: new Date(1),
        updated_at: new Date(1),
        updated_at_version: "000001",
        inserted: true,
      };
      return { rows: [db.plan] };
    }
    if (sql.includes("INSERT INTO task_planner_decisions")) {
      db.decisions.push(params);
      return { rows: [], rowCount: 1 };
    }
    return { rows: [] };
  };
  return { query, connect: async () => ({ query, release: () => {} }) } as unknown as PgPool;
}

const CTX = {
  userId: OWNER,
  email: "owner@example.com",
  name: "Owner",
  userRole: "user",
  sessionToken: "token",
  teamId: null,
  teamName: null,
  teamRole: null,
} as AuthContext;

/** What the current UI sends on every brief request: it reads `open_text` and `hints`. */
const CURRENT_CLIENT = { [BRIEF_PLAN_VERSION_HEADER]: BRIEF_PLAN_VERSION };

async function start(prompt: string, script: Scripted, headers: Record<string, string> = CURRENT_CLIENT) {
  const db: FakeDb = { plan: null, decisions: [] };
  const handlers = createBriefPlannerHandlers(makePool(db), {
    plan: (input) => planRound(input, { model: scriptedModel(script) }),
    submitTurn: async () => {
      throw new Error("the start route never submits a turn");
    },
  });
  const response = await handlers.handleStart(
    new Request(`http://localhost/tasks/${TASK}/brief/start`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ prompt }),
    }),
    CTX,
  );
  // A plan that opened is created (201); a start that opens none answers 200.
  expect([200, 201]).toContain(response.status);
  const body = (await response.json()) as {
    status: string;
    reason?: string;
    deliverable?: string | null;
    rounds?: Array<{ questions: Array<{ topic: string; options: Array<{ label: string }>; allow_other: boolean }> }>;
  };
  // The decision's first round: topics and layers, never text.
  const round = db.decisions[0] ? (JSON.parse(String(db.decisions[0][9])) as { questions: unknown[] }) : null;
  return { body, decision: db.decisions[0], decisionQuestions: round?.questions ?? [] };
}

const question = (topic: string, header: string, text: string, options: string[]) => ({ topic, header, text, options });

describe("the approved prototype's four scenarios (#4710)", () => {
  test('"a landing page for an egg delivery company" asks the client basics first, then the goal (#4876)', async () => {
    const { body, decision, decisionQuestions } = await start("I need a landing page for an egg delivery company", {
      intent: "A landing page for an egg delivery company; the business and the goal are unknown.",
      taskType: "landing_page",
      complete: false,
      plan: [],
      // Out of order on purpose: the rules ask the basics first, whatever the model's order.
      questions: [
        question("goal", "Goal", "What should a visitor do on this page?", ["Subscribe weekly", "Order once", "Visit"]),
        question("name", "Name", "What's your company, business or idea called?", []),
        question("website", "Website", "Do you have a website? I'll grab your logo and colours from it.", []),
        question("about_business", "About", "Tell us a bit more about it.", []),
        question("reference", "References", "Do you have sites or a style you like?", ["Clean", "Bold", "Rustic"]),
      ],
    });
    expect(body.status).toBe("planning");
    expect(body.deliverable).toBe("landing_page");
    const asked = (body.rounds?.[0]?.questions ?? []) as Array<{
      topic: string;
      kind: string;
      hints: string[];
      options: Array<{ id: string; label: string }>;
      allow_other: boolean;
    }>;
    expect(asked.map((item) => [item.topic, item.kind])).toEqual([
      ["name", "text"],
      ["website", "url"],
      ["about_business", "open_text"],
      ["goal", "choice"],
      ["reference", "url"],
    ]);
    expect(asked[0]?.options).toEqual([{ id: "no_name", label: "No name yet" }]);
    expect(asked[2]?.hints).toContain("Where you serve or deliver");
    expect(asked[3]?.hints).toEqual([]);
    expect(asked.every((item) => item.allow_other)).toBe(true);
    expect(decisionQuestions).toEqual([
      { id: "q1", topic: "name", layer: "base" },
      { id: "q2", topic: "website", layer: "base" },
      { id: "q3", topic: "about_business", layer: "base" },
      { id: "q4", topic: "goal", layer: "base" },
      { id: "q5", topic: "reference", layer: "task_type" },
    ]);
    // outcome, fallback reason, task type
    expect(decision?.slice(4, 7)).toEqual(["questions", null, "landing_page"]);
  });

  test("a bakery logo with its details asks 1 question; what the request says is never asked", async () => {
    const { body, decisionQuestions } = await start(
      'Logo for my bakery "Pão & Cia" in São Paulo. Warm colors, handmade feel, we sell sourdough and pastries.',
      {
        intent: "A warm, handmade logo for the Pão & Cia bakery.",
        taskType: "brand_kit",
        complete: false,
        plan: [],
        questions: [
          // A logo never asks for a website, whatever the model proposes.
          question("website", "Website", "Do you have a website?", []),
          question("style", "Style", "Which colours?", ["Warm", "Cool"]),
          question("logo_type", "Where it goes", "Where will the logo be used first?", [
            "Storefront and packaging",
            "Instagram and delivery apps",
            "Everywhere",
          ]),
        ],
      },
    );
    expect(body.status).toBe("planning");
    expect(body.rounds?.[0]?.questions.map((item) => item.topic)).toEqual(["logo_type"]);
    expect(decisionQuestions).toEqual([{ id: "q1", topic: "logo_type", layer: "task_type" }]);
  });

  test("a detailed pitch deck asks nothing and goes straight to build, with its decision recorded", async () => {
    const { body, decision } = await start(
      "Pitch deck for Nimbus, a seed-stage AI note-taking app for clinicians. 12 slides: problem, solution, demo, market (US clinics, $4.2B), traction (1,800 weekly users, 30% MoM), business model ($29/seat), competition, team (3 founders, ex-Epic), roadmap, ask ($3M seed). Clean, clinical look in blues. Investor audience.",
      { intent: "A 12-slide seed pitch deck for Nimbus.", taskType: "deck", complete: true, plan: [], questions: [] },
    );
    expect(body).toEqual({ status: "skipped_disabled", reason: "complete" });
    expect(decision?.slice(4, 7)).toEqual(["complete", null, "deck"]);
  });

  test("a cold email (not design) gets base questions only", async () => {
    const { body, decision, decisionQuestions } = await start(
      "Write a cold email to a hotel manager about our services",
      {
        intent: "A cold email to a hotel manager.",
        taskType: null,
        complete: false,
        plan: [],
        questions: [
          question("content", "Your offer", "What should the email offer the hotel?", [
            "Marketing design",
            "A website",
          ]),
          question("tone", "Tone", "How should it sound?", ["Friendly and short", "Formal", "Direct"]),
        ],
      },
    );
    expect(body.status).toBe("planning");
    expect(body.deliverable).toBeNull();
    expect(decisionQuestions).toEqual([
      { id: "q1", topic: "content", layer: "base" },
      { id: "q2", topic: "tone", layer: "base" },
    ]);
    expect(decision?.slice(4, 7)).toEqual(["questions", null, null]);
  });

  test("a planner whose provider fails opens a Ready plan with the reason, records why, and builds nothing", async () => {
    const db: FakeDb = { plan: null, decisions: [] };
    const handlers = createBriefPlannerHandlers(makePool(db), {
      plan: (input) =>
        planRound(input, {
          model: { model: "scripted-haiku", ask: async () => ({ ok: false, reason: "provider_error", usage: null }) },
        }),
      submitTurn: async () => {
        throw new Error("never");
      },
    });
    const response = await handlers.handleStart(
      new Request(`http://localhost/tasks/${TASK}/brief/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "I need a landing page" }),
      }),
      CTX,
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body.status).toBe("ready");
    expect(body.planner_failure).toBe("provider_error");
    expect(db.plan?.planner_error).toBe("provider_error");
    expect(db.decisions[0]?.slice(4, 6)).toEqual(["failed", "provider_error"]);
  });
});

describe("a client from before open_text and hints (#4876)", () => {
  const EGG_SCRIPT: Scripted = {
    intent: "A landing page for an egg delivery company.",
    taskType: "landing_page",
    complete: false,
    plan: [],
    questions: [
      question("name", "Name", "What's your company, business or idea called?", []),
      question("website", "Website", "Do you have a website?", []),
      question("about_business", "About", "Tell us a bit more about it.", []),
      question("goal", "Goal", "What should a visitor do?", ["Subscribe weekly", "Order once"]),
    ],
  };

  test("the version header and its value are the literals the UI sends", () => {
    expect(BRIEF_PLAN_VERSION_HEADER).toBe("X-Brief-Plan-Version");
    expect(BRIEF_PLAN_VERSION).toBe("2");
  });

  test("without the header, the plan has no hints key and the open text is a text card", async () => {
    const legacyClients: Array<Record<string, string>> = [{}, { [BRIEF_PLAN_VERSION_HEADER]: "1" }];
    for (const headers of legacyClients) {
      const { body } = await start("I need a landing page for an egg delivery company", EGG_SCRIPT, headers);
      const asked = (body.rounds?.[0]?.questions ?? []) as Array<Record<string, unknown>>;
      expect(asked.map((item) => [item.topic, item.kind])).toEqual([
        ["name", "text"],
        ["website", "url"],
        ["about_business", "text"],
        ["goal", "choice"],
      ]);
      // Exactly the keys a question had before #4876, in every question.
      for (const item of asked) {
        expect(Object.keys(item).sort()).toEqual(
          ["allow_other", "header", "id", "kind", "layer", "options", "text", "topic"].sort(),
        );
      }
    }
  });

  test("with the header, the same plan carries the open text and its hints", async () => {
    const { body } = await start("I need a landing page for an egg delivery company", EGG_SCRIPT);
    const asked = (body.rounds?.[0]?.questions ?? []) as unknown as Array<{
      topic: string;
      kind: string;
      hints: string[];
    }>;
    expect(asked.find((item) => item.topic === "about_business")).toMatchObject({ kind: "open_text" });
    expect(asked.every((item) => Array.isArray(item.hints))).toBe(true);
  });

  test("a typed answer to an open text is accepted, as an old client sends it for the text card it saw", () => {
    const round: BriefRound = {
      questions: [
        {
          id: "q3",
          topic: "about_business",
          header: "About",
          text: "Tell us a bit more about it.",
          kind: "open_text",
          options: [],
          allowOther: false,
          hints: ["How it started"],
        },
      ],
      answers: {},
      askedAt: "2026-11-13T00:00:00.000Z",
      answeredAt: null,
    };
    expect(() => validateAnswersForRound(round, { q3: { text: "A family farm." } })).not.toThrow();
  });
});
