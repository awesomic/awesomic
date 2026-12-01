import * as v from "valibot";
import type { SendMessageInput } from "./agent-session";
import { type PlannerProgressListener, streamPlannerRequest } from "./brief-planner-stream";
import { ApiError, request } from "./client";

export type { PlannerProgress, PlannerProgressListener } from "./brief-planner-stream";

/**
 * The brief planner's client (AWE-243). The server (AWE-242) owns the plan.
 *
 * A plan is nested and a consumer dereferences it at once, so every response
 * is validated here. The answers travel as a list carrying `questionId` as a
 * value: the planner's ids are opaque (`mainGoal`, `landing_page`), and as
 * dictionary keys the snake/camel conversion would rename them.
 */

/**
 * The header this client sends on every brief planner request to say it reads
 * the current question shape (`open_text` cards and their `hints`, #4876). The
 * worker serves a request without it the shape from before, so a session still
 * running older code keeps working after a deploy. Mirrors
 * `BRIEF_PLAN_VERSION_HEADER` / `BRIEF_PLAN_VERSION` in
 * `worker-engine/src/shared/types/brief-plan.ts` (pinned by a parity test).
 */
export const BRIEF_PLAN_VERSION_HEADER = "X-Brief-Plan-Version";
export const BRIEF_PLAN_VERSION = "2";
const PLAN_HEADERS: Record<string, string> = { [BRIEF_PLAN_VERSION_HEADER]: BRIEF_PLAN_VERSION };

/**
 * How the planner's own palette option starts on a colours card (#4879):
 * "Pick for me: sage #9CAF88, …". Mirrors `PICK_FOR_ME_LABEL` in
 * `worker-engine/src/shared/types/brief-plan.ts` (pinned by a parity test).
 */
export const PICK_FOR_ME_LABEL = "Pick for me";
/** A palette's grammar and bounds; mirrors `PALETTE_ENTRY_PATTERN` and its bounds in the worker (parity test). */
export const MAX_PALETTE_COLORS = 5;
export const MAX_COLOR_NAME_CHARS = 24;
export const PALETTE_ENTRY_PATTERN = new RegExp(
  `^([A-Za-z][A-Za-z -]{0,${MAX_COLOR_NAME_CHARS - 1}})\\s+(#[0-9A-Fa-f]{6})$`,
);

const BriefQuestionSchema = v.strictObject({
  id: v.string(),
  /** The playbook topic the question covers. */
  topic: v.string(),
  /** The card's short label. */
  header: v.string(),
  text: v.string(),
  /** `text`: a short typed answer (the name); `open_text`: a large text box with hint prompts (#4876). */
  kind: v.picklist(["choice", "text", "url", "open_text"]),
  options: v.array(v.strictObject({ id: v.string(), label: v.string() })),
  /** Whether the card may carry an answer of its own. */
  allowOther: v.boolean(),
  /** An open text's hint prompts, shown under its text box; empty on every other kind. */
  hints: v.optional(v.array(v.string()), []),
  /** Which planner layer asked it (#4710): a base question, or a design task type's playbook hint. */
  layer: v.optional(v.nullable(v.picklist(["base", "task_type"])), null),
});

/** A question nobody answered is absent. */
const BriefAnswerSchema = v.strictObject({
  questionId: v.string(),
  optionIds: v.optional(v.array(v.string())),
  text: v.optional(v.string()),
});

/**
 * The brand a plan carries (AWE-244): the team's saved brand, or the one the
 * lookup is finding on the client's site. The logo is a Studio URL, never the
 * client's own site.
 */
const BriefBrandFactsSchema = v.strictObject({
  name: v.string(),
  logoUrl: v.nullable(v.string()),
  colors: v.array(v.string()),
  tagline: v.nullable(v.string()),
});

/**
 * One website the client named while briefing (#4462), and what it is for:
 * their own brand's site, a site they like, or one whose role nobody said yet.
 */
const BriefSiteSchema = v.strictObject({
  url: v.string(),
  intent: v.picklist(["own", "reference", "unknown"]),
  /** The client settled this site's role: it is never asked again. */
  chosen: v.boolean(),
  source: v.strictObject({
    kind: v.picklist(["prompt", "answer"]),
    round: v.nullable(v.number()),
    questionId: v.nullable(v.string()),
    topic: v.nullable(v.string()),
  }),
});

