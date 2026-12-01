/**
 * The brief planner's routes (AWE-242).
 *
 *   POST /tasks/:id/brief/start   {prompt, model_id, source?} — open a plan, ask round 1
 *   GET  /tasks/:id/brief          — the plan, so a reload or another device resumes it
 *   POST /tasks/:id/brief/answer   {round, answers}   — the next round, or Ready
 *   POST /tasks/:id/brief/retry                       — run a round whose planning failed again (#4715)
 *   POST /tasks/:id/brief/adjust   {rounds}            — "Adjust answers" on a Ready brief (#4710)
 *   GET  /tasks/:id/brief/decision                    — how the planner decided, also for a task it sent straight to build
 *   POST /tasks/:id/brief/build    {outcome, extras}   — the first agent message
 *   POST /tasks/:id/brief/brand/confirm               — the found brand becomes the team's brand
 *   POST /tasks/:id/brief/site-intent {url, intent}   — "My brand" or "Reference" for a site the client named (#4462)
 *
 * Every plan response is written in the question shape the client declares
 * (`X-Brief-Plan-Version`, #4876): a client that does not declare it is one
 * built before `open_text` and `hints`, still open after a deploy, and gets the
 * shape it was built for.
 *
 * The brand (AWE-244): a website answer starts a lookup in the background, and
 * the plan carries where the brand is — `looking`, `found`, `not_found` or
 * `saved`. A team with a saved brand is never asked for its website.
 *
 * This module is the HTTP edge and nothing else: it validates the body, asks
 * the task's gate and answers. The plan's state machine, its persistence and
 * the turn it starts live in `@/agent/brief-planner/service.ts`, so the
 * concurrency rules have one owner instead of one per route.
 *
 * The task's gate is the task's CURRENT access, not who created it: a
 * collaborator whose project role or team membership was taken away must not
 * read the plan or start a turn on the task.
 *
 * The planner runs on Claude Haiku 5.5 on Awesomic's own account for every
 * customer, never charging them, and has no deadline (#4715). `start`, `answer` and `retry` stream its progress to a
 * client that asks for it (`brief-planner-progress.ts`). A round whose model
 * call failed opens (or keeps) a Ready plan carrying the failure: nothing is
 * built until the person retries or builds from the request as written.
 *
 * The Admin switch is off by default: with it off, `start` answers
 * `skipped_disabled` and writes nothing, and the client sends its message
 * exactly as it does today.
 *
 * The build goes through the SAME `submitAgentTurnCore` the message route uses,
 * so the trial, the quota, the billing hold and the one-running-turn 409 behave
 * exactly as they do today.
 */

import type { lookupBrand } from "@/agent/brief-planner/brand-lookup.ts";
import { legacyQuestionKind, roundAnswersWire } from "@/agent/brief-planner/compose-brief.ts";
import { BRIEF_PLANNER_CATALOG, MAX_BRIEF_ROUNDS, type planRound } from "@/agent/brief-planner/planner.ts";
import { type RemixSource, readPlanContext } from "@/agent/brief-planner/remix.ts";
import {
  type BriefBrandConfirmResult,
  type BriefBuildCommand,
  BriefPlannerDisabledError,
  type BriefPlannerTask,
  type BriefStartCommand,
  type BriefTurnInput,
  briefBuildIdempotencyKey,
  createBriefPlannerService,
  type SubmitBriefTurn,
} from "@/agent/brief-planner/service.ts";
import { parseBriefSubmission } from "@/agent/brief-planner/submission.ts";
import type { SubmitAgentTurnDeps } from "@/api/lib/agent-turn-submit.ts";
import { submitAgentTurnCore } from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskEditor, requireTaskViewer } from "@/api/middleware/require-owner.ts";
import type { storeBrandLogo } from "@/api/routes/brand-logo.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import type { TaskSource } from "@/marketplace/source-guard.ts";
import {
  isPlannerFailureReason,
  PLANNER_FAILURE_MESSAGES,
  type PlannerDecisionView,
  readPlannerDecision,
  taskTypeLabel,
  toStoredBrand,
} from "@/modules/planner/index.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import {
  BRIEF_PLAN_VERSION,
  BRIEF_PLAN_VERSION_HEADER,
  type BriefAnswer,
  type BriefExtras,
  type BriefOutcome,
  type BriefPlan,
  type BriefPlanWireShape,
  type BriefQuestion,
  type BriefRound,
} from "@/shared/types/brief-plan.ts";
import { authorFromContext } from "./agent-message.ts";
import { plannerResponse } from "./brief-planner-progress.ts";

