/**
 * The brief planner's service (AWE-242).
 *
 * The plan's state machine, its persistence and the turn it starts live here,
 * out of the route: the route validates the body, asks the task's gate and
 * answers, and everything between — the switch, the rounds, the optimistic
 * write, the build's retry — is this module's.
 *
 * The concurrency rules are the reason it is its own module. A plan is one row
 * that several requests may touch at once: a double-click on "Build my
 * version", a reload that starts the build again, an answer that lands while
 * the build is already out. The rules that keep those apart — the write that
 * only lands while the row still has the status and the version the caller
 * read, the build that does not touch a row it does not own — have one owner
 * here, not one per route.
 */

import type { lookupBrand } from "@/agent/brief-planner/brand-lookup.ts";
import { createBrandService } from "@/agent/brief-planner/brand-service.ts";
import { savedBrandBrief } from "@/agent/brief-planner/compose-brief.ts";
import {
  type BriefBuildCommand,
  type BriefBuildResult,
  BriefPlannerDisabledError,
  createBriefBuild,
  type SubmitBriefTurn,
  writePlan,
} from "@/agent/brief-planner/plan-build.ts";
import {
  answeredTopics,
  askedTopics,
  flattenAnswers,
  namesOwnSite,
  roundQuestions,
  websiteAnswers,
} from "@/agent/brief-planner/plan-inputs.ts";
import {
  MAX_BRIEF_ROUNDS,
  type PlanRoundInput,
  type PlanRoundResult,
  planRound,
} from "@/agent/brief-planner/planner.ts";
import {
  planContext,
  REMIX_DELIVERABLE,
  type RemixSource,
  readPlanContext,
  readRemixTemplateTitle,
} from "@/agent/brief-planner/remix.ts";
import { readBriefPlannerSettings } from "@/agent/brief-planner/settings.ts";
import {
  collectSites,
  emptyBrandState,
  normalizeSiteUrl,
  planSites,
  resyncAnswerSites,
  selectSiteIntent,
} from "@/agent/brief-planner/site-intent.ts";
import type { BriefSubmission } from "@/agent/brief-planner/submission.ts";
import { canWriteTeamBrand } from "@/agent/brief-planner/team-brand.ts";
import { isTaskFirstTurn } from "@/agent/task-billing-hold.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { storeBrandLogo } from "@/api/routes/brand-logo.ts";
import { agentTrialEligibility } from "@/billing/agent-trial.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import type { PgPool } from "@/db/pool.ts";
import type { TaskSource } from "@/marketplace/source-guard.ts";
import {
  changeBriefBrand,
  claimPlannerCall,
  countPlanAdjustment,
  countPlanDecisionCalls,
  insertBriefPlan,
  isPlannerFailureReason,
  PLANNER_CALL_CANCELLED,
  PLANNER_CLAIM_LEASE_MS,
  type PlannerProgressListener,
  plannerCallClaimed,
  readBriefPlan,
  readPlannerDecision,
  recordPlanDecision,
  releasePlannerCall,
  saveBriefPlan,
  summaryFromPrompt,
} from "@/modules/planner/index.ts";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";
import { createLogger } from "@/shared/logger.ts";
import type { BriefAnswer, BriefPlan, BriefRound } from "@/shared/types/brief-plan.ts";

const log = createLogger("brief-planner");

export {
  type BriefBuildCommand,
  type BriefBuildResult,
  BriefPlannerDisabledError,
  type BriefTurnInput,
  briefBuildIdempotencyKey,
  type SubmitBriefTurn,
} from "@/agent/brief-planner/plan-build.ts";

/** The task the plan belongs to, as the service needs it. */
export interface BriefPlannerTask {
  id: string;
  teamId: string | null;
  /** Whether the task is an agent task or a Talent brief (a `human` source). */
  source: TaskSource;
}

export interface BriefPlannerServiceDeps {
  pool: PgPool;
  /** The planner. Injected in tests; the default asks the fast model. */
  plan?: typeof planRound;
  billingService?: BillingService | undefined;
  /** The turn submitter the build uses. */
  submitTurn: SubmitBriefTurn;
  /** The brand lookup (AWE-244). Injected in tests; the default crawls. */
  lookupBrand?: typeof lookupBrand;
  /** Stores the logo the lookup found as a team asset. Injected in tests. */
  storeBrandLogo?: typeof storeBrandLogo;
  /** How often a start waiting on another worker's claim looks again. Injected in tests. */
  startWaitMs?: number;
}