const BriefBrandSchema = v.strictObject({
  status: v.picklist(["idle", "looking", "found", "not_found", "saved"]),
  /** Why there is no brand, so the card never says "not found" for a site it could not open. */
  reason: v.nullable(v.picklist(["no_brand", "blocked", "timeout", "error"])),
  facts: v.nullable(BriefBrandFactsSchema),
  /** Every site the client named, deduplicated; absent on a plan stored before #4462. */
  sites: v.optional(v.array(BriefSiteSchema), []),
  /** The site the lookup runs for. */
  lookupUrl: v.optional(v.nullable(v.string()), null),
});

/** What "Use this brand" did. A team that already has a brand keeps it (a 409). */
const BriefBrandConfirmSchema = v.strictObject({
  status: v.picklist(["saved", "existing", "no_brand"]),
  saved: v.boolean(),
  existing: v.boolean(),
});

/**
 * How the planner decided (#4710): what the planning line and "The plan" show.
 * Also read for a task the planner sent straight to build, which has no plan.
 */
const PlannerDecisionSchema = v.strictObject({
  outcome: v.picklist(["questions", "complete", "failed"]),
  taskType: v.nullable(v.string()),
  /** The playbook's name for the task type, when it is a design task type. */
  taskTypeLabel: v.nullable(v.string()),
  latencyMs: v.pipe(v.number(), v.minValue(0)),
  questionsAsked: v.pipe(v.number(), v.integer(), v.minValue(0)),
  /** "The plan": the steps the studio will follow. */
  planSteps: v.array(v.string()),
});

const BriefPlanSchema = v.strictObject({
  taskId: v.string(),
  status: v.picklist(["planning", "ready", "building", "built", "skipped_disabled"]),
  prompt: v.string(),
  modelId: v.nullable(v.string()),
  deliverable: v.nullable(v.string()),
  /** The template a remix starts from, read by the server from the plan itself (AWE-245); null otherwise. */
  templateTitle: v.optional(v.nullable(v.string()), null),
  summary: v.nullable(v.string()),
  outcome: v.nullable(v.picklist(["build", "skip"])),
  brand: v.nullable(BriefBrandSchema),
  plannerError: v.nullable(v.string()),
  /**
   * Why planning failed (#4715), when it did: the plan then waits for the person to
   * retry (`POST /brief/retry`) or build from the request as written. Null otherwise.
   */
  plannerFailure: v.optional(v.nullable(v.picklist(["no_credit", "provider_error", "unusable_reply"])), null),
  buildMessageId: v.nullable(v.string()),
  /** How the planner decided; null for a plan whose first message it never read. */
  planner: v.optional(v.nullable(PlannerDecisionSchema), null),
  /** The most rounds the planner asks. */
  maxRounds: v.pipe(v.number(), v.integer(), v.minValue(1)),
  rounds: v.array(
    v.strictObject({
      questions: v.array(BriefQuestionSchema),
      answers: v.array(BriefAnswerSchema),
      askedAt: v.string(),
      answeredAt: v.nullable(v.string()),
    }),
  ),
  createdAt: v.string(),
  updatedAt: v.string(),
  /**
   * The talent brought into this chat (Bring a Talent) reads the client's plan as it stands and
   * never answers or builds it; absent on the creator's own plan.
   */
  readOnly: v.optional(v.boolean(), false),
  /** Whose request it is, on the talent's read-only copy. */
  clientName: v.optional(v.nullable(v.string()), null),
});

const BriefSkippedSchema = v.strictObject({
  status: v.literal("skipped_disabled"),
  reason: v.optional(v.nullable(v.string())),
  /** What the caller's own message must still carry, after its words (the team's saved brand). */
  briefContext: v.optional(v.string()),
  /** Straight to build: how the planner decided, so the chat can show the plan it follows. */
  planner: v.optional(PlannerDecisionSchema),
});

/**
 * The planner was switched off while this plan was open: it plans nothing more
 * and calls no model. Answers sent as the switch went off are kept on the plan
 * (a start still writes nothing), and the plan can still go out: Build sends it
 * as the skip build, the request with what is already known, those answers included.
 */
