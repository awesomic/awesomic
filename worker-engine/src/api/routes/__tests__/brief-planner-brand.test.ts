import { describe, expect, test } from "bun:test";
import { scriptedPlan } from "@/agent/brief-planner/__tests__/scripted-planner.ts";
import type { BrandLookupOutcome } from "@/agent/brief-planner/brand-lookup.ts";
import type { PlanRoundInput } from "@/agent/brief-planner/planner.ts";
import type { SubmitAgentTurnResult } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createBriefPlannerHandlers, type SubmitBriefTurn } from "@/api/routes/brief-planner.ts";
import type { PgPool } from "@/db/pool.ts";
import type { TaskSource } from "@/marketplace/source-guard.ts";
import type { PlanRoundRecord } from "@/modules/planner/index.ts";
import { saveBriefBrand } from "@/modules/planner/index.ts";
import { ConflictError, ForbiddenError } from "@/shared/errors.ts";
import type { BrandFacts, BriefQuestion } from "@/shared/types/brief-plan.ts";
import { heldPlannerClaims, plannerClaimQuery } from "./planner-claims-fake.ts";

/**
 * The brief planner's brand routes (AWE-244).
 *
 * A fake pool, a fake planner and a fake turn submitter: no database, no
 * model, no agent, and no crawl — the lookup is injected.
 */

const OWNER = "11111111-1111-4111-8111-111111111111";
/** A cross-team project collaborator: they edit the project, but are not one of the team's members. */
const COLLABORATOR = "22222222-2222-4222-8222-222222222222";
const TEAM = "66666666-6666-4666-8666-666666666666";
const TASK = "33333333-3333-4333-8333-333333333333";
const MESSAGE = "44444444-4444-4444-8444-444444444444";
const SESSION = "55555555-5555-4555-8555-555555555555";

/** The brand the team already had before this task. */
interface SavedBrandRow {
  name: string;
  palette: { colors: string[] };
  logo_urls: { primary?: string };
  tagline: string;
}

const SAVED_BRAND: SavedBrandRow = {
  name: "Saved Roastery",
  palette: { colors: ["#b45309", "#1c1917"] },
  logo_urls: { primary: "/api/teams/66666666-6666-4666-8666-666666666666/brand-logo?v=1-aaaaaaaa" },
  tagline: "Quiet and warm",
};

/** The brand the lookup found on the client's site, as the plan stores it. */
const FOUND_BRAND = {
  name: "Roastery",
  logo_url: null,
  colors: ["#b45309"],
  tagline: "Small-batch coffee roasted in Lisbon.",
};

/** The same brand, as the code that writes it holds it. */
const BRAND_FACTS: BrandFacts = {
  name: "Roastery",
  logoUrl: null,
  colors: ["#b45309"],
  tagline: "Small-batch coffee roasted in Lisbon.",
};

interface PlanRow {
  task_id: string;
  user_id: string;
  team_id: string | null;
  prompt: string;
  model_id: string | null;
  deliverable: string | null;
  status: string;
  rounds: unknown;
  summary: string | null;
  brand: Record<string, unknown> | null;
  outcome: string | null;
  build_message_id: string | null;
  planner_error: string | null;
  created_at: Date;
  updated_at: Date;
  /** The row's own version, as the store compares it. */
  updated_at_version: string;
  /** Only the insert answers it: `xmax = 0` says this call wrote the row. */
  inserted?: boolean;
  /** The context the client's first message carried (AWE-243). */
  submission_context: Record<string, unknown> | null;
}

interface FakeState {
  task: { id: string; created_by: string | null; team_id: string | null; source: TaskSource };
  settings: { enabled: boolean; enabled_since: Date | null; updated_by: string | null; updated_at: Date | null };
  plan: PlanRow | null;
  /** The team's saved brand, or null when the team has none. */
  savedBrand: SavedBrandRow | null;
  /** Every write to `brand_configs`. */
  brandWrites: Array<{ teamId: string; name: string }>;
  /** What the planner was asked, so the test can see what the route told it. */
  plannerInputs: PlanRoundInput[];
  /** The users who hold a membership in the task's team. */
  teamMembers: string[];
  /** Every brand change loses its compare-and-set, as under a burst of concurrent writes. */
  brandRaceLost?: boolean;
}

