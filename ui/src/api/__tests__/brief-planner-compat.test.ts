import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as v from "valibot";
import { composeBrief } from "../../../../worker-engine/src/agent/brief-planner/compose-brief.ts";
import { userMessagePresentation } from "../../../../worker-engine/src/agent/task-conversation-user-presentation.ts";
import { serializeBriefPlan } from "../../../../worker-engine/src/api/routes/brief-planner.ts";
import type { PlannerDecisionView } from "../../../../worker-engine/src/modules/planner/index.ts";
import {
  NO_NAME_OPTION,
  BRIEF_PLAN_VERSION as WORKER_BRIEF_PLAN_VERSION,
  BRIEF_PLAN_VERSION_HEADER as WORKER_BRIEF_PLAN_VERSION_HEADER,
  type BriefPlan as WorkerBriefPlan,
} from "../../../../worker-engine/src/shared/types/brief-plan.ts";
import {
  answerBrief,
  BRIEF_PLAN_VERSION,
  BRIEF_PLAN_VERSION_HEADER,
  BriefMessagePayloadSchema,
  fetchBriefPlan,
  retryBrief,
  startBrief,
} from "../brief-planner";
import { snakeToCamel } from "../case";

/**
 * Previous client, new worker (#4876). A browser or desktop session keeps the
 * UI's JS it loaded until it reloads, so after the worker deploys it reads the
 * new worker's plans with the old strict schemas. The worker serves the legacy
 * question shape to any client that does not declare the new one; these run
 * the real worker serializers against the schemas that client actually has.
 */

/*
 * Frozen Production schemas: copied verbatim from `ui/src/api/brief-planner.ts`
 * on main at 7acef5b871166b9f53c1ae304d47fa0ca7af91d8 (the UI in Production
 * before #4876). Do not update them with the live schemas: they stand for a
 * client that can no longer change.
 */
const FrozenBriefQuestionSchema = v.strictObject({
  id: v.string(),
  topic: v.string(),
  header: v.string(),
  text: v.string(),
  kind: v.picklist(["choice", "text", "url"]),
  options: v.array(v.strictObject({ id: v.string(), label: v.string() })),
  allowOther: v.boolean(),
  layer: v.optional(v.nullable(v.picklist(["base", "task_type"])), null),
});
const FrozenBriefAnswerSchema = v.strictObject({
  questionId: v.string(),
  optionIds: v.optional(v.array(v.string())),
  text: v.optional(v.string()),
});
const FrozenBriefBrandFactsSchema = v.strictObject({
  name: v.string(),
  logoUrl: v.nullable(v.string()),
  colors: v.array(v.string()),
  tagline: v.nullable(v.string()),
});
const FrozenBriefSiteSchema = v.strictObject({
  url: v.string(),
  intent: v.picklist(["own", "reference", "unknown"]),
  chosen: v.boolean(),
  source: v.strictObject({
    kind: v.picklist(["prompt", "answer"]),
    round: v.nullable(v.number()),
    questionId: v.nullable(v.string()),
    topic: v.nullable(v.string()),
  }),
});
const FrozenBriefBrandSchema = v.strictObject({
  status: v.picklist(["idle", "looking", "found", "not_found", "saved"]),
  reason: v.nullable(v.picklist(["no_brand", "blocked", "timeout", "error"])),
  facts: v.nullable(FrozenBriefBrandFactsSchema),
  sites: v.optional(v.array(FrozenBriefSiteSchema), []),
  lookupUrl: v.optional(v.nullable(v.string()), null),
});
const FrozenPlannerDecisionSchema = v.strictObject({
  outcome: v.picklist(["questions", "complete", "failed"]),
  taskType: v.nullable(v.string()),
  taskTypeLabel: v.nullable(v.string()),
  latencyMs: v.pipe(v.number(), v.minValue(0)),
  questionsAsked: v.pipe(v.number(), v.integer(), v.minValue(0)),
  planSteps: v.array(v.string()),
});
const FrozenBriefPlanSchema = v.strictObject({
  taskId: v.string(),
  status: v.picklist(["planning", "ready", "building", "built", "skipped_disabled"]),
  prompt: v.string(),
  modelId: v.nullable(v.string()),
  deliverable: v.nullable(v.string()),
  templateTitle: v.optional(v.nullable(v.string()), null),
  summary: v.nullable(v.string()),
  outcome: v.nullable(v.picklist(["build", "skip"])),
  brand: v.nullable(FrozenBriefBrandSchema),
  plannerError: v.nullable(v.string()),
  plannerFailure: v.optional(v.nullable(v.picklist(["no_credit", "provider_error", "unusable_reply"])), null),
  buildMessageId: v.nullable(v.string()),
  planner: v.optional(v.nullable(FrozenPlannerDecisionSchema), null),
  maxRounds: v.pipe(v.number(), v.integer(), v.minValue(1)),
  rounds: v.array(
    v.strictObject({
      questions: v.array(FrozenBriefQuestionSchema),
      answers: v.array(FrozenBriefAnswerSchema),
      askedAt: v.string(),
      answeredAt: v.nullable(v.string()),
    }),
  ),
  createdAt: v.string(),
  updatedAt: v.string(),
});
const FrozenBriefMessagePayloadSchema = v.strictObject({
  deliverable: v.nullable(v.string()),
  summary: v.nullable(v.string()),
  outcome: v.picklist(["build", "skip"]),
  rounds: v.array(
    v.strictObject({ questions: v.array(FrozenBriefQuestionSchema), answers: v.array(FrozenBriefAnswerSchema) }),
  ),
});