const MAX_PROMPT_CHARS = 8_000;
const MAX_ANSWER_CHARS = 2_000;
const MAX_EXTRAS_NOTES_CHARS = 2_000;
/**
 * How many options one answer may pick.
 *
 * A card carries at most five options, so more than five is never a real
 * answer: it is a client that repeated itself. The bound also keeps the
 * composed message inside the cap the ordinary message route enforces, because
 * the brief repeats every chosen option's label.
 */
const MAX_ANSWER_OPTION_IDS = 5;

export type { BriefTurnInput, SubmitBriefTurn };
export { briefBuildIdempotencyKey };

export interface BriefPlannerDeps {
  /** The turn submitter. Injected in tests; the default is today's path. */
  submitTurn?: SubmitBriefTurn;
  /** The planner. Injected in tests. */
  plan?: typeof planRound;
  billingService?: BillingService;
  /** The deps the real submitter needs; they come from the server. */
  turnDeps?: Omit<SubmitAgentTurnDeps, "allowBillingHold" | "startsTrial" | "requireFirstTurn">;
  /** The brand lookup (AWE-244). Injected in tests; the default crawls. */
  lookupBrand?: typeof lookupBrand;
  /** Stores the logo the lookup found as a team asset. Injected in tests. */
  storeBrandLogo?: typeof storeBrandLogo;
  /** How often a start waiting on another worker's claim looks again. Injected in tests. */
  startWaitMs?: number;
}

/**
 * The build's turn deps: the same two flags the message route sets, so the
 * build may start the free trial and may be held for billing exactly like a
 * first message is.
 */
export function briefTurnDeps(
  base: Omit<SubmitAgentTurnDeps, "allowBillingHold" | "startsTrial" | "requireFirstTurn">,
): SubmitAgentTurnDeps {
  // The build is the task's first turn: the admission refuses it when another
  // device already sent the task's message, under the lock that claim takes.
  return { ...base, allowBillingHold: true, startsTrial: true, requireFirstTurn: true };
}

/** The default submitter: today's message path, unchanged. */
export function createBriefTurnSubmitter(
  base: Omit<SubmitAgentTurnDeps, "allowBillingHold" | "startsTrial" | "requireFirstTurn">,
): SubmitBriefTurn {
  const deps = briefTurnDeps(base);
  return async (input) => {
    const submission = input.submission ?? null;
    return submitAgentTurnCore(deps, {
      ctx: input.ctx,
      idempotencyKey: input.idempotencyKey,
      taskId: input.taskId,
      content: input.content,
      brief: input.brief,
      ...(submission?.provider ? { provider: submission.provider } : {}),
      ...(submission?.model ? { model: submission.model } : input.model ? { model: input.model } : {}),
      ...(submission?.imageModel ? { imageModel: submission.imageModel } : {}),
      ...(submission?.videoModel ? { videoModel: submission.videoModel } : {}),
      ...(submission?.reasoningEffort ? { reasoningEffort: submission.reasoningEffort } : {}),
      skillIds: submission?.skillIds ?? [],
      skillPlacements: submission?.skillPlacements ?? [],
      ...(submission?.appIds ? { appIds: submission.appIds } : {}),
      attachments: submission?.attachments ?? [],
      author: authorFromContext(input.ctx),
    });
  };
}