/** How often a start waiting on another worker's claim looks again. */
const START_WAIT_MS = 500;

/**
 * The outcome of a start: nothing was planned, or a plan was opened. A skipped
 * start's `briefContext` is what the client's own send must still carry (the
 * team's saved brand, after their words); absent when it carries nothing more.
 */
export type BriefStartResult =
  | { kind: "skipped"; reason: BriefSkipReason; briefContext?: string }
  | { kind: "plan"; plan: BriefPlan; created: boolean };

export interface BriefStartCommand {
  task: BriefPlannerTask;
  ctx: AuthContext;
  prompt: string;
  modelId: string | null;
  /** The context the client's first message carried, parsed at the edge; kept for the build. */
  submission?: BriefSubmission | null;
  /** The Trend this task was remixed from, as the client names it; checked against the clone's receipt (AWE-245). */
  source?: RemixSource | null;
  /** What the person watches while the planner works. */
  onProgress?: PlannerProgressListener;
  /** Aborted when the person left: the planner's call stops. */
  signal?: AbortSignal;
}

export interface BriefAnswerCommand {
  taskId: string;
  round: number;
  answers: Record<string, BriefAnswer | null>;
  onProgress?: PlannerProgressListener;
  signal?: AbortSignal;
}

/** "Adjust answers" on a Ready brief: the answers of each round, as the person changed them. */
export interface BriefAdjustCommand {
  taskId: string;
  rounds: Array<{ round: number; answers: Record<string, BriefAnswer | null> }>;
}

/** "Try again" on a plan whose planning failed. */
export interface BriefRetryCommand {
  taskId: string;
  onProgress?: PlannerProgressListener;
  signal?: AbortSignal;
}

/**
 * Why a start opened no plan: the switch is off, the task is not a fresh agent
 * task, the send would be held for billing, or the request needed no questions.
 */
export type BriefSkipReason = "disabled" | "not_an_agent_task" | "already_sent" | "billing_hold" | "complete";

export interface BriefSiteIntentCommand {
  taskId: string;
  /** The site as the client sees it in the plan; normalized here, and it must be one the plan holds. */
  url: string;
  intent: "own" | "reference";
}

/**
 * The outcome of "Use this brand": the team's brand was written, the team
 * already had one and kept it, or the plan carries no brand to confirm.
 */
export type BriefBrandConfirmResult = "saved" | "existing" | "no_brand";

/**
 * The brief planner's service.
 *
 * The routes call it; it owns the plan's state.
 */