/** A plan with the client basics (name with "No name yet", website, open-text about) and a choice. */
const PLAN: WorkerBriefPlan = {
  taskId: "task-1",
  userId: "user-1",
  teamId: null,
  prompt: "I need a landing page for an egg delivery company",
  modelId: null,
  deliverable: "landing_page",
  status: "ready",
  summary: "A landing page for a family egg farm.",
  brand: {
    status: "found",
    facts: { name: "Sunny Side Farm", logoUrl: null, colors: ["#f5c542"], tagline: "Free-range eggs." },
    reason: null,
    sites: [
      {
        url: "https://sunnysidefarm.com",
        intent: "own",
        chosen: true,
        source: { kind: "answer", round: 1, questionId: "q2", topic: "website" },
      },
    ],
    lookupUrl: "https://sunnysidefarm.com",
  },
  submissionContext: null,
  outcome: null,
  buildMessageId: null,
  plannerError: null,
  rounds: [
    {
      questions: [
        {
          id: "q1",
          topic: "name",
          header: "Name",
          text: "What's your company, business or idea called?",
          kind: "text",
          options: [{ ...NO_NAME_OPTION }],
          allowOther: true,
          layer: "base",
        },
        {
          id: "q2",
          topic: "website",
          header: "Website",
          text: "Do you have a website?",
          kind: "url",
          options: [],
          allowOther: true,
          layer: "base",
        },
        {
          id: "q3",
          topic: "about_business",
          header: "About",
          text: "Tell us a bit more about it.",
          kind: "open_text",
          options: [],
          allowOther: true,
          hints: ["How it started", "Where you're based"],
          layer: "base",
        },
        {
          id: "q4",
          topic: "goal",
          header: "Goal",
          text: "What should a visitor do?",
          kind: "choice",
          options: [
            { id: "a", label: "Subscribe weekly" },
            { id: "b", label: "Order once" },
          ],
          allowOther: true,
          layer: "base",
        },
      ],
      answers: {
        q1: { optionIds: [NO_NAME_OPTION.id] },
        q2: { text: "sunnysidefarm.com" },
        q3: { text: "A family farm in Campinas." },
        q4: { optionIds: ["a"] },
      },
      askedAt: "2026-11-13T00:00:00.000Z",
      answeredAt: "2026-11-13T00:01:00.000Z",
    },
  ],
  createdAt: "2026-11-13T00:00:00.000Z",
  updatedAt: "2026-11-13T00:01:00.000Z",
};

const DECISION: PlannerDecisionView = {
  outcome: "questions",
  reason: null,
  taskType: "landing_page",
  latencyMs: 1200,
  intent: "A landing page.",
  planSteps: ["Hero", "Order section"],
  questionsAsked: 4,
};