interface TaskRow {
  id: string;
  created_by: string | null;
  team_id: string | null;
  /** Whether the task is an agent task or a Talent brief (a `human` source). */
  source: TaskSource;
}

/** The task as the service needs it. */
function toPlannerTask(task: TaskRow): BriefPlannerTask {
  return {
    id: task.id,
    teamId: task.team_id,
    source: task.source,
  };
}

async function loadOwnedTask(
  pool: PgPool,
  taskId: string,
  ctx: AuthContext,
  capability: "view" | "edit",
): Promise<TaskRow> {
  // The CURRENT access to the task decides first. A creator keeps
  // `created_by` on the row forever, and that is not access: a collaborator
  // whose project role or team membership was taken away must not read the
  // plan, the brand or the answers, and must not start a turn on the
  // task. The task routes' own gate is the rule — the same one the other
  // task-scoped read and write surfaces use.
  if (capability === "view") {
    await requireTaskViewer(pool, taskId, ctx);
  } else {
    await requireTaskEditor(pool, taskId, ctx);
  }
  const { rows } = await pool.query<TaskRow>(
    "SELECT t.id, t.created_by, t.team_id, t.source FROM tasks t WHERE t.id = $1",
    [taskId],
  );
  const task = rows[0];
  if (!task) throw new NotFoundError("Task", taskId);
  // The plan is the creator's own planning: nobody else may read it or answer it.
  if (task.created_by !== ctx.userId) throw new ForbiddenError("You do not have access to this brief");
  return task;
}

/**
 * Who may read a plan: its creator, and the talent brought into this chat (Bring a Talent, #4914)
 * — the primary talent of the Marketplace task the chat is tied to (`tasks.marketplace_task_id`),
 * the same rule that admits them to the chat. The talent reads it as it stands and never answers,
 * builds or adjusts it: every write keeps `loadOwnedTask`'s creator-only rule.
 */
async function loadPlanReader(
  pool: PgPool,
  taskId: string,
  ctx: AuthContext,
): Promise<{ readOnly: false } | { readOnly: true; clientName: string | null }> {
  await requireTaskViewer(pool, taskId, ctx);
  const { rows } = await pool.query<{
    created_by: string | null;
    client_name: string | null;
    assigned_talent: boolean;
  }>(
    `SELECT t.created_by, creator.name AS client_name,
            EXISTS (SELECT 1 FROM marketplace_tasks talent_task
                     WHERE talent_task.marketplace_task_id = t.marketplace_task_id
                       AND talent_task.primary_talent_user_id = $2) AS assigned_talent
       FROM tasks t LEFT JOIN users creator ON creator.id = t.created_by
      WHERE t.id = $1`,
    [taskId, ctx.userId],
  );
  const task = rows[0];
  if (!task) throw new NotFoundError("Task", taskId);
  if (task.created_by === ctx.userId) return { readOnly: false };
  if (task.assigned_talent) return { readOnly: true, clientName: task.client_name };
  throw new ForbiddenError("You do not have access to this brief");
}