export interface PlannerSwitchedOff {
  switchedOff: true;
}

const BriefPlanOrOffSchema = v.union([BriefPlanSchema, BriefSkippedSchema]);

function planOrOff(raw: v.InferOutput<typeof BriefPlanOrOffSchema>): BriefPlan | PlannerSwitchedOff {
  return "rounds" in raw ? raw : { switchedOff: true };
}

/** A start that planned nothing: the caller sends its message, with `briefContext` after its words when set. */
export interface BriefStartSkipped {
  skipped: true;
  briefContext: string | null;
  /** Straight to build: how the planner decided; absent when the planner never read the request. */
  planner: PlannerDecision | null;
}

const BriefBuildResultSchema = v.strictObject({
  status: v.literal("built"),
  messageId: v.nullable(v.string()),
  /** Absent on a replay: the chat already has the session. */
  sessionId: v.optional(v.string()),
  queued: v.optional(v.boolean()),
  held: v.optional(v.literal("billing")),
  outcome: v.picklist(["build", "skip"]),
  replay: v.boolean(),
  /** The text the agent received, so the chat shows the message that went out. */
  text: v.optional(v.string()),
});

/** The brief on the first agent message of a built plan, so the chat can show "Your brief". */
export const BriefMessagePayloadSchema = v.strictObject({
  deliverable: v.nullable(v.string()),
  summary: v.nullable(v.string()),
  outcome: v.picklist(["build", "skip"]),
  rounds: v.array(v.strictObject({ questions: v.array(BriefQuestionSchema), answers: v.array(BriefAnswerSchema) })),
});

export type BriefPlan = v.InferOutput<typeof BriefPlanSchema>;
export type PlannerDecision = v.InferOutput<typeof PlannerDecisionSchema>;
export type BriefQuestion = v.InferOutput<typeof BriefQuestionSchema>;
export type BriefAnswer = v.InferOutput<typeof BriefAnswerSchema>;
export type BriefOutcome = "build" | "skip";
export type BriefBuildResult = v.InferOutput<typeof BriefBuildResultSchema>;
export type BriefMessagePayload = v.InferOutput<typeof BriefMessagePayloadSchema>;
export type BriefBrandState = v.InferOutput<typeof BriefBrandSchema>;
export type BriefBrandFacts = v.InferOutput<typeof BriefBrandFactsSchema>;
export type BriefSite = v.InferOutput<typeof BriefSiteSchema>;

/** What the planner may add to the brief when the person builds it. */
export interface BriefExtras {
  notes?: string;
}

/**
 * Opens the planning step on a task, keeping the first message's body for the
 * build. Skipped when the planner is off or the request needs no questions:
 * nothing was written and the caller sends its message as today, plus the
 * brief context the server returned, if any.
 */
export async function startBrief(
  taskId: string,
  input: {
    prompt: string;
    modelId: string | null;
    submission: Omit<SendMessageInput, "taskId">;
    /** A task copied from a Trend is a remix of it; the server reads the template from the copy itself. */
    source?: { kind: "remix"; galleryItemId: string };
  },
  onProgress?: PlannerProgressListener,
  signal?: AbortSignal,
): Promise<BriefPlan | BriefStartSkipped> {
  // Watched while it runs: the planner has no deadline (#4710).
  const raw = await streamPlannerRequest(`/tasks/${encodeURIComponent(taskId)}/brief/start`, {
    body: input as unknown as Record<string, unknown>,
    schema: BriefPlanOrOffSchema,
    headers: PLAN_HEADERS,
    ...(onProgress ? { onProgress } : {}),
    ...(signal ? { signal } : {}),
  });
  return "rounds" in raw
    ? raw
    : { skipped: true, briefContext: raw.briefContext ?? null, planner: raw.planner ?? null };
}

/** The plan on a task, so a reload or another device resumes the same round. */
export async function fetchBriefPlan(taskId: string): Promise<BriefPlan> {
  return request<BriefPlan>(`/tasks/${encodeURIComponent(taskId)}/brief`, {
    schema: BriefPlanSchema,
    headers: PLAN_HEADERS,
  });
}

/**
 * Answers the round on screen. The server answers the next round, or Ready;
 * aborting `signal` stops the planner's call for it.
 */