/** What the client's `request` does to a JSON body before its schema reads it. */
const overTheWire = (body: unknown) => snakeToCamel<unknown>(JSON.parse(JSON.stringify(body)));

describe("previous client, new worker (#4876)", () => {
  test("the frozen Production plan schema parses the legacy plan, every field of it", () => {
    const parsed = v.safeParse(FrozenBriefPlanSchema, overTheWire(serializeBriefPlan(PLAN, DECISION, "legacy")));
    expect(parsed.issues ?? []).toEqual([]);
    const questions = parsed.success ? parsed.output.rounds[0]?.questions : [];
    expect(questions?.map((question) => [question.topic, question.kind])).toEqual([
      ["name", "text"],
      ["website", "url"],
      ["about_business", "text"],
      ["goal", "choice"],
    ]);
  });

  test("the frozen Production schema refuses the current shape: the legacy one is what keeps it working", () => {
    const parsed = v.safeParse(FrozenBriefPlanSchema, overTheWire(serializeBriefPlan(PLAN, DECISION, "current")));
    expect(parsed.success).toBe(false);
  });

  test("the built brief on the first message parses with the frozen schema, stored and live", () => {
    const { wire } = composeBrief({
      prompt: PLAN.prompt,
      deliverable: PLAN.deliverable,
      summary: PLAN.summary,
      rounds: PLAN.rounds,
      brand: PLAN.brand,
      outcome: "build",
    });
    // Live: the envelope the chat stream sends as written; the client converts its case like any response.
    const live = v.safeParse(FrozenBriefMessagePayloadSchema, overTheWire(wire));
    expect(live.issues ?? []).toEqual([]);
    // After a reload: the conversation route reads it back from the stored message.
    const stored = userMessagePresentation({ type: "message", text: "x", brief: JSON.parse(JSON.stringify(wire)) });
    const reloaded = v.safeParse(FrozenBriefMessagePayloadSchema, overTheWire(stored.brief));
    expect(reloaded.issues ?? []).toEqual([]);
    // The current UI reads the same envelope.
    expect(v.safeParse(BriefMessagePayloadSchema, overTheWire(stored.brief)).success).toBe(true);
  });
});

describe("current client, new worker (#4876)", () => {
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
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

  test("the UI sends the same version literals the worker reads", () => {
    expect(BRIEF_PLAN_VERSION_HEADER).toBe(WORKER_BRIEF_PLAN_VERSION_HEADER);
    expect(BRIEF_PLAN_VERSION).toBe(WORKER_BRIEF_PLAN_VERSION);
  });

  test("the UI declares the version and parses the declared plan, open text and hints included", async () => {
    const sent: Headers[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(new Headers(init?.headers));
      return new Response(JSON.stringify(serializeBriefPlan(PLAN, DECISION, "current")), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;
    const plan = await fetchBriefPlan("task-1");
    expect(sent[0]?.get(BRIEF_PLAN_VERSION_HEADER)).toBe(BRIEF_PLAN_VERSION);
    const about = plan.rounds[0]?.questions.find((question) => question.topic === "about_business");
    expect(about?.kind).toBe("open_text");
    expect(about?.hints).toEqual(["How it started", "Where you're based"]);
  });
  test("the watched planning requests (start, answer, retry) declare the version too", async () => {
    const sent: Array<{ url: string; headers: Headers }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ url: String(input), headers: new Headers(init?.headers) });
      const result = { status: 200, body: serializeBriefPlan(PLAN, DECISION, "current") };
      return new Response(`event: result\ndata: ${JSON.stringify(result)}\n\n`, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    }) as typeof fetch;
    await startBrief("task-1", { prompt: "A landing page", modelId: null, submission: {} as never });
    await answerBrief("task-1", { round: 1, answers: [] });
    await retryBrief("task-1");
    expect(sent.map((call) => new URL(call.url, "http://x").pathname.split("/").pop())).toEqual([
      "start",
      "answer",
      "retry",
    ]);
    for (const call of sent) {
      expect(call.headers.get(BRIEF_PLAN_VERSION_HEADER)).toBe(BRIEF_PLAN_VERSION);
      expect(call.headers.get("Accept")).toBe("text/event-stream");
    }
  });
});
