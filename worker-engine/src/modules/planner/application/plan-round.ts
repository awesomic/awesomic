/**
 * Plan one round (#4715): the first message, the follow-up a new gap opens, or
 * a retry of a round that failed.
 *
 * One call to the planner model reads the request and returns its reading,
 * its design task type, whether it is complete, and its questions (the client
 * basics, then the deliverable's). The rules in `domain/rules.ts` then decide what is actually
 * asked. The result always carries the round's decision record. A model
 * failure never throws: an error or a reply that cannot be used comes back as
 * `failed` with its reason, and nothing builds until the person chooses to
 * retry or to build from the request as written. The one throw is a caller
 * bug: a round past `MAX_PLAN_ROUNDS`.
 *
 * No database here: the caller writes the plan and the decision after the
 * model has answered, so no model call ever runs inside a transaction.
 */

import type { BriefQuestion } from "@/shared/types/brief-plan.ts";
import { type PlannerCatalog, type PlannerTaskType, resolveTaskType } from "../domain/catalog.ts";
import type { PlannerCallEnd, PlanRoundRecord } from "../domain/decision.ts";
import { personaForCategory } from "../domain/personas.ts";
import {
  applyQuestionRules,
  MAX_PLAN_ROUNDS,
  type PlanQuestion,
  roundAsks,
  summaryFromPrompt,
} from "../domain/rules.ts";
import type { PlannerModel, PlannerProgressListener } from "../infra/anthropic-planner-model.ts";
import { buildPlannerPrompt } from "../infra/planner-prompt.ts";

export interface PlanRoundRequest {
  /** The request as typed, for a summary the model could not write. */
  prompt: string;
  /** The person's own words (a remix's template copy removed). */
  words: string;
  roundNumber: number;
  /** 1 for the round's first call; a retry of a failed round counts up. */
  attempt?: number;
  /** The task type an earlier round settled, if any. */
  taskType: string | null;
  templateTitle: string | null;
  answers: ReadonlyArray<{ header: string; answer: string }>;
  answeredTopics: readonly string[];
  askedTopics: readonly string[];
  websiteKnown: boolean;
  /** A brand is already known (the team's saved brand, or one a lookup found): it gives the name. */
  brandKnown?: boolean;
  /** The brand is the team's saved one (not one a lookup found): the model asks about the business pre-filled, or not at all. */
  brandSaved?: boolean;
  /** The brand already known, as an untrusted-data block. */
  brandBlock: string | null;
  noWebsite: boolean;
}

export interface PlanRoundDeps {
  catalog: PlannerCatalog;
  model: PlannerModel;
  /** What the person watches while the model works. */
  onProgress?: PlannerProgressListener;
  /** Aborted when nobody waits for the round any more: the call stops and ends `cancelled`. */
  signal?: AbortSignal;
  /** Milliseconds; injected in tests. */
  now?: () => number;
}

export interface PlanRoundResult {
  /**
   * `questions`: the person is asked; `ready`: nothing is missing, build;
   * `failed`: the model call failed, the person chooses retry or build.
   */
  status: "questions" | "ready" | "failed";
  deliverable: string | null;
  questions: BriefQuestion[];
  summary: string | null;
  /** Why the round failed; null when it did not. */
  failure: PlannerCallEnd | null;
  /** The steps the studio will follow ("The plan"); empty when the round failed. */
  planSteps: string[];
  record: PlanRoundRecord;
}

/** A question as its card shows it: a website keeps its `url` card, an open text its hints. */
function toBriefQuestion(question: PlanQuestion): BriefQuestion {
  return {
    id: question.id,
    topic: question.topic,
    header: question.header,
    text: question.text,
    kind: question.kind,
    options: question.options,
    allowOther: true,
    ...(question.hints.length > 0 ? { hints: question.hints } : {}),
    layer: question.layer,
  };
}

function knownTaskType(deps: PlanRoundDeps, request: PlanRoundRequest): PlannerTaskType | null {
  if (request.templateTitle) return deps.catalog.remix;
  return resolveTaskType(deps.catalog, request.taskType);
}

