import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as v from "valibot";
import { answerBrief, BriefMessagePayloadSchema, fetchBriefPlan } from "../brief-planner";

/**
 * The brief planner's boundary (AWE-243): the planner's question ids are
 * opaque (`mainGoal`, `landing_page`) and must survive the snake/camel
 * conversion, so they travel as values. These run the real conversion.
 */

const originalFetch = globalThis.fetch;
const originalLocalStorage = globalThis.localStorage;

/** The client reads the shared session token from storage before it calls. */
function installStorage(): void {
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    writable: true,
    value: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
      clear: () => {},
      key: () => null,
      length: 0,
    },
  });
}

beforeEach(() => {
  installStorage();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalLocalStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage;
  else
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      writable: true,
      value: originalLocalStorage,
    });
});

function stubFetch(body: unknown): Array<{ url: string; init: RequestInit | undefined }> {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return calls;
}

function planWith(questionId: string, answerQuestionId: string): unknown {
  return {
    task_id: "task-1",
    status: "planning",
    prompt: "A landing page",
    model_id: null,
    deliverable: null,
    summary: null,
    outcome: null,
    brand: null,
    planner_error: null,
    build_message_id: null,
    max_rounds: 3,
    rounds: [
      {
        questions: [
          {
            id: questionId,
            topic: "goal",
            header: "Main goal",
            text: "What is it for?",
            kind: "choice",
            options: [{ id: "sell", label: "Sell something" }],
            allow_other: false,
          },
        ],
        answers: [{ question_id: answerQuestionId, option_ids: ["sell"] }],
        asked_at: "2026-11-03T09:00:00.000Z",
        answered_at: null,
      },
    ],
    created_at: "2026-11-03T09:00:00.000Z",
    updated_at: "2026-11-03T09:00:00.000Z",
  };
}

describe("the brief planner's boundary", () => {
  test("a mixed-case question id keeps its answer", async () => {
    stubFetch(planWith("mainGoal", "mainGoal"));
    const plan = await fetchBriefPlan("task-1");
    expect(plan.rounds[0]?.questions[0]?.id).toBe("mainGoal");
    expect(plan.rounds[0]?.answers).toEqual([{ questionId: "mainGoal", optionIds: ["sell"] }]);
  });

  test("an underscored question id keeps its answer", async () => {
    stubFetch(planWith("landing_page", "landing_page"));
    const plan = await fetchBriefPlan("task-1");
    expect(plan.rounds[0]?.questions[0]?.id).toBe("landing_page");
    expect(plan.rounds[0]?.answers).toEqual([{ questionId: "landing_page", optionIds: ["sell"] }]);
  });

  test("the question id is sent as a value, so the conversion cannot rename it", async () => {
    const calls = stubFetch(planWith("mainGoal", "mainGoal"));
    await answerBrief("task-1", { round: 1, answers: [{ questionId: "mainGoal", optionIds: ["sell"] }] });
    const sent = JSON.parse(String(calls[0]?.init?.body)) as {
      round: number;
      answers: Array<{ question_id: string; option_ids: string[] }>;
    };
    expect(sent.round).toBe(1);
    expect(sent.answers).toEqual([{ question_id: "mainGoal", option_ids: ["sell"] }]);
  });

  test("the brand the lookup found reaches the card in camelCase, with its reason", async () => {
    stubFetch({
      ...(planWith("q1", "q1") as Record<string, unknown>),
      brand: {
        status: "found",
        reason: null,
        facts: {
          name: "Roastery",
          logo_url: "/api/teams/66666666-6666-4666-8666-666666666666/brand-logo?v=1-aaaaaaaa",
          colors: ["#b45309"],
          tagline: "Small-batch coffee",
        },
      },
    });
    const plan = await fetchBriefPlan("task-1");
    expect(plan.brand?.facts?.logoUrl).toBe("/api/teams/66666666-6666-4666-8666-666666666666/brand-logo?v=1-aaaaaaaa");
  });

  test("a brand status the card does not know is refused at the boundary", async () => {
    stubFetch({
      ...(planWith("q1", "q1") as Record<string, unknown>),
      brand: { status: "maybe", reason: null, facts: null },
    });
    await expect(fetchBriefPlan("task-1")).rejects.toThrow();
  });

  test("a malformed plan is refused at the boundary, not rendered", async () => {
    stubFetch({ task_id: "task-1", status: "planning" });
    await expect(fetchBriefPlan("task-1")).rejects.toThrow();
  });
});

describe("the question contract (#4876)", () => {
  const brief = (question: Record<string, unknown>) => ({
    deliverable: "landing_page",
    summary: null,
    outcome: "build",
    rounds: [{ questions: [question], answers: [] }],
  });
  const about = {
    id: "q3",
    topic: "about_business",
    header: "About",
    text: "Tell us a bit more about it.",
    kind: "open_text",
    options: [],
    allowOther: true,
    hints: ["How it started", "Where you're based"],
    layer: "base",
  };

  test("an open text with its hints decodes; a question without hints gets an empty list", () => {
    const parsed = v.safeParse(BriefMessagePayloadSchema, brief(about));
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.output.rounds[0]?.questions[0]?.hints).toEqual([
      "How it started",
      "Where you're based",
    ]);
    const { hints: _hints, ...withoutHints } = about;
    const bare = v.safeParse(BriefMessagePayloadSchema, brief({ ...withoutHints, kind: "text" }));
    expect(bare.success && bare.output.rounds[0]?.questions[0]?.hints).toEqual([]);
  });

  test("an unknown kind is refused", () => {
    expect(v.safeParse(BriefMessagePayloadSchema, brief({ ...about, kind: "slider" })).success).toBe(false);
  });
});