function newState(overrides: Partial<FakeState> = {}): FakeState {
  return {
    task: { id: TASK, created_by: OWNER, team_id: TEAM, source: "agent" },
    settings: {
      enabled: true,
      enabled_since: new Date("2026-11-01T00:00:00Z"),
      updated_by: null,
      updated_at: new Date(),
    },
    plan: null,
    savedBrand: null,
    brandWrites: [],
    plannerInputs: [],
    teamMembers: [OWNER],
    ...overrides,
  };
}

/** `claims`: where the planner's call claims live; another object is a claim that lapsed for this pool. */
function makePool(state: FakeState, claims: object = state): PgPool {
  return {
    query: async (sql: string, params: unknown[] = []) => {
      const claim = plannerClaimQuery(claims, sql, params);
      if (claim) return claim;
      if (sql.includes("FROM tasks t") && sql.includes("WHERE t.id = $1")) return { rows: [state.task] };
      // The task's access row: the routes' gate asks for it (the creator keeps their own task).
      if (sql.includes("FROM tasks WHERE id = $1")) {
        return {
          rows: [
            {
              created_by: state.task.created_by,
              team_id: state.task.team_id,
              project_id: null,
              kind: "agent",
              parent_task_id: null,
            },
          ],
        };
      }
      if (sql.includes("AS first_turn")) return { rows: [{ first_turn: true }] };
      // The brand write's own gate: a membership in the plan's team.
      if (sql.includes("FROM memberships team_member") && sql.includes("AS member")) {
        return { rows: [{ member: params[0] === TEAM && state.teamMembers.includes(params[1] as string) }] };
      }
      if (sql.includes("FROM brief_planner_settings")) return { rows: [state.settings] };
      if (sql.includes("FROM brand_configs WHERE team_id = $1")) {
        const brand = state.savedBrand;
        if (!brand) return { rows: [] };
        return {
          rows: [
            {
              name: brand.name,
              palette: brand.palette,
              logo_urls: brand.logo_urls,
              tagline: brand.tagline,
            },
          ],
        };
      }
      if (sql.includes("INSERT INTO brand_configs")) {
        // The unique index on team_id makes the second write a no-op.
        if (state.brandWrites.some((write) => write.teamId === params[0])) return { rows: [] };
        state.brandWrites.push({ teamId: params[0] as string, name: params[1] as string });
        state.savedBrand = {
          name: params[1] as string,
          palette: JSON.parse(params[2] as string) as { colors: string[] },
          logo_urls: JSON.parse(params[3] as string) as { primary?: string },
          tagline: (params[4] as string | null) ?? "",
        };
        return { rows: [{ id: "brand-row" }] };
      }
      if (sql.includes("FROM task_brief_plans WHERE task_id = $1")) return { rows: state.plan ? [state.plan] : [] };
      if (sql.includes("INSERT INTO task_brief_plans")) {
        state.plan = {
          task_id: params[0] as string,
          user_id: params[1] as string,
          team_id: (params[2] as string | null) ?? null,
          prompt: params[3] as string,
          model_id: (params[4] as string | null) ?? null,
          deliverable: (params[8] as string | null) ?? null,
          status: params[6] as string,
          rounds: JSON.parse(params[7] as string) as unknown,
          summary: (params[9] as string | null) ?? null,
          // The brand the plan opens with.
          brand: params[5] ? (JSON.parse(params[5] as string) as Record<string, unknown>) : null,
          // The context the first message carried.
          submission_context: params[11] ? (JSON.parse(params[11] as string) as Record<string, unknown>) : null,
          outcome: null,
          build_message_id: null,
          planner_error: (params[10] as string | null) ?? null,
          created_at: new Date(),
          updated_at: new Date(),
          updated_at_version: "000001",
          inserted: true,
        };
        return { rows: [state.plan] };
      }
      // The brand-only writes: they touch the brand column and nothing else,
      // and they do not move the row's version.
      if (sql.includes("UPDATE task_brief_plans") && sql.includes("SET brand =")) {
        if (!state.plan) return { rows: [], rowCount: 0 };
        const none = { rows: [], rowCount: 0 };
        const written = JSON.parse(params[1] as string) as Record<string, unknown>;
        const open = state.plan.status === "planning" || state.plan.status === "ready";
        if (sql.includes("brand->>'status' = 'looking'")) {
          // A lookup's result: it lands over the `looking` it answers, for the site it was started for.
          if (!open || state.plan.brand?.status !== "looking") return none;
          const bound = state.plan.brand?.lookup_url;
          if (bound && bound !== params[2]) return none;
        } else if (sql.includes("IS NOT DISTINCT FROM")) {
          // The brand change: it lands only while the column holds what the decision read.
          if (!open || state.brandRaceLost) return none;
          const held = state.plan.brand === null ? null : JSON.stringify(state.plan.brand);
          if (held !== params[2]) return none;
        }
        const merge = sql.includes("|| $2::jsonb");
        state.plan = { ...state.plan, brand: merge ? { ...(state.plan.brand ?? {}), ...written } : written };
        return { rows: [state.plan], rowCount: 1 };
      }
      if (sql.includes("UPDATE task_brief_plans")) {
        if (!state.plan) return { rows: [] };
        // The write lands only while the row still has the status and the
        // version the caller read.
        const expectedStatus = params[9] as string | null;
        const expectedUpdatedAt = params[10] as string | null;
        if (expectedStatus !== null && state.plan.status !== expectedStatus) return { rows: [] };
        if (expectedUpdatedAt !== null && state.plan.updated_at_version !== expectedUpdatedAt) return { rows: [] };
        state.plan = {
          ...state.plan,
          model_id: (params[1] as string | null) ?? null,
          deliverable: (params[2] as string | null) ?? null,
          status: params[3] as string,
          rounds: JSON.parse(params[4] as string) as unknown,
          summary: (params[5] as string | null) ?? null,
          // The brand is not part of a plan write: it keeps what it had.
          outcome: (params[6] as string | null) ?? null,
          build_message_id: (params[7] as string | null) ?? null,
          planner_error: (params[8] as string | null) ?? null,
          updated_at: new Date(),
          updated_at_version: "000002",
        };
        return { rows: [state.plan] };
      }
      return { rows: [] };
    },
  } as unknown as PgPool;
}