function parseStartBody(body: Record<string, unknown>): {
  prompt: string;
  modelId: string | null;
  submission: unknown;
  source: RemixSource | null;
} {
  const prompt = body.prompt;
  if (typeof prompt !== "string" || prompt.trim().length === 0) {
    throw new ValidationError("prompt must be a non-empty string", { prompt: "must be a non-empty string" });
  }
  if (prompt.length > MAX_PROMPT_CHARS) {
    throw new ValidationError(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
  }
  const rawModel = body.model_id ?? body.modelId;
  if (rawModel !== undefined && rawModel !== null && typeof rawModel !== "string") {
    throw new ValidationError("model_id must be a string");
  }
  const modelId = typeof rawModel === "string" && rawModel.trim().length > 0 ? rawModel.trim() : null;
  return { prompt: prompt.trim(), modelId, submission: body.submission, source: parseStartSource(body.source) };
}

/**
 * The optional `source` of `brief/start` (AWE-245): only a remix names one,
 * by its Trend id. Anything else it carries — a title — is never read: the
 * server reads the template from the clone's receipt.
 */
function parseStartSource(raw: unknown): RemixSource | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("source must be an object");
  const record = raw as Record<string, unknown>;
  if (record.kind !== "remix") throw new ValidationError("source.kind must be 'remix'");
  const galleryItemId = record.gallery_item_id ?? record.galleryItemId;
  if (typeof galleryItemId !== "string" || galleryItemId.trim().length === 0) {
    throw new ValidationError("source.gallery_item_id must be a non-empty string");
  }
  return { kind: "remix", galleryItemId: galleryItemId.trim() };
}

function parseAnswerBody(body: Record<string, unknown>): {
  round: number;
  answers: Record<string, BriefAnswer | null>;
} {
  const round = body.round;
  if (typeof round !== "number" || !Number.isInteger(round) || round < 1) {
    throw new ValidationError("round must be a positive integer", { round: "must be a positive integer" });
  }
  // A list, never a dictionary: see `roundAnswersWire`.
  const rawAnswers = body.answers;
  if (!Array.isArray(rawAnswers)) {
    throw new ValidationError("answers must be an array", { answers: "must be an array" });
  }
  const answers: Record<string, BriefAnswer | null> = {};
  for (const raw of rawAnswers) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ValidationError("answers must contain objects");
    }
    const record = raw as Record<string, unknown>;
    const questionId = record.question_id ?? record.questionId;
    if (typeof questionId !== "string" || questionId.length === 0) {
      throw new ValidationError("answers must carry a question_id");
    }
    if (Object.hasOwn(answers, questionId)) {
      throw new ValidationError(`answers.${questionId} is answered twice`);
    }
    const answer: BriefAnswer = {};
    const optionIds = record.option_ids ?? record.optionIds;
    if (optionIds !== undefined && optionIds !== null) {
      if (!Array.isArray(optionIds) || optionIds.some((id) => typeof id !== "string")) {
        throw new ValidationError(`answers.${questionId}.option_ids must be an array of strings`);
      }
      if (optionIds.length > MAX_ANSWER_OPTION_IDS) {
        throw new ValidationError(
          `answers.${questionId}.option_ids must carry at most ${MAX_ANSWER_OPTION_IDS} entries`,
        );
      }
      answer.optionIds = optionIds as string[];
    }
    const text = record.text;
    if (text !== undefined && text !== null) {
      if (typeof text !== "string") throw new ValidationError(`answers.${questionId}.text must be a string`);
      if (text.length > MAX_ANSWER_CHARS) {
        throw new ValidationError(`answers.${questionId}.text must be at most ${MAX_ANSWER_CHARS} characters`);
      }
      answer.text = text;
    }
    answers[questionId] = answer;
  }
  return { round, answers };
}

/** The adjusted answers: `{rounds: [{round, answers: [...]}]}`, each round read like an answer. */
function parseAdjustBody(body: Record<string, unknown>): Array<{
  round: number;
  answers: Record<string, BriefAnswer | null>;
}> {
  const rounds = body.rounds;
  if (!Array.isArray(rounds) || rounds.length === 0) {
    throw new ValidationError("rounds must be a non-empty array", { rounds: "must be a non-empty array" });
  }
  const seen = new Set<number>();
  return rounds.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new ValidationError("rounds must contain objects");
    const parsed = parseAnswerBody(raw as Record<string, unknown>);
    if (seen.has(parsed.round)) throw new ValidationError(`rounds.${parsed.round} is adjusted twice`);
    seen.add(parsed.round);
    return parsed;
  });
}