export async function answerBrief(
  taskId: string,
  input: { round: number; answers: BriefAnswer[] },
  onProgress?: PlannerProgressListener,
  signal?: AbortSignal,
): Promise<BriefPlan | PlannerSwitchedOff> {
  // A follow-up round may be planned: watched like the first one.
  const raw = await streamPlannerRequest(`/tasks/${encodeURIComponent(taskId)}/brief/answer`, {
    body: input as unknown as Record<string, unknown>,
    schema: BriefPlanOrOffSchema,
    headers: PLAN_HEADERS,
    ...(onProgress ? { onProgress } : {}),
    ...(signal ? { signal } : {}),
  });
  return planOrOff(raw);
}

/** "Try again" on a plan whose planning failed: the round runs again, watched while it runs. */
export async function retryBrief(
  taskId: string,
  onProgress?: PlannerProgressListener,
  signal?: AbortSignal,
): Promise<BriefPlan | PlannerSwitchedOff> {
  const raw = await streamPlannerRequest(`/tasks/${encodeURIComponent(taskId)}/brief/retry`, {
    schema: BriefPlanOrOffSchema,
    headers: PLAN_HEADERS,
    ...(onProgress ? { onProgress } : {}),
    ...(signal ? { signal } : {}),
  });
  return planOrOff(raw);
}

/** "Adjust answers" on a Ready brief: each round's answers as the person changed them. The brief stays Ready. */
export async function adjustBrief(
  taskId: string,
  input: { rounds: Array<{ round: number; answers: BriefAnswer[] }> },
): Promise<BriefPlan | PlannerSwitchedOff> {
  const raw = await request<v.InferOutput<typeof BriefPlanOrOffSchema>>(
    `/tasks/${encodeURIComponent(taskId)}/brief/adjust`,
    { method: "POST", body: input, schema: BriefPlanOrOffSchema, headers: PLAN_HEADERS },
  );
  return planOrOff(raw);
}

/** How the planner decided on a task, also one it sent straight to build. Null when it never read it. */
export async function fetchPlannerDecision(taskId: string): Promise<PlannerDecision | null> {
  try {
    const raw = await request<{ planner: PlannerDecision }>(`/tasks/${encodeURIComponent(taskId)}/brief/decision`, {
      schema: v.strictObject({ planner: PlannerDecisionSchema }),
      headers: PLAN_HEADERS,
    });
    return raw.planner;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

/**
 * Builds the brief: the server composes the first agent message and sends it
 * through today's path. The server keys the build by task, so a retry replays
 * it instead of sending twice.
 */
export async function buildBrief(
  taskId: string,
  input: { outcome: BriefOutcome; extras?: BriefExtras },
): Promise<BriefBuildResult> {
  return request<BriefBuildResult>(`/tasks/${encodeURIComponent(taskId)}/brief/build`, {
    method: "POST",
    body: { outcome: input.outcome, extras: input.extras ?? {} },
    schema: BriefBuildResultSchema,
    headers: PLAN_HEADERS,
  });
}

/**
 * "Use this brand": the brand the lookup found becomes the team's brand, once.
 * The server answers 409 when the team already has one (kept) or the plan has
 * no brand to confirm.
 */
export async function confirmBriefBrand(taskId: string): Promise<v.InferOutput<typeof BriefBrandConfirmSchema>> {
  return request(`/tasks/${encodeURIComponent(taskId)}/brief/brand/confirm`, {
    method: "POST",
    schema: BriefBrandConfirmSchema,
    headers: PLAN_HEADERS,
  });
}

/**
 * "My brand" or "Reference" for a site the client named (#4462). The server
 * answers the plan, so the card shows the lookup the choice started, or that
 * the planner was switched off and nothing was written.
 */
export async function chooseBriefSiteIntent(
  taskId: string,
  input: { url: string; intent: "own" | "reference" },
): Promise<BriefPlan | PlannerSwitchedOff> {
  const raw = await request<v.InferOutput<typeof BriefPlanOrOffSchema>>(
    `/tasks/${encodeURIComponent(taskId)}/brief/site-intent`,
    { method: "POST", body: input, schema: BriefPlanOrOffSchema, headers: PLAN_HEADERS },
  );
  return planOrOff(raw);
}