export function createBriefPlannerService(deps: BriefPlannerServiceDeps): {
  start: (command: BriefStartCommand) => Promise<BriefStartResult>;
  get: (taskId: string) => Promise<BriefPlan>;
  answer: (command: BriefAnswerCommand) => Promise<BriefPlan>;
  retry: (command: BriefRetryCommand) => Promise<BriefPlan>;
  adjust: (command: BriefAdjustCommand) => Promise<BriefPlan>;
  build: (command: BriefBuildCommand) => Promise<BriefBuildResult>;
  confirmBrand: (taskId: string, ctx: AuthContext) => Promise<BriefBrandConfirmResult>;
  selectSiteIntent: (command: BriefSiteIntentCommand) => Promise<BriefPlan>;
} {
  const { pool } = deps;
  const plan = deps.plan ?? planRound;
  // The brand's lifecycle — the background lookup, the logo, the team's
  // brand — has its own owner; the plan's state machine only starts it.
  const brandService = createBrandService(pool, deps);
  const { build } = createBriefBuild({ pool, submitTurn: deps.submitTurn });
  // One planner call per task at a time, across every worker replica: a call
  // claims the task in the database (`task_planner_claims`) before the model
  // is called and releases it after the plan is written. An answer or a retry
  // that finds the task claimed is refused (409) and calls no model; a second
  // start waits for the first one's plan. In this worker, a second start shares
  // the first one's promise, and a second answer or retry is refused before it
  // touches the database.
  const startsInFlight = new Map<string, Promise<BriefStartResult>>();
  const callsInFlight = new Map<string, Promise<unknown>>();
  const startWaitMs = deps.startWaitMs ?? START_WAIT_MS;

  /** Runs `run` holding the task's planner claim, or null when another call holds it. */
  async function withClaim<T>(taskId: string, run: () => Promise<T>): Promise<{ value: T } | null> {
    const claim = await claimPlannerCall(pool, taskId);
    if (!claim) return null;
    try {
      return { value: await run() };
    } finally {
      await releasePlannerCall(pool, taskId, claim).catch((error: unknown) => {
        // The lease ends on its own; a release that failed only delays the next call.
        log.warn("planner claim not released", {
          task_id: taskId,
          error_kind: error instanceof Error ? error.name : typeof error,
        });
      });
    }
  }

  /** Runs one model-calling request for a task, refusing a second while it runs, on any worker. */
  async function exclusive<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    if (callsInFlight.has(taskId)) throw new ConflictError("This brief is already being planned");
    const running = withClaim(taskId, run)
      .then((claimed) => {
        if (!claimed) throw new ConflictError("This brief is already being planned");
        return claimed.value;
      })
      .finally(() => callsInFlight.delete(taskId));
    callsInFlight.set(taskId, running);
    return running;
  }

  /** One planner call for a request, watched and stoppable as the request is. */
  function planFor(
    input: PlanRoundInput,
    command: { onProgress?: PlannerProgressListener; signal?: AbortSignal },
  ): Promise<PlanRoundResult> {
    return plan(input, {
      ...(command.onProgress ? { onProgress: command.onProgress } : {}),
      ...(command.signal ? { signal: command.signal } : {}),
    });
  }

  /**
   * A call the person left mid-way: its tokens are recorded (Awesomic's spend)
   * and the model's result is not written. What the person already sent (an
   * answer is written before its call) stays on the plan for their return.
   */
  async function stopIfCancelled(
    outcome: PlanRoundResult,
    owner: { taskId: string; userId: string; teamId: string | null },
  ): Promise<void> {
    if (outcome.failure !== PLANNER_CALL_CANCELLED) return;
    await recordPlanDecision(pool, owner, outcome.record);
    log.info("brief planning cancelled", { task_id: owner.taskId, round: outcome.record.round });
    throw new ConflictError("Planning was cancelled before it finished");
  }

  /**
   * Whether the first message would be held for billing: no plan, and no trial
   * this person may start. `readQuotaVerdict` only reads; the trial check only
   * reads. Nothing here starts a trial. The planner itself never charges the
   * customer (it runs on Awesomic's account), but a send that will be held has
   * nothing to plan for yet.
   */
  async function wouldBeHeld(task: BriefPlannerTask, ctx: AuthContext): Promise<boolean> {
    if (!deps.billingService) return false;
    const quota = await deps.billingService.readQuotaVerdict(ctx.userId, task.teamId ?? ctx.teamId ?? null);
    if (quota.allowed) return false;
    const trial = await agentTrialEligibility(pool, ctx.userId);
    return !trial.eligible;
  }

  /** The attempt number of the next call for a round: one more than the calls already recorded. */
  async function nextAttempt(taskId: string, round: number): Promise<number> {
    return (await countPlanDecisionCalls(pool, taskId, round)) + 1;
  }

  /**
   * The plan's fields after the planner's verdict.
   *
   * A round is only ever written with the plan that carries it: a plan with
   * no round is not a plan the client can answer. A round that failed is a
   * Ready plan carrying the failure (`planner_error` holds its reason): it
   * waits for the person to retry or to build from the request as written.
   */
  function plannedFields(outcome: PlanRoundResult): {
    status: BriefPlan["status"];
    rounds: BriefRound[];
    deliverable: string | null;
    summary: string | null;
    plannerError: string | null;
  } {
    const rounds: BriefRound[] =
      outcome.status === "questions"
        ? [
            {
              questions: roundQuestions(outcome.questions),
              answers: {},
              askedAt: new Date().toISOString(),
              answeredAt: null,
            },
          ]
        : [];
    return {
      status: outcome.status === "questions" ? "planning" : "ready",
      rounds,
      deliverable: outcome.deliverable ?? null,
      summary: outcome.summary ?? null,
      plannerError: outcome.failure,
    };
  }

  /** Writes the planner's verdict onto the plan. */
  async function applyOutcome(
    planRow: BriefPlan,
    outcome: PlanRoundResult,
    expectedStatus: BriefPlan["status"],
  ): Promise<BriefPlan> {
    const planned = plannedFields(outcome);
    const next: BriefPlan = {
      ...planRow,
      deliverable: planned.deliverable ?? planRow.deliverable,
      status: planned.status,
      rounds: [...planRow.rounds, ...planned.rounds],
      summary: planned.summary ?? planRow.summary,
      plannerError: planned.plannerError,
    };
    return writePlan(saveBriefPlan(pool, next, expectedStatus, planRow.updatedAt));
  }

  async function start(command: BriefStartCommand): Promise<BriefStartResult> {
    const running = startsInFlight.get(command.task.id);
    if (running) return running;
    const started = startOnce(command).finally(() => startsInFlight.delete(command.task.id));
    startsInFlight.set(command.task.id, started);
    return started;
  }

  async function startOnce(command: BriefStartCommand): Promise<BriefStartResult> {
    const { task, ctx, prompt, modelId, submission, source } = command;
    const userId = ctx.userId;
    const settings = await readBriefPlannerSettings(pool);
    if (!settings.enabled) {
      return { kind: "skipped", reason: "disabled" };
    }
    // A Talent brief is a `human` task: its turn runs the human briefing
    // profile, not the agent's, so the planner cannot build it. Planning one
    // would ask questions whose answer could never be turned into a build.
    if (task.source !== "agent") {
      return { kind: "skipped", reason: "not_an_agent_task" };
    }
    // The task already has a user message: the client sends as today.
    if (!(await isTaskFirstTurn(pool, task.id))) {
      return { kind: "skipped", reason: "already_sent" };
    }
    // A send that would be held for billing keeps today's hold.
    if (await wouldBeHeld(task, ctx)) {
      return { kind: "skipped", reason: "billing_hold" };
    }
    // A remix names its template from the clone's receipt, never from the
    // body: a Trend this task was not copied from is refused (AWE-245).
    const templateTitle = source ? await readRemixTemplateTitle(pool, task.id, source.galleryItemId) : null;
    if (source && templateTitle === null) {
      throw new ConflictError("This task is not a remix of that template");
    }

    // Another worker may be planning this task (a second tab, a retried
    // request): its claim is waited out, never paid for twice, and its plan
    // (or its straight-to-build decision) is the answer.
    const deadline = Date.now() + PLANNER_CLAIM_LEASE_MS;
    for (;;) {
      const settled = await settledStart(task);
      if (settled) return settled;
      const claimed = await withClaim(task.id, () => planFirstRound(command, templateTitle));
      if (claimed) return claimed.value;
      if (command.signal?.aborted) throw new ConflictError("Planning was cancelled before it finished");
      if (Date.now() > deadline) throw new ConflictError("This brief is already being planned");
      await waitForClaim(task.id);
    }
  }

  /** The start's answer when the task was already planned: its plan, or its straight-to-build decision. */
  async function settledStart(task: BriefPlannerTask): Promise<BriefStartResult | null> {
    const existing = await readBriefPlan(pool, task.id);
    if (existing) {
      return { kind: "plan", plan: existing, created: false };
    }
    // A request the planner already judged complete has no plan row, only its
    // decision: a second start (a reload before the send, a second tab) answers
    // from that decision instead of paying for the same verdict again.
    const decided = await readPlannerDecision(pool, task.id);
    if (decided?.outcome === "complete") {
      const briefContext = savedBrandBrief(await brandService.readSavedBrand(task.teamId));
      return { kind: "skipped", reason: "complete", ...(briefContext ? { briefContext } : {}) };
    }
    return null;
  }

  /** Waits a moment while another call holds the task's claim. */
  async function waitForClaim(taskId: string): Promise<void> {
    if (!(await plannerCallClaimed(pool, taskId))) return;
    await new Promise((resolve) => setTimeout(resolve, startWaitMs));
  }

  /** The first round, under the task's claim: checked once more, then planned once. */
  async function planFirstRound(command: BriefStartCommand, templateTitle: string | null): Promise<BriefStartResult> {
    const { task, ctx, prompt, modelId, submission, source } = command;
    const userId = ctx.userId;
    // The claim was free: a start that held it just before may have written its plan.
    const settled = await settledStart(task);
    if (settled) return settled;

    const owner = { taskId: task.id, userId, teamId: task.teamId };
    // The planner answers BEFORE the row is written. A start that never comes
    // back — the worker stopped mid-call — therefore leaves no plan at all,
    // and the next start plans it from scratch. A row written first and
    // filled later would leave a plan with no round: the client would wait on
    // a question that was never asked, and `answer` would refuse it.
    //
    // A team with a saved brand is never asked for its website: the planner
    // sees the brand before it asks anything (AWE-244). The sites in the
    // client's own words are read by intent (#4462): only a site they said is
    // theirs starts a lookup once the row exists; a liked site is a reference,
    // and a bare URL waits for the client's choice.
    const savedBrand = await brandService.readSavedBrand(task.teamId);
    const opening = planSites(
      savedBrand ? { ...emptyBrandState(), status: "saved", facts: savedBrand } : null,
      collectSites({ prompt, rounds: [] }),
      savedBrand !== null,
    );
    const outcome = await planFor(
      {
        prompt,
        deliverable: templateTitle ? REMIX_DELIVERABLE : null,
        answers: [],
        brand: savedBrand,
        brandSaved: savedBrand !== null,
        websiteAnswered: namesOwnSite(opening.brand.sites),
        roundNumber: 1,
        templateTitle,
      },
      command,
    );
    await stopIfCancelled(outcome, owner);
    // A complete request goes straight to build (#4715): no plan row is
    // written, so the send that follows is the task's one first message, and
    // the decision row keeps what the planner decided. A request with
    // questions opens a plan; so does a round that FAILED: nothing builds
    // until the person retries or builds from the request as written.
    if (outcome.status === "ready") {
      await recordPlanDecision(pool, owner, outcome.record);
      log.info("brief start skipped", { task_id: task.id, reason: "complete", latency_ms: outcome.record.latencyMs });
      // A request judged complete with the team's saved brand in view was
      // complete BECAUSE of that brand: the send that follows carries it, as
      // a planned build would.
      const briefContext = savedBrandBrief(savedBrand);
      return { kind: "skipped", reason: "complete", ...(briefContext ? { briefContext } : {}) };
    }
    const planned = plannedFields(outcome);
    const { plan: created, inserted } = await insertBriefPlan(pool, {
      taskId: task.id,
      userId,
      teamId: task.teamId,
      prompt,
      modelId,
      brand: opening.brand,
      // The remix is kept with the plan: a later session carries no receipt.
      submissionContext: planContext(
        submission ?? null,
        source && templateTitle ? { galleryItemId: source.galleryItemId, templateTitle } : null,
      ),
      status: planned.status,
      rounds: planned.rounds,
      deliverable: planned.deliverable,
      summary: planned.summary,
      plannerError: planned.plannerError,
    });
    // Another start won the race: its plan is the one that exists, and it was
    // already planned. Answering with that plan is what keeps the client from
    // being asked a second round.
    // The lookup starts after the row exists: it writes the brand onto the
    // plan, and a plan that is not there yet would lose the brand it found.
    if (inserted && opening.startUrl) {
      brandService.startLookup({ taskId: task.id, teamId: task.teamId, url: opening.startUrl });
    }
    // Every call is recorded: a start that lost the race still paid for its
    // call, and its round joins the decision without changing its verdict.
    await recordPlanDecision(pool, owner, outcome.record);
    if (outcome.failure) log.info("brief planning failed", { task_id: task.id, reason: outcome.failure });
    return { kind: "plan", plan: created, created: inserted };
  }

  async function get(taskId: string): Promise<BriefPlan> {
    const planRow = await readBriefPlan(pool, taskId);
    if (!planRow) throw new NotFoundError("Brief plan", taskId);
    return planRow;
  }

  async function answer(command: BriefAnswerCommand): Promise<BriefPlan> {
    return exclusive(command.taskId, () => answerOnce(command));
  }

  async function answerOnce(command: BriefAnswerCommand): Promise<BriefPlan> {
    const { taskId, round, answers } = command;
    // The switch is read on every route, not only on `start`: an admin who
    // turns the planner off is rolling it back, and a plan that opened while
    // it was on must stop advancing and stop spending a model call.
    const settings = await readBriefPlannerSettings(pool);
    const planRow = await get(taskId);
    if (planRow.status !== "planning") {
      throw new ConflictError("This brief is not waiting for answers");
    }
    // Only the round that is currently on screen may be answered.
    if (round !== planRow.rounds.length) {
      throw new ConflictError("This round is no longer the current one");
    }
    const currentRound = planRow.rounds[planRow.rounds.length - 1];
    if (!currentRound) throw new ConflictError("This brief has no round to answer");

    // The round keeps every question: an answer the client did not send again
    // keeps the one it had, and a question nobody answered stays unanswered.
    const rounds = planRow.rounds.map((existing, index) =>
      index === planRow.rounds.length - 1
        ? { ...existing, answers: { ...existing.answers, ...answers }, answeredAt: new Date().toISOString() }
        : existing,
    );
    // The answers are the person's, not the model's: they are written before
    // the model is called, under the version this request read, so a call the
    // person leaves mid-way (a reload, another task) or that fails never takes
    // them with it. The plan stays on this round until the planner's verdict
    // lands; a reload shows the round with its answers kept. A second answer
    // to the same round loses this version check and is refused (409) before
    // any model call.
    const answered = await writePlan(saveBriefPlan(pool, { ...planRow, rounds }, "planning", planRow.updatedAt));
    if (!settings.enabled) {
      // Switched off: the answers just sent are kept (no model call), so the
      // build the person can still send carries them; nothing more is asked.
      throw new BriefPlannerDisabledError();
    }

    // The brand the planner sees: the team's saved brand, or the one the
    // lookup already found. Either way the website question is not asked again.
    const brandFacts = planRow.brand?.facts ?? null;
    // The sites the client named, wherever they named them (#4462). Their
    // lookup starts in the background, but only once this answer's own write
    // has landed: an answer that lost the version check (two tabs answering
    // the same round) must not start a crawl whose brand could become the one
    // the build uses.
    const detected = collectSites({ prompt: answered.prompt, rounds });
    const teamBrand = brandFacts ? null : await brandService.readSavedBrand(planRow.teamId);
    const knownSites = planSites(planRow.brand, detected, brandFacts !== null || teamBrand !== null).brand.sites;

    let saved: BriefPlan;
    // Two rounds are the limit (the first message and one follow-up): the plan
    // is Ready whatever the model says.
    if (rounds.length >= MAX_BRIEF_ROUNDS) {
      const ready: BriefPlan = {
        ...answered,
        status: "ready",
        summary: answered.summary ?? summaryFromPrompt(answered.prompt),
      };
      saved = await writePlan(saveBriefPlan(pool, ready, "planning", answered.updatedAt));
    } else {
      const outcome = await planFor(
        followUpInput(answered, knownSites, await nextAttempt(taskId, rounds.length + 1)),
        command,
      );
      await stopIfCancelled(outcome, planOwner(planRow));
      try {
        saved = await applyOutcome(answered, outcome, "planning");
      } finally {
        // Every call is recorded, even one whose answer lost the version check: it was paid for.
        await recordPlanDecision(pool, planOwner(planRow), outcome.record);
      }
    }
    if (detected.length === 0) return saved;

    // The brand says `looking` before the lookup starts, so a plan never stays
    // `looking` with no lookup behind it. The change never downgrades a brand
    // that is already settled and never starts a second lookup for a site
    // that has one, so a settled or running lookup starts no crawl.
    // A brand write that kept losing the race is a conflict (409), never a 500:
    // the client reads the plan back.
    const change = await writePlan(
      changeBriefBrand(pool, taskId, (current) =>
        planSites(current, detected, brandFacts !== null || teamBrand !== null),
      ),
    );
    if (!change) return saved;
    if (change.startUrl) brandService.startLookup({ taskId, teamId: planRow.teamId, url: change.startUrl });
    return { ...saved, brand: change.brand };
  }

  function planOwner(planRow: BriefPlan): { taskId: string; userId: string; teamId: string | null } {
    return { taskId: planRow.taskId, userId: planRow.userId, teamId: planRow.teamId };
  }

  /** What a round after the first reads: every answer so far, the topics already covered, the brand. */
  function followUpInput(
    planRow: BriefPlan,
    knownSites: NonNullable<BriefPlan["brand"]>["sites"],
    attempt: number,
  ): PlanRoundInput {
    const website = websiteAnswers(planRow.rounds);
    return {
      prompt: planRow.prompt,
      deliverable: planRow.deliverable,
      answers: flattenAnswers(planRow.rounds),
      brand: planRow.brand?.facts ?? null,
      brandSaved: planRow.brand?.status === "saved",
      websiteAnswered: website.answered || namesOwnSite(knownSites),
      answeredTopics: answeredTopics(planRow.rounds),
      askedTopics: askedTopics(planRow.rounds),
      noWebsite: website.none,
      roundNumber: planRow.rounds.length + 1,
      attempt,
      templateTitle: readPlanContext(planRow.submissionContext).remix?.templateTitle ?? null,
    };
  }

  /**
   * "Try again" on a plan whose planning failed (#4715). The round that failed
   * runs again: the first message's round when the plan has none, otherwise
   * the follow-up. Only a
   * Ready plan that carries a failure can be retried; the build stays the
   * other choice, and nothing builds from here.
   */
  /**
   * "Adjust answers" (#4710): the brief reopens its questions with the answers
   * kept, and the person's changes replace them. The plan stays Ready: no new
   * round is planned, and nothing builds until the person chooses Build. Each
   * adjustment is counted for the metrics.
   */
  async function adjust(command: BriefAdjustCommand): Promise<BriefPlan> {
    const settings = await readBriefPlannerSettings(pool);
    if (!settings.enabled) {
      throw new BriefPlannerDisabledError();
    }
    const planRow = await get(command.taskId);
    if (planRow.status !== "ready" || isPlannerFailureReason(planRow.plannerError)) {
      throw new ConflictError("This brief has no answers to adjust");
    }
    const changed = new Map(command.rounds.map((entry) => [entry.round, entry.answers]));
    for (const round of changed.keys()) {
      if (round < 1 || round > planRow.rounds.length) throw new ConflictError("That round is not part of this brief");
    }
    const now = new Date().toISOString();
    const rounds = planRow.rounds.map((round, index) => {
      const answers = changed.get(index + 1);
      return answers ? { ...round, answers, answeredAt: now } : round;
    });
    const saved = await writePlan(saveBriefPlan(pool, { ...planRow, rounds }, "ready", planRow.updatedAt));
    const brand = await resyncAdjustedSites(saved);
    await countPlanAdjustment(pool, command.taskId).catch((error: unknown) => {
      log.warn("brief adjustment not counted", {
        task_id: command.taskId,
        error_kind: error instanceof Error ? error.name : typeof error,
      });
    });
    return brand === undefined ? saved : { ...saved, brand };
  }

  /**
   * The sites the adjusted answers name, folded into the plan's brand: a site
   * an old answer named and the new ones do not is gone, with the brand its
   * lookup found; a new own site starts its lookup. Written only after the
   * answers' own write landed. Answers the brand it wrote, or undefined when
   * the plan never had a site and still has none.
   */
  async function resyncAdjustedSites(planRow: BriefPlan): Promise<BriefPlan["brand"] | undefined> {
    const detected = collectSites({ prompt: planRow.prompt, rounds: planRow.rounds });
    const teamBrand = await brandService.readSavedBrand(planRow.teamId);
    const change = await writePlan(
      changeBriefBrand(pool, planRow.taskId, (current) => {
        if (current === null && detected.length === 0) return null;
        return resyncAnswerSites(current, detected, teamBrand !== null);
      }),
    );
    if (!change) return undefined;
    if (change.startUrl)
      brandService.startLookup({ taskId: planRow.taskId, teamId: planRow.teamId, url: change.startUrl });
    return change.brand;
  }

  async function retry(command: BriefRetryCommand): Promise<BriefPlan> {
    return exclusive(command.taskId, () => retryOnce(command));
  }

  async function retryOnce(command: BriefRetryCommand): Promise<BriefPlan> {
    const settings = await readBriefPlannerSettings(pool);
    if (!settings.enabled) {
      throw new BriefPlannerDisabledError();
    }
    const planRow = await get(command.taskId);
    if (planRow.status !== "ready" || !isPlannerFailureReason(planRow.plannerError)) {
      throw new ConflictError("This brief has no failed planning to retry");
    }
    const roundNumber = planRow.rounds.length + 1;
    const attempt = await nextAttempt(planRow.taskId, roundNumber);
    const input: PlanRoundInput =
      roundNumber === 1
        ? {
            prompt: planRow.prompt,
            deliverable: planRow.deliverable,
            answers: [],
            brand: planRow.brand?.facts ?? null,
            brandSaved: planRow.brand?.status === "saved",
            websiteAnswered: namesOwnSite(planRow.brand?.sites ?? []),
            roundNumber,
            attempt,
            templateTitle: readPlanContext(planRow.submissionContext).remix?.templateTitle ?? null,
          }
        : followUpInput(planRow, planRow.brand?.sites ?? [], attempt);
    const outcome = await planFor(input, command);
    await stopIfCancelled(outcome, planOwner(planRow));
    try {
      return await applyOutcome(planRow, outcome, "ready");
    } finally {
      // Every call is recorded, even one whose write lost the version check: it was paid for.
      await recordPlanDecision(pool, planOwner(planRow), outcome.record);
    }
  }

  /**
   * The client's answer to "Is this your brand's website or a reference?"
   * (#4462). It reads and writes only the brand column, so it never moves the
   * plan's version: an answer to a question and this choice can land in either
   * order. My brand starts that site's lookup once; Reference keeps the site
   * as inspiration. A saved team brand stays active either way.
   */
  async function selectSite(command: BriefSiteIntentCommand): Promise<BriefPlan> {
    const settings = await readBriefPlannerSettings(pool);
    if (!settings.enabled) {
      throw new BriefPlannerDisabledError();
    }
    const url = normalizeSiteUrl(command.url);
    if (!url) throw new ValidationError("url must be a web address", { url: "must be a web address" });
    const planRow = await get(command.taskId);
    if (planRow.status !== "planning" && planRow.status !== "ready") {
      throw new ConflictError("This brief can no longer be changed");
    }
    const teamBrand = await brandService.readSavedBrand(planRow.teamId);
    const change = await writePlan(
      changeBriefBrand(pool, command.taskId, (current) =>
        selectSiteIntent(current, url, command.intent, teamBrand !== null),
      ),
    );
    if (!change) {
      // Nothing was written: the site is not one this plan named, or the plan
      // moved past Ready while the choice was in flight.
      const current = await get(command.taskId);
      if (!current.brand?.sites.some((site) => site.url === url)) {
        throw new ValidationError("url is not a site of this brief", { url: "is not a site of this brief" });
      }
      throw new ConflictError("This brief can no longer be changed");
    }
    if (change.startUrl)
      brandService.startLookup({ taskId: command.taskId, teamId: planRow.teamId, url: change.startUrl });
    return get(command.taskId);
  }

  /**
   * "Use this brand": the brand the lookup found becomes the team's brand,
   * once. A team that already has a brand keeps it, and the plan then carries
   * the team's own brand so the card shows what the team actually has.
   */
  async function confirmBrand(taskId: string, ctx: AuthContext): Promise<BriefBrandConfirmResult> {
    // The switch is read on every route: with the planner off, nothing it
    // found is written to the team's brand.
    const settings = await readBriefPlannerSettings(pool);
    if (!settings.enabled) {
      throw new BriefPlannerDisabledError();
    }
    const planRow = await get(taskId);
    const facts = planRow.brand?.facts;
    // The plan carries no brand to confirm: the card was stale.
    if (!facts) return "no_brand";
    // The team's brand is the plan's team: the logo was stored under it too,
    // so a client who switched teams cannot write the old team's brand.
    if (!planRow.teamId) throw new ValidationError("No active team");
    // The brand is the team's, not the task's: editing the task does not make
    // the caller one of the team's members.
    if (!(await canWriteTeamBrand(pool, planRow.teamId, ctx))) {
      throw new ForbiddenError("Only a member of this team can save its brand");
    }
    return brandService.confirm({ taskId, teamId: planRow.teamId, facts });
  }

  return { start, get, answer, retry, adjust, build, confirmBrand, selectSiteIntent: selectSite };
}