/** The longest site URL the choice accepts: the plan's own bound on what a client types. */
const MAX_SITE_URL_CHARS = 2_000;

function parseSiteIntentBody(body: Record<string, unknown>): { url: string; intent: "own" | "reference" } {
  const url = body.url;
  if (typeof url !== "string" || url.trim().length === 0) {
    throw new ValidationError("url must be a non-empty string", { url: "must be a non-empty string" });
  }
  if (url.length > MAX_SITE_URL_CHARS) {
    throw new ValidationError(`url must be at most ${MAX_SITE_URL_CHARS} characters`);
  }
  const intent = body.intent;
  if (intent !== "own" && intent !== "reference") {
    throw new ValidationError("intent must be 'own' or 'reference'", { intent: "must be 'own' or 'reference'" });
  }
  return { url, intent };
}

function parseBuildBody(body: Record<string, unknown>): { outcome: BriefOutcome; extras: BriefExtras } {
  const outcome = body.outcome;
  if (outcome !== "build" && outcome !== "skip") {
    throw new ValidationError("outcome must be 'build' or 'skip'", { outcome: "must be 'build' or 'skip'" });
  }
  const extras: BriefExtras = {};
  const rawExtras = body.extras;
  if (rawExtras !== undefined && rawExtras !== null) {
    if (typeof rawExtras !== "object" || Array.isArray(rawExtras)) {
      throw new ValidationError("extras must be an object");
    }
    const record = rawExtras as Record<string, unknown>;
    const notes = record.notes;
    if (notes !== undefined && notes !== null) {
      if (typeof notes !== "string") throw new ValidationError("extras.notes must be a string");
      if (notes.length > MAX_EXTRAS_NOTES_CHARS) {
        throw new ValidationError(`extras.notes must be at most ${MAX_EXTRAS_NOTES_CHARS} characters`);
      }
      extras.notes = notes;
    }
  }
  return { outcome, extras };
}

/**
 * How the planner decided, on the wire: what the planning line and "The plan"
 * show. Null when the planner never read the task's first message.
 */
export function serializePlannerDecision(decision: PlannerDecisionView | null): Record<string, unknown> | null {
  if (!decision) return null;
  return {
    outcome: decision.outcome,
    task_type: decision.taskType,
    // The planner catalog's person-facing name: the one owner of task type names.
    task_type_label: taskTypeLabel(BRIEF_PLANNER_CATALOG, decision.taskType),
    latency_ms: decision.latencyMs,
    questions_asked: decision.questionsAsked,
    plan_steps: decision.planSteps,
  };
}

/**
 * Which question shape the client reads, from its declaration on the request
 * (#4876). Only the exact current version gets `open_text` and `hints`; a
 * client that sends nothing, or anything else, is one built before them.
 */
export function briefPlanWireShape(req: Request): BriefPlanWireShape {
  return req.headers.get(BRIEF_PLAN_VERSION_HEADER)?.trim() === BRIEF_PLAN_VERSION ? "current" : "legacy";
}

/**
 * One question on the wire. The legacy shape is exactly the one before #4876:
 * no `hints` key, and an open text as a `text` card, because that client's
 * strict schema refuses both and would refuse the whole plan.
 */
function serializeBriefQuestion(question: BriefQuestion, shape: BriefPlanWireShape): Record<string, unknown> {
  const options = question.options.map((option) => ({ id: option.id, label: option.label }));
  if (shape === "legacy") {
    return {
      id: question.id,
      topic: question.topic,
      header: question.header,
      text: question.text,
      kind: legacyQuestionKind(question.kind),
      options,
      allow_other: question.allowOther,
      layer: question.layer ?? null,
    };
  }
  return {
    id: question.id,
    topic: question.topic,
    header: question.header,
    text: question.text,
    kind: question.kind,
    options,
    allow_other: question.allowOther,
    hints: question.hints ?? [],
    layer: question.layer ?? null,
  };
}