function ctxFor(userId: string, overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    userId,
    email: "owner@example.com",
    name: "Owner",
    userRole: "user",
    sessionToken: "token",
    teamId: TEAM,
    teamName: "Team",
    teamRole: "owner",
    ...overrides,
  } as AuthContext;
}

function req(path: string, method = "GET", body?: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** The questions the model would ask, before the rules filter them. */
const RAW_QUESTIONS: BriefQuestion[] = [
  {
    id: "q1",
    topic: "website",
    header: "Website",
    text: "Which site should we use as the starting point?",
    kind: "url",
    options: [],
    allowOther: true,
  },
  {
    id: "q2",
    topic: "sections",
    header: "Sections",
    text: "Which sections should it have?",
    kind: "choice",
    options: [
      { id: "hero_pricing", label: "Hero + pricing" },
      { id: "one_pager", label: "One long page" },
    ],
    allowOther: true,
  },
];

/** The follow-up round: a topic the first round did not ask (a topic is never asked twice). */
const FOLLOW_UP_QUESTIONS: BriefQuestion[] = [
  {
    id: "q3",
    topic: "audience",
    header: "Audience",
    text: "Who is it for?",
    kind: "choice",
    options: [
      { id: "home", label: "Home brewers" },
      { id: "cafes", label: "Cafés" },
    ],
    allowOther: true,
  },
];

/**
 * A planner that asks the raw questions and lets the real rules filter them,
 * so the test sees the rule the route put in place — not a fake of it.
 */
function plannerFor(state: FakeState) {
  return scriptedPlan(
    (input) => (input.roundNumber === 1 ? RAW_QUESTIONS : FOLLOW_UP_QUESTIONS),
    (input) => state.plannerInputs.push(input),
  );
}

/** A first round that says the request already has everything it needs. */
const READY_OUTCOME = {
  status: "ready" as const,
  deliverable: "landing_page",
  questions: [] as BriefQuestion[],
  summary: "A landing page.",
  failure: null,
  planSteps: [],
  record: {
    round: 1,
    attempt: 1,
    outcome: "complete",
    reason: null,
    taskType: "landing_page",
    category: null,
    persona: null,
    intent: "A landing page.",
    model: "fake-planner",
    latencyMs: 5,
    questions: [],
    planSteps: [],
    usage: null,
  } satisfies PlanRoundRecord,
};

/** Waits for the background lookup to write the brand onto the plan. */
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

function fakeSubmitter(calls: Array<{ content: string }>): SubmitBriefTurn {
  return async (input) => {
    calls.push({ content: input.content });
    return {
      kind: "accepted",
      replay: false,
      messageId: MESSAGE,
      sessionId: SESSION,
      queued: true,
    } as SubmitAgentTurnResult;
  };
}

describe("the brief planner's brand", () => {
  // Criterion 1.
  test("a team with a saved brand is never asked for the website and sees the saved brand", async () => {
    const state = newState({ savedBrand: SAVED_BRAND });
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });

    const response = await handlers.handleStart(
      req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page for our coffee shop" }),
      ctxFor(OWNER),
    );

    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      brand: { status: string; facts: { name: string; tagline: string } };
      rounds: Array<{ questions: Array<{ topic: string }> }>;
    };
    // The saved brand is on the plan, and the client sees it.
    expect(body.brand.status).toBe("saved");
    expect(body.brand.facts.name).toBe("Saved Roastery");
    expect(body.brand.facts.tagline).toBe("Quiet and warm");
    // The website question was never asked.
    const topics = body.rounds.flatMap((round) => round.questions.map((question) => question.topic));
    expect(topics).not.toContain("website");
    // And the planner was told about the brand, so it could ask about the name.
    expect(state.plannerInputs[0]?.brand?.name).toBe("Saved Roastery");
  });

  test("a request complete because the team's brand is known goes out carrying that brand", async () => {
    const state = newState({ savedBrand: SAVED_BRAND });
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: async (input: PlanRoundInput) => {
        state.plannerInputs.push(input);
        return { ...READY_OUTCOME };
      },
    });

    const response = await handlers.handleStart(
      req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page to sell our beans" }),
      ctxFor(OWNER),
    );

    // Nothing is planned: the client sends its own message, with the brand after its words.
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; reason: string; brief_context?: string };
    expect(body.status).toBe("skipped_disabled");
    expect(body.reason).toBe("complete");
    expect(state.plan).toBeNull();
    expect(state.plannerInputs[0]?.brand?.name).toBe("Saved Roastery");
    expect(body.brief_context).toContain("Brand (the team's saved brand):");
    expect(body.brief_context).toContain("name: Saved Roastery");
    expect(body.brief_context).toContain("colors: #b45309, #1c1917");
    expect(body.brief_context).toContain("tagline: Quiet and warm");
  });

  test("a complete request from a team with no saved brand goes out as typed", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: async () => ({ ...READY_OUTCOME }),
    });

    const response = await handlers.handleStart(
      req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page for roastery.example to sell beans" }),
      ctxFor(OWNER),
    );

    expect(await response.json()).toEqual({ status: "skipped_disabled", reason: "complete" });
  });

  test("an empty answer to the website question leaves it open", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });
    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    await handlers.handleAnswer(
      req(`/tasks/${TASK}/brief/answer`, "POST", {
        round: 1,
        answers: [{ question_id: "q1" }, { question_id: "q2", option_ids: ["hero_pricing"] }],
      }),
      ctxFor(OWNER),
    );
    // Nothing was said about the website: it is neither answered nor "no website".
    const second = state.plannerInputs[1];
    expect(second?.websiteAnswered).toBe(false);
    expect(second?.noWebsite).toBe(false);
  });

  test("a site choice that keeps losing the brand race answers a conflict, never a 500", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });
    await handlers.handleStart(
      req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page, see https://roastery.example/" }),
      ctxFor(OWNER),
    );
    state.brandRaceLost = true;
    await expect(
      handlers.handleSiteIntent(
        req(`/tasks/${TASK}/brief/site-intent`, "POST", { url: "https://roastery.example/", intent: "own" }),
        ctxFor(OWNER),
      ),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  // Criterion 3.
  test("a site with nothing usable ends as not found, and the planner moves on", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
      // The site gave nothing usable.
      lookupBrand: async () => ({ found: false as const, reason: "no_brand" as const }),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    const response = await handlers.handleAnswer(
      req(`/tasks/${TASK}/brief/answer`, "POST", {
        round: 1,
        answers: [{ question_id: "q1", text: "https://roastery.example/" }],
      }),
      ctxFor(OWNER),
    );

    const body = (await response.json()) as {
      brand: { status: string; reason: string | null };
      rounds: Array<{ questions: Array<{ topic: string }> }>;
    };
    // The planner moved on: the next round is on screen.
    expect(body.rounds).toHaveLength(2);

    // The lookup runs in the background, so the plan carries the reason once
    // it has landed. The reason travels on the wire: the card says what
    // happened, not just that there is no brand.
    await flush();
    const plan = (await (await handlers.handleGet(req(`/tasks/${TASK}/brief`, "GET"), ctxFor(OWNER))).json()) as {
      brand: { status: string; reason: string | null };
    };
    expect(plan.brand.status).toBe("not_found");
    expect(plan.brand.reason).toBe("no_brand");
    // A topic is never asked twice: the follow-up asks what the first round did not.
    expect(body.rounds[1]?.questions.map((question) => question.topic)).toEqual(["audience"]);

    await flush();
    expect(state.plan?.brand?.status).toBe("not_found");
  });

  // Criterion 5.
  test("confirming the found brand writes the team's brand once, and an existing brand is kept", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    // The plan carries the brand the lookup found.
    const started = state.plan;
    if (!started) throw new Error("the plan must exist");
    state.plan = {
      ...started,
      brand: { status: "found", facts: FOUND_BRAND },
    };

    const first = await handlers.handleConfirmBrand(req(`/tasks/${TASK}/brief/brand/confirm`, "POST"), ctxFor(OWNER));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ status: "saved", saved: true, existing: false });
    expect(state.brandWrites).toHaveLength(1);
    expect(state.brandWrites[0]?.name).toBe("Roastery");

    // A second confirmation never overwrites the brand the team already has.
    const second = await handlers.handleConfirmBrand(req(`/tasks/${TASK}/brief/brand/confirm`, "POST"), ctxFor(OWNER));
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ status: "existing", saved: false, existing: true });
    expect(state.brandWrites).toHaveLength(1);
  });

  // Criterion 6.
  test("a lookup slower than the time box never blocks the next question or the build", async () => {
    const state = newState();
    const calls: Array<{ content: string }> = [];
    // A lookup that never comes back: the route must not wait for it.
    const handlers = createBriefPlannerHandlers(makePool(state), {
      // A round of questions, then the follow-up finds nothing more and the plan is Ready.
      plan: scriptedPlan(
        (input) => (input.roundNumber === 1 ? RAW_QUESTIONS : FOLLOW_UP_QUESTIONS),
        (input) => state.plannerInputs.push(input),
      ),
      submitTurn: fakeSubmitter(calls),
      lookupBrand: () => new Promise(() => {}),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));

    const guard = <T>(promise: Promise<T>): Promise<T> =>
      Promise.race([
        promise,
        new Promise<T>((_, reject) => setTimeout(() => reject(new Error("the request was blocked")), 2_000)),
      ]);

    // The next question is asked without waiting for the lookup.
    const answer = await guard(
      handlers.handleAnswer(
        req(`/tasks/${TASK}/brief/answer`, "POST", {
          round: 1,
          answers: [{ question_id: "q1", text: "https://roastery.example/" }],
        }),
        ctxFor(OWNER),
      ),
    );
    expect(answer.status).toBe(200);
    const answered = (await answer.json()) as { rounds: Array<{ questions: Array<{ topic: string }> }> };
    expect(answered.rounds).toHaveLength(2);
    // The website question is not asked again; the next question is on screen.
    expect(answered.rounds[1]?.questions.map((question) => question.topic)).toEqual(["audience"]);

    // The plan is Ready after the second answer, and the build goes through.
    const second = await guard(
      handlers.handleAnswer(
        req(`/tasks/${TASK}/brief/answer`, "POST", {
          round: 2,
          answers: [{ question_id: "q3", option_ids: ["home"] }],
        }),
        ctxFor(OWNER),
      ),
    );
    expect(second.status).toBe(200);
    expect(((await second.json()) as { status: string }).status).toBe("ready");

    const build = await guard(
      handlers.handleBuild(req(`/tasks/${TASK}/brief/build`, "POST", { outcome: "build" }), ctxFor(OWNER)),
    );
    expect(build.status).toBe(202);
    expect(calls).toHaveLength(1);
  });

  test("an address the guard refused is told apart from a site that gave nothing", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
      // The guard refused the address.
      lookupBrand: async () => ({ found: false as const, reason: "blocked" as const }),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    await handlers.handleAnswer(
      req(`/tasks/${TASK}/brief/answer`, "POST", {
        round: 1,
        answers: [{ question_id: "q1", text: "http://roastery.example/" }],
      }),
      ctxFor(OWNER),
    );

    await flush();
    const plan = (await (await handlers.handleGet(req(`/tasks/${TASK}/brief`, "GET"), ctxFor(OWNER))).json()) as {
      brand: { status: string; reason: string | null };
    };
    expect(plan.brand.status).toBe("not_found");
    // Not "no_brand": the address was refused, and the client is told so.
    expect(plan.brand.reason).toBe("blocked");
  });

  // The race the review found: the brand lands while the client keeps answering.
  test("the brand write touches the brand column only, never the round the client answered", async () => {
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        return { rows: [] };
      },
    } as unknown as PgPool;

    await saveBriefBrand(pool, TASK, {
      status: "found",
      facts: BRAND_FACTS,
      reason: null,
    });

    expect(queries).toHaveLength(1);
    expect(queries[0]).toContain("|| $2::jsonb");
    // The round, the status and the rest of the plan are not in the write: a
    // brand that rode along with a plan write would carry a stale snapshot.
    expect(queries[0]).not.toContain("rounds");
    expect(queries[0]).not.toContain("status =");
    expect(queries[0]).not.toContain("summary");
  });

  // The same race, the other way round: the lookup finds the brand while the
  // client is still answering.
  test("an answer saved after the lookup found the brand never puts the brand back to looking", async () => {
    const state = newState();
    const gate: { resolve?: (value: BrandLookupOutcome) => void } = {};
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
      // A lookup that finishes only when this test says so.
      lookupBrand: () =>
        new Promise((resolve) => {
          gate.resolve = resolve;
        }),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    // Round 1: the client gives the website, and the lookup starts.
    await handlers.handleAnswer(
      req(`/tasks/${TASK}/brief/answer`, "POST", {
        round: 1,
        answers: [{ question_id: "q1", text: "https://roastery.example/" }],
      }),
      ctxFor(OWNER),
    );

    // The lookup finds the brand first.
    gate.resolve?.({ found: true, lookup: { facts: BRAND_FACTS, logo: null } });
    await flush();
    expect(state.plan?.brand?.status).toBe("found");

    // The client answers the next round.
    await handlers.handleAnswer(
      req(`/tasks/${TASK}/brief/answer`, "POST", {
        round: 2,
        answers: [{ question_id: "q3", option_ids: ["home"] }],
      }),
      ctxFor(OWNER),
    );

    // The brand the lookup found is still on the plan, and the answer the
    // client gave is still on the plan.
    const brand = state.plan?.brand as { status?: string; facts?: { name?: string } } | null;
    expect(brand?.status).toBe("found");
    expect(brand?.facts?.name).toBe("Roastery");
    const rounds = state.plan?.rounds as Array<{ answers: Record<string, unknown> }>;
    expect(rounds[1]?.answers.q3).toEqual({ option_ids: ["home"] });
  });
  test("two workers answering one round: the second finds the task claimed and calls no model", async () => {
    const state = newState();
    const planner = plannerFor(state);
    const waiting: Array<() => void> = [];
    let calls = 0;
    const worker = () =>
      createBriefPlannerHandlers(makePool(state), {
        plan: async (input) => {
          if (input.roundNumber === 2) {
            calls += 1;
            await new Promise<void>((resolve) => waiting.push(resolve));
          }
          return planner(input);
        },
        lookupBrand: () => new Promise(() => {}),
      });
    const [first, second] = [worker(), worker()];
    await first.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    const answer = (on: typeof first) =>
      on.handleAnswer(
        req(`/tasks/${TASK}/brief/answer`, "POST", { round: 1, answers: [{ question_id: "q1", text: "Clean" }] }),
        ctxFor(OWNER),
      );
    const winner = answer(first);
    while (waiting.length < 1) await flush();
    // The first worker's claim is in the shared database: the second is refused before any model call.
    await expect(answer(second)).rejects.toBeInstanceOf(ConflictError);
    expect(calls).toBe(1);
    waiting[0]?.();
    expect((await winner).status).toBe(200);
    expect(heldPlannerClaims(state)).toEqual([]);
  });

  // Two tabs answer the same round with different websites. Only the answer
  // whose write lands may start a crawl: the loser's brand could otherwise
  // become the one the build uses and the team saves.
  test("an answer that loses the version check calls no model and starts no lookup", async () => {
    const state = newState();
    const lookups: string[] = [];
    const planner = plannerFor(state);
    // Both answers read the same version of the plan. The claim keeps that
    // from happening while the first call holds it, so the second worker here
    // sees that claim as lapsed (a worker that stopped mid-call): the version
    // check on the answers' own write is then the last guard.
    const waiting: Array<() => void> = [];
    let followUps = 0;
    const worker = (claims?: object) =>
      createBriefPlannerHandlers(makePool(state, claims), {
        plan: async (input) => {
          if (input.roundNumber === 2) {
            followUps += 1;
            await new Promise<void>((resolve) => waiting.push(resolve));
          }
          return planner(input);
        },
        // A lookup that never comes back, so the brand stays as the answer left it.
        lookupBrand: (url) => {
          lookups.push(url);
          return new Promise(() => {});
        },
      });
    const workers = [worker(), worker({})];
    const handlers = workers[0] as ReturnType<typeof worker>;

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    const answerWith = (url: string, on = handlers) =>
      on.handleAnswer(
        req(`/tasks/${TASK}/brief/answer`, "POST", { round: 1, answers: [{ question_id: "q1", text: url }] }),
        ctxFor(OWNER),
      );
    const winner = answerWith("https://winner.example/");
    const loser = answerWith("https://loser.example/", workers[1]);
    // The losing answer is refused at its write, before any model call.
    await expect(loser).rejects.toBeInstanceOf(ConflictError);
    while (waiting.length < 1) await flush();
    expect(followUps).toBe(1);
    // The winner's follow-up is still out, so nothing is looked up yet.
    expect(lookups).toEqual([]);
    expect(state.plan?.brand?.status).toBe("idle");

    waiting[0]?.();
    const won = await winner;
    expect(won.status).toBe(200);
    // The answer that landed shows the brand as looking and starts one lookup.
    expect(((await won.json()) as { brand: { status: string } }).brand.status).toBe("looking");
    expect(state.plan?.brand?.status).toBe("looking");
    await flush();
    // The losing answer started no crawl of its own.
    expect(lookups).toEqual(["https://winner.example"]);
  });

  // Editing the task is not membership of the team: a cross-team project
  // collaborator's task belongs to the project's team, and the brand is that
  // whole team's.
  test("only a member of the plan's team can confirm its brand; a project editor from outside it cannot", async () => {
    const state = newState({ teamMembers: [] });
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    const started = state.plan;
    if (!started) throw new Error("the plan must exist");
    state.plan = { ...started, brand: { status: "found", facts: FOUND_BRAND } };

    // The task's creator edits the task, but holds no membership in its team.
    await expect(
      handlers.handleConfirmBrand(req(`/tasks/${TASK}/brief/brand/confirm`, "POST"), ctxFor(OWNER)),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(state.brandWrites).toEqual([]);
    expect(state.savedBrand).toBeNull();

    // Once they are a member, the same confirmation saves the brand.
    state.teamMembers = [OWNER];
    const saved = await handlers.handleConfirmBrand(req(`/tasks/${TASK}/brief/brand/confirm`, "POST"), ctxFor(OWNER));
    expect(saved.status).toBe(200);
    expect(state.brandWrites).toEqual([{ teamId: TEAM, name: "Roastery" }]);
  });

  test("a platform admin may confirm a team's brand without a membership", async () => {
    const state = newState({
      teamMembers: [],
      task: { id: TASK, created_by: COLLABORATOR, team_id: TEAM, source: "agent" },
    });
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });
    const admin = ctxFor(COLLABORATOR, { userRole: "admin" });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), admin);
    const started = state.plan;
    if (!started) throw new Error("the plan must exist");
    state.plan = { ...started, brand: { status: "found", facts: FOUND_BRAND } };

    const saved = await handlers.handleConfirmBrand(req(`/tasks/${TASK}/brief/brand/confirm`, "POST"), admin);
    expect(saved.status).toBe(200);
    expect(state.brandWrites).toHaveLength(1);
  });

  // The Admin switch is read on every route: a plan that opened while the
  // planner was on writes nothing to the team's brand once it is off.
  test("confirming a brand after the planner was turned off writes nothing", async () => {
    const state = newState();
    const handlers = createBriefPlannerHandlers(makePool(state), {
      plan: plannerFor(state),
    });

    await handlers.handleStart(req(`/tasks/${TASK}/brief/start`, "POST", { prompt: "A landing page" }), ctxFor(OWNER));
    const started = state.plan;
    if (!started) throw new Error("the plan must exist");
    state.plan = { ...started, brand: { status: "found", facts: FOUND_BRAND } };
    state.settings = { ...state.settings, enabled: false };

    const response = await handlers.handleConfirmBrand(
      req(`/tasks/${TASK}/brief/brand/confirm`, "POST"),
      ctxFor(OWNER),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ status: "disabled", saved: false, existing: false });
    expect(state.brandWrites).toEqual([]);
    expect(state.savedBrand).toBeNull();
  });
});