function failed(
  request: PlanRoundRequest,
  deps: PlanRoundDeps,
  reason: PlannerCallEnd,
  latencyMs: number,
  usage: PlanRoundRecord["usage"],
): PlanRoundResult {
  return {
    status: "failed",
    deliverable: knownTaskType(deps, request)?.id ?? request.taskType,
    questions: [],
    // A build from the request as written still gets a summary; a follow-up
    // that failed keeps the one the first round wrote.
    summary: request.roundNumber === 1 ? summaryFromPrompt(request.prompt) : null,
    failure: reason,
    planSteps: [],
    record: {
      round: request.roundNumber,
      attempt: request.attempt ?? 1,
      outcome: "failed",
      reason,
      taskType: knownTaskType(deps, request)?.id ?? null,
      category: null,
      persona: null,
      intent: null,
      model: deps.model.model,
      latencyMs,
      questions: [],
      planSteps: [],
      usage,
    },
  };
}

/** The task type's hints; with no website, its vibe stand-ins join a task type whose hints include the website. */
function hintTopics(catalog: PlannerCatalog, taskType: PlannerTaskType | null, noWebsite: boolean): string[] {
  if (!taskType) return [];
  const standIns = noWebsite && taskType.hints.includes("website") ? catalog.noWebsiteTopics : [];
  return [...new Set([...taskType.hints, ...standIns])];
}

export async function planRound(request: PlanRoundRequest, deps: PlanRoundDeps): Promise<PlanRoundResult> {
  if (request.roundNumber > MAX_PLAN_ROUNDS) {
    throw new RangeError(`a plan has at most ${MAX_PLAN_ROUNDS} rounds`);
  }
  const now = deps.now ?? Date.now;
  const known = knownTaskType(deps, request);
  const remix = request.templateTitle !== null;
  const prompt = buildPlannerPrompt({
    catalog: deps.catalog,
    words: request.words,
    roundNumber: request.roundNumber,
    taskType: known,
    hintTopics: known ? hintTopics(deps.catalog, known, request.noWebsite) : [],
    remix,
    templateTitle: request.templateTitle,
    answers: request.answers,
    brandBlock: request.brandBlock,
    noWebsite: request.noWebsite,
  });
  const started = now();
  const outcome = await deps.model.ask(prompt, deps.onProgress, deps.signal);
  const latencyMs = Math.max(0, Math.round(now() - started));
  if (!outcome.ok) return failed(request, deps, outcome.reason, latencyMs, outcome.usage);

  // A remix stays a remix, and a task type settled in round 1 stays settled.
  const taskType = known ?? resolveTaskType(deps.catalog, outcome.reply.taskType);
  const questions = applyQuestionRules(outcome.reply.questions, {
    catalog: deps.catalog,
    words: request.words,
    hintTopics: hintTopics(deps.catalog, taskType, request.noWebsite),
    mustAskTopics: taskType?.mustAsk ?? [],
    remix,
    answeredTopics: request.answeredTopics,
    askedTopics: request.askedTopics,
    websiteKnown: request.websiteKnown,
    brandKnown: request.brandKnown === true,
    noWebsite: request.noWebsite,
    skippedBasics: taskType?.skipBasics ?? [],
    designTask: taskType !== null,
    // Not for a team's saved brand: its card is the model's call, pre-filled. A brand a lookup found does not suppress it.
    // Nor for a task type whose basics are the model's call (copy: a personal text needs none, #4884).
    businessUndescribed:
      outcome.reply.businessDescribed === false &&
      taskType !== null &&
      taskType.basicsOptional !== true &&
      !remix &&
      request.brandSaved !== true,
  });
  const asks = roundAsks(outcome.reply.complete, questions);
  const asked = asks ? questions : [];
  return {
    status: asks ? "questions" : "ready",
    deliverable: taskType?.id ?? null,
    questions: asked.map(toBriefQuestion),
    summary: outcome.reply.intent,
    failure: null,
    planSteps: outcome.reply.plan,
    record: {
      round: request.roundNumber,
      attempt: request.attempt ?? 1,
      outcome: asks ? "questions" : "complete",
      reason: null,
      taskType: taskType?.id ?? null,
      category: outcome.reply.category ?? null,
      // The persona changes which questions the model proposes; the rules above decide what is asked.
      persona: personaForCategory(outcome.reply.category ?? null),
      intent: outcome.reply.intent,
      model: deps.model.model,
      latencyMs,
      questions: asked.map((question) => ({ id: question.id, topic: question.topic, layer: question.layer })),
      planSteps: outcome.reply.plan,
      usage: outcome.usage,
    },
  };
}