/** The plan on the wire: snake_case, like every other Studio response, in the question shape the client reads. */
export function serializeBriefPlan(
  plan: BriefPlan,
  decision: PlannerDecisionView | null,
  shape: BriefPlanWireShape,
): Record<string, unknown> {
  return {
    task_id: plan.taskId,
    status: plan.status,
    prompt: plan.prompt,
    model_id: plan.modelId,
    deliverable: plan.deliverable,
    /** The template a remix starts from, read from the plan's own stored context; null for any other plan. */
    template_title: readPlanContext(plan.submissionContext).remix?.templateTitle ?? null,
    summary: plan.summary,
    outcome: plan.outcome,
    brand: toStoredBrand(plan.brand),
    // The plan stores a failed round's reason; the person reads its sentence.
    // A failure means the plan waits: retry (`brief/retry`) or build from the
    // request as written (`brief/build` with `skip`).
    planner_error: isPlannerFailureReason(plan.plannerError)
      ? PLANNER_FAILURE_MESSAGES[plan.plannerError]
      : plan.plannerError,
    planner_failure: isPlannerFailureReason(plan.plannerError) ? plan.plannerError : null,
    build_message_id: plan.buildMessageId,
    planner: serializePlannerDecision(decision),
    /** The most rounds the planner asks, so the client's counter never guesses. */
    max_rounds: MAX_BRIEF_ROUNDS,
    rounds: plan.rounds.map((round) => ({
      questions: round.questions.map((question) => serializeBriefQuestion(question, shape)),
      answers: roundAnswersWire(round),
      asked_at: round.askedAt,
      answered_at: round.answeredAt,
    })),
    created_at: plan.createdAt,
    updated_at: plan.updatedAt,
  };
}

/**
 * The answers that belong to the round on screen.
 *
 * A question id that is not in this round, or an option id that is not one of
 * that question's options, is a malformed answer: it is refused instead of
 * stored, so the plan does not advance on a selection nobody could make.
 */
export function validateAnswersForRound(round: BriefRound, answers: Record<string, BriefAnswer | null>): void {
  for (const [questionId, answer] of Object.entries(answers)) {
    const question = round.questions.find((candidate) => candidate.id === questionId);
    if (!question) {
      throw new ValidationError(`answers.${questionId} is not a question of this round`, {
        answers: `answers.${questionId} is not a question of this round`,
      });
    }
    if (!answer) continue;
    for (const optionId of answer.optionIds ?? []) {
      if (!question.options.some((option) => option.id === optionId)) {
        throw new ValidationError(`answers.${questionId}.option_ids does not carry an option of that question`, {
          answers: `answers.${questionId}.option_ids does not carry an option of that question`,
        });
      }
    }
    if (answer.text !== undefined && answer.text.trim().length > 0) {
      // A card is a menu or a free text field: a choice that does not allow an
      // answer of its own takes none, and a card that is not a text field
      // takes no typed answer either. An open text takes one too, whether the
      // client showed it as one or (built before #4876) as a `text` card.
      const takesText =
        question.kind === "text" || question.kind === "url" || question.kind === "open_text" || question.allowOther;
      if (!takesText) {
        throw new ValidationError(`answers.${questionId}.text is not an answer this question takes`, {
          answers: `answers.${questionId}.text is not an answer this question takes`,
        });
      }
    }
  }
}

