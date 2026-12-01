/**
 * The brief planner's bridge to the planner harness (#4715).
 *
 * The harness lives in `modules/planner`: one fast-model call per round, the
 * rules in code, the decision recorded. This file is the one place that turns
 * what the brief planner knows — the playbook table, the remix, the brand a
 * lookup found, the site the person named — into the harness's own request,
 * so the module never reads the brief planner's internals.
 *
 * The model is Claude Haiku 5.5 on Awesomic's own account, for every customer
 * (`createAnthropicPlannerModel`). A test injects a `PlannerModel` instead, so
 * no test ever calls a real model.
 */

import { brandFactsBlock } from "@/agent/brief-planner/brand-lookup.ts";
import { BRIEF_PLANNER_PLAYBOOK, BRIEF_PLANNER_TOPICS } from "@/agent/brief-planner/playbook.ts";
import { REMIX_DELIVERABLE, REMIX_ONLY_TOPICS, REMIX_TOPICS, remixOwnWords } from "@/agent/brief-planner/remix.ts";
import {
  createPlannerModel,
  MAX_PLAN_ROUNDS,
  type PlannerCatalog,
  type PlannerModel,
  type PlannerProgressListener,
  type PlanRoundResult,
  planRound as runPlannerRound,
} from "@/modules/planner/index.ts";
import type { BrandFacts } from "@/shared/types/brief-plan.ts";

export type { PlanRoundResult } from "@/modules/planner/index.ts";

/** At most two rounds: the first message's, and one follow-up when an answer opens a gap. */
export const MAX_BRIEF_ROUNDS = MAX_PLAN_ROUNDS;

/** "Something else" is the absence of a design task type, not one of them. */
const NOT_A_TASK_TYPE = "other";

/** What a person with no website is asked in its place: their vibe (AWE-244). The name is a client basic (#4876). */
const NO_WEBSITE_TOPICS: readonly string[] = ["personality", "style"];

/**
 * What the model reads for a task type whose name alone could mislead it. The
 * playbook's "Email" is a designed email (a newsletter, a promotion); an email
 * the person only wants written — a cold email — is copy (#4884).
 */
const TASK_TYPE_MODEL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  email: "Email design (a designed newsletter, promotion or announcement email)",
  copy: "Copy the person wants written: a blog post, a page's copy, a cold email, SEO or AEO content",
};

/**
 * The playbook as the harness reads it: every topic with its markers, and each
 * design deliverable with its topics as hints (the ones it needs first).
 */
export const BRIEF_PLANNER_CATALOG: PlannerCatalog = {
  topics: BRIEF_PLANNER_TOPICS.map((topic) => ({
    id: topic.id,
    header: topic.header,
    answeredBy: topic.answeredBy,
    ...(topic.kind ? { kind: topic.kind } : {}),
  })),
  taskTypes: BRIEF_PLANNER_PLAYBOOK.filter(
    (entry) => entry.id !== REMIX_DELIVERABLE && entry.id !== NOT_A_TASK_TYPE,
  ).map((entry) => ({
    id: entry.id,
    label: entry.label,
    ...(TASK_TYPE_MODEL_DESCRIPTIONS[entry.id] ? { modelDescription: TASK_TYPE_MODEL_DESCRIPTIONS[entry.id] } : {}),
    hints: [...entry.mustAsk, ...entry.niceToHave],
    mustAsk: entry.mustAsk,
    ...(entry.skipBasics ? { skipBasics: entry.skipBasics } : {}),
    ...(entry.basicsOptional ? { basicsOptional: true } : {}),
  })),
  remix: {
    id: REMIX_DELIVERABLE,
    label: BRIEF_PLANNER_PLAYBOOK.find((entry) => entry.id === REMIX_DELIVERABLE)?.label ?? "Remix of a template",
    hints: REMIX_TOPICS,
  },
  remixOnlyTopics: REMIX_ONLY_TOPICS,
  noWebsiteTopics: NO_WEBSITE_TOPICS,
};

export interface PlannerAnswer {
  /** The question's header, so the model knows what was asked. */
  header: string;
  /** The answer, already flattened to text. */
  answer: string;
}

export interface PlanRoundInput {
  /** The client's own words, as typed (a remix's carries the Trend's copy line). */
  prompt: string;
  /** The task type an earlier round settled, if any. */
  deliverable: string | null;
  answers: PlannerAnswer[];
  /** The team's saved brand, or the one the lookup found. A brand means the website is known. */
  brand: BrandFacts | null;
  /** The website question was answered, or the person named their own site (`namesOwnSite`). Absent: neither. */
  websiteAnswered?: boolean;
  /** The brand is the team's saved brand, not one a lookup found. */
  brandSaved?: boolean;
  /** The person said they have no website: the planner asks for their name and vibe instead. */
  noWebsite?: boolean;
  /** The topics answered in an earlier round. */
  answeredTopics?: readonly string[];
  /** The topics asked in an earlier round, answered or not. */
  askedTopics?: readonly string[];
  /** The 1-based round being planned. */
  roundNumber: number;
  /** 1 for the round's first call; a retry of a failed round counts up. */
  attempt?: number;
  /** The template a remix starts from, read server-side; null when the task is not a remix. */
  templateTitle?: string | null;
}

export interface PlannerDeps {
  /** The model; injected in tests, never a real call there. */
  model?: PlannerModel;
  /** What the person watches while the model works. */
  onProgress?: PlannerProgressListener;
  /** Aborted when nobody waits for the round any more. */
  signal?: AbortSignal;
  now?: () => number;
}

/**
 * Plan one round. Never throws for a model failure: an error or an unusable
 * reply comes back `failed` with its reason, and nothing builds until the
 * person chooses.
 */
export async function planRound(input: PlanRoundInput, deps: PlannerDeps = {}): Promise<PlanRoundResult> {
  const templateTitle = input.templateTitle ?? null;
  // A remix's prompt carries the Trend's copy line, whose words are the
  // template's: they never answer a topic.
  const words = templateTitle ? remixOwnWords(input.prompt) : input.prompt;
  // The service says whether a site the client named is theirs (`namesOwnSite`); a URL alone may be a reference.
  const websiteKnown = input.websiteAnswered === true || input.brand !== null;
  return runPlannerRound(
    {
      prompt: input.prompt,
      words,
      roundNumber: input.roundNumber,
      ...(input.attempt ? { attempt: input.attempt } : {}),
      taskType: input.deliverable,
      templateTitle,
      answers: input.answers,
      answeredTopics: input.answeredTopics ?? [],
      askedTopics: input.askedTopics ?? [],
      websiteKnown,
      // Only a brand gives the name: a URL alone keeps the name card, which the UI pre-fills once the lookup lands.
      brandKnown: input.brand !== null,
      brandSaved: input.brandSaved === true,
      brandBlock: brandFactsBlock(input.brand),
      noWebsite: input.noWebsite === true,
    },
    {
      catalog: BRIEF_PLANNER_CATALOG,
      model: deps.model ?? createPlannerModel(),
      ...(deps.onProgress ? { onProgress: deps.onProgress } : {}),
      ...(deps.signal ? { signal: deps.signal } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    },
  );
}