export function createBriefPlannerHandlers(pool: PgPool, deps: BriefPlannerDeps = {}) {
  const submitTurn: SubmitBriefTurn =
    deps.submitTurn ??
    (deps.turnDeps ? createBriefTurnSubmitter(deps.turnDeps) : undefined) ??
    (() => {
      throw new Error("the brief planner has no turn submitter");
    });
  const service = createBriefPlannerService({
    pool,
    submitTurn,
    ...(deps.plan ? { plan: deps.plan } : {}),
    ...(deps.billingService ? { billingService: deps.billingService } : {}),
    lookupBrand: deps.lookupBrand,
    storeBrandLogo: deps.storeBrandLogo,
    ...(deps.startWaitMs !== undefined ? { startWaitMs: deps.startWaitMs } : {}),
  });

  /** The plan with the planner's decision beside it, as every plan response carries it, in the client's shape. */
  async function planBody(plan: BriefPlan, req: Request): Promise<Record<string, unknown>> {
    return serializeBriefPlan(plan, await readPlannerDecision(pool, plan.taskId), briefPlanWireShape(req));
  }

  async function handleStart(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const { prompt, modelId, submission: rawSubmission, source } = parseStartBody(body);
    const taskId = taskIdFromPath(req);
    // Parsed before anything is written: a malformed context is refused here.
    const submission = parseBriefSubmission(taskId, rawSubmission);
    const task = await loadOwnedTask(pool, taskId, ctx, "edit");
    return plannerResponse(req, async ({ onProgress, signal }) => {
      const command: BriefStartCommand = {
        task: toPlannerTask(task),
        ctx,
        prompt,
        modelId,
        submission,
        source,
        signal,
        ...(onProgress ? { onProgress } : {}),
      };
      const started = await service.start(command);
      if (started.kind === "skipped") {
        // The client appends `brief_context` to its own message before sending it.
        const context = started.briefContext ? { brief_context: started.briefContext } : {};
        // Straight to build: the planner's decision travels with the skip, so the
        // chat can show the plan it is following.
        const planner =
          started.reason === "complete" ? serializePlannerDecision(await readPlannerDecision(pool, taskId)) : null;
        return jsonResponse({
          status: "skipped_disabled",
          reason: started.reason,
          ...context,
          ...(planner ? { planner } : {}),
        });
      }
      return jsonResponse(await planBody(started.plan, req), started.created ? 201 : 200);
    });
  }

  async function handleGet(req: Request, ctx: AuthContext): Promise<Response> {
    const taskId = taskIdFromPath(req);
    const reader = await loadPlanReader(pool, taskId, ctx);
    const plan = await service.get(taskId);
    const body = await planBody(plan, req);
    // The talent's copy says it is read-only and whose request it is; the creator's is unchanged.
    return jsonResponse(
      reader.readOnly && "rounds" in body ? { ...body, read_only: true, client_name: reader.clientName } : body,
    );
  }

  async function handleAnswer(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const { round, answers } = parseAnswerBody(body);
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "edit");
    const current = await service.get(taskId);
    const currentRound = current.rounds[current.rounds.length - 1];
    if (!currentRound) throw new ValidationError("This brief has no round to answer");
    // The answers must belong to that round: an unknown question or an option
    // nobody could pick is refused, not stored.
    validateAnswersForRound(currentRound, answers);
    return plannerResponse(req, ({ onProgress, signal }) =>
      orDisabled(async () => {
        const answered = await service.answer({
          taskId,
          round,
          answers,
          signal,
          ...(onProgress ? { onProgress } : {}),
        });
        return jsonResponse(await planBody(answered, req));
      }),
    );
  }

  /** "Try again" on a plan whose planning failed: the round runs again, and the plan says what came of it. */
  async function handleRetry(req: Request, ctx: AuthContext): Promise<Response> {
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "edit");
    return plannerResponse(req, ({ onProgress, signal }) =>
      orDisabled(async () => {
        const retried = await service.retry({ taskId, signal, ...(onProgress ? { onProgress } : {}) });
        return jsonResponse(await planBody(retried, req));
      }),
    );
  }

  /** "Adjust answers": each round's answers as the person changed them; the brief stays Ready. */
  async function handleAdjust(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "edit");
    const current = await service.get(taskId);
    const rounds = parseAdjustBody(body).map((entry) => {
      const round = current.rounds[entry.round - 1];
      if (!round) throw new ValidationError(`rounds.${entry.round} is not a round of this brief`);
      validateAnswersForRound(round, entry.answers);
      return entry;
    });
    return orDisabled(async () => jsonResponse(await planBody(await service.adjust({ taskId, rounds }), req)));
  }

  /** How the planner decided on a task: also for a task it sent straight to build, which has no plan. */
  async function handleDecision(req: Request, ctx: AuthContext): Promise<Response> {
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "view");
    const planner = serializePlannerDecision(await readPlannerDecision(pool, taskId));
    if (!planner) throw new NotFoundError("Planner decision", taskId);
    return jsonResponse({ planner });
  }

  /** With the planner switched off, a planning request answers `skipped_disabled`, as `start` does. */
  async function orDisabled(work: () => Promise<Response>): Promise<Response> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof BriefPlannerDisabledError) {
        return jsonResponse({ status: "skipped_disabled", reason: "disabled" });
      }
      throw error;
    }
  }

  async function handleBuild(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const { outcome, extras } = parseBuildBody(body);
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "edit");
    const command: BriefBuildCommand = { taskId, ctx, outcome, extras };
    // With the planner switched off the build still goes out, as the skip build (no model call).
    const built = await service.build(command);
    if (built.kind === "replay") {
      return jsonResponse({
        status: "built",
        message_id: built.messageId,
        outcome: built.outcome,
        replay: true,
      });
    }
    return jsonResponse(
      {
        status: "built",
        message_id: built.messageId,
        session_id: built.sessionId,
        queued: built.queued,
        held: built.held,
        outcome: built.outcome,
        replay: false,
        // The text the agent received, so the chat shows the message that went out.
        text: built.text,
      },
      202,
    );
  }

  /**
   * "Use this brand". A team that already has a brand keeps it and the route
   * answers 409, so the card can ask instead of overwriting; a plan with no
   * brand to confirm answers 409 too, so the card never claims the team has one.
   */
  async function handleConfirmBrand(req: Request, ctx: AuthContext): Promise<Response> {
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "edit");
    let result: BriefBrandConfirmResult;
    try {
      result = await service.confirmBrand(taskId, ctx);
    } catch (error) {
      // The planner was turned off: nothing was written, and the card reloads
      // the plan like any other refused confirmation.
      if (error instanceof BriefPlannerDisabledError) {
        return jsonResponse({ status: "disabled", saved: false, existing: false }, 409);
      }
      throw error;
    }
    if (result === "saved") return jsonResponse({ status: "saved", saved: true, existing: false });
    return jsonResponse({ status: result, saved: false, existing: result === "existing" }, 409);
  }

  /**
   * "My brand" / "Reference" for one site of the plan. The answer is the plan,
   * so the client sees the brand state the choice produced.
   */
  async function handleSiteIntent(req: Request, ctx: AuthContext): Promise<Response> {
    const body = await readJsonBody<Record<string, unknown>>(req);
    const { url, intent } = parseSiteIntentBody(body);
    const taskId = taskIdFromPath(req);
    await loadOwnedTask(pool, taskId, ctx, "edit");
    try {
      return jsonResponse(await planBody(await service.selectSiteIntent({ taskId, url, intent }), req));
    } catch (error) {
      if (error instanceof BriefPlannerDisabledError) {
        return jsonResponse({ status: "skipped_disabled", reason: "disabled" });
      }
      throw error;
    }
  }

  return {
    handleStart,
    handleGet,
    handleDecision,
    handleAnswer,
    handleRetry,
    handleAdjust,
    handleBuild,
    handleConfirmBrand,
    handleSiteIntent,
  };
}

/** The task id in `/tasks/:id/brief/...`. */
function taskIdFromPath(req: Request): string {
  const parts = new URL(req.url).pathname.split("/").filter((part) => part.length > 0);
  const taskId = parts[1];
  if (!taskId) throw new NotFoundError("Task", "unknown");
  return taskId;
}
