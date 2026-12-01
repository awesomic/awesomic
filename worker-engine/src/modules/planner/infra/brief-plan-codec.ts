/**
 * The brief plan's stored shape (AWE-242, moved into the planner module by #4715).
 *
 * The rows of `task_brief_plans` keep the wire shape — snake_case inside the
 * `rounds` and `brand` JSONB — and this file is the single place that turns it
 * into the camelCase domain shape and back. No SQL here: the queries live in
 * `brief-plan-repository.ts`.
 */

import type {
  BriefAnswer,
  BriefBrandState,
  BriefOutcome,
  BriefPlan,
  BriefPlanStatus,
  BriefQuestion,
  BriefRound,
  BriefSite,
} from "@/shared/types/brief-plan.ts";
import {
  BRAND_LOOKUP_REASONS,
  BRAND_LOOKUP_STATUSES,
  BRIEF_QUESTION_KINDS,
  BRIEF_SITE_INTENTS,
  type BriefBrandReason,
  type BriefQuestionKind,
} from "@/shared/types/brief-plan.ts";
import { buildBrandLogoUrl, parseTeamBrandLogoVersion } from "@/storage/keys.ts";

export interface PlanRow {
  /** The row's `updated_at` as text, at the database's own resolution. */
  updated_at_version: string;
  task_id: string;
  user_id: string;
  team_id: string | null;
  prompt: string;
  model_id: string | null;
  deliverable: string | null;
  status: BriefPlanStatus;
  rounds: unknown;
  summary: string | null;
  brand: unknown;
  /** The context the client's first message carried, kept for the build (AWE-243). */
  submission_context: unknown;
  outcome: BriefOutcome | null;
  build_message_id: string | null;
  planner_error: string | null;
  created_at: Date;
  updated_at: Date;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function storedQuestion(value: unknown): BriefQuestion | null {
  if (!isPlainObject(value)) return null;
  if (typeof value.id !== "string" || typeof value.header !== "string" || typeof value.text !== "string") return null;
  if (!(BRIEF_QUESTION_KINDS as readonly unknown[]).includes(value.kind)) return null;
  const kind = value.kind as BriefQuestionKind;
  const options = Array.isArray(value.options)
    ? value.options
        .filter(isPlainObject)
        .filter((option) => typeof option.id === "string" && typeof option.label === "string")
        .map((option) => ({ id: option.id as string, label: option.label as string }))
    : [];
  return {
    id: value.id,
    topic: typeof value.topic === "string" ? value.topic : "general",
    header: value.header,
    text: value.text,
    kind,
    options,
    allowOther: value.allow_other === true,
    ...(Array.isArray(value.hints)
      ? { hints: value.hints.filter((hint): hint is string => typeof hint === "string") }
      : {}),
    ...(value.layer === "base" || value.layer === "task_type" ? { layer: value.layer } : {}),
  };
}

function storedAnswer(value: unknown): BriefAnswer | null {
  if (!isPlainObject(value)) return null;
  const answer: BriefAnswer = {};
  if (Array.isArray(value.option_ids))
    answer.optionIds = value.option_ids.filter((id): id is string => typeof id === "string");
  if (typeof value.text === "string") answer.text = value.text;
  return answer;
}

export function storedRound(value: unknown): BriefRound | null {
  if (!isPlainObject(value)) return null;
  const questions = Array.isArray(value.questions)
    ? value.questions
        .map((question) => storedQuestion(question))
        .filter((question): question is BriefQuestion => question !== null)
    : [];
  const answers: Record<string, BriefAnswer | null> = {};
  if (isPlainObject(value.answers)) {
    for (const [questionId, answer] of Object.entries(value.answers)) {
      answers[questionId] = answer === null ? null : storedAnswer(answer);
    }
  }
  return {
    questions,
    answers,
    askedAt: typeof value.asked_at === "string" ? value.asked_at : new Date(0).toISOString(),
    answeredAt: typeof value.answered_at === "string" ? value.answered_at : null,
  };
}

/** The stored JSONB of a round: the wire shape the task describes. */
export function toStoredRound(round: BriefRound): Record<string, unknown> {
  return {
    questions: round.questions.map((question) => ({
      id: question.id,
      topic: question.topic,
      header: question.header,
      text: question.text,
      kind: question.kind,
      options: question.options.map((option) => ({ id: option.id, label: option.label })),
      allow_other: question.allowOther,
      ...(question.hints ? { hints: question.hints } : {}),
      ...(question.layer ? { layer: question.layer } : {}),
    })),
    answers: Object.fromEntries(
      Object.entries(round.answers).map(([questionId, answer]) => [
        questionId,
        answer === null
          ? null
          : {
              ...(answer.optionIds ? { option_ids: answer.optionIds } : {}),
              ...(answer.text !== undefined ? { text: answer.text } : {}),
            },
      ]),
    ),
    asked_at: round.askedAt,
    answered_at: round.answeredAt,
  };
}

/**
 * The brand as it is stored: the status, and the facts when there are any.
 * The logo is a Studio URL, so the whole shape is JSON-serializable.
 *
 * The logo is kept only when it is this team's own brand-logo URL, the same
 * rule the team's saved brand is read by (`readTeamBrand`): the UI renders it
 * as an `<img>`, so any other value would be a remote fetch from Studio's page.
 */
export function storedBrand(value: unknown, teamId: string | null): BriefBrandState | null {
  if (!isPlainObject(value)) return null;
  const status = BRAND_LOOKUP_STATUSES.find((member) => member === value.status);
  if (!status) return null;
  const reason = BRAND_LOOKUP_REASONS.includes(value.reason as BriefBrandReason)
    ? (value.reason as BriefBrandReason)
    : null;
  const facts = isPlainObject(value.facts) ? value.facts : null;
  const name = facts && typeof facts.name === "string" ? facts.name : null;
  // A plan stored before #4462 has no sites and no lookup identity.
  const sites = storedSites(value.sites);
  const lookupUrl = typeof value.lookup_url === "string" ? value.lookup_url : null;
  if (!facts || !name) return { status, facts: null, reason, sites, lookupUrl };
  return {
    status,
    reason,
    sites,
    lookupUrl,
    facts: {
      name,
      logoUrl: storedLogoUrl(facts.logo_url, teamId),
      colors: Array.isArray(facts.colors) ? facts.colors.filter((c): c is string => typeof c === "string") : [],
      tagline: typeof facts.tagline === "string" ? facts.tagline : null,
    },
  };
}

/** The sites a brand state stores: only well-formed entries, so a hand-edited row cannot break a read. */
function storedSites(value: unknown): BriefSite[] {
  if (!Array.isArray(value)) return [];
  const sites: BriefSite[] = [];
  for (const raw of value) {
    if (!isPlainObject(raw) || typeof raw.url !== "string") continue;
    const intent = BRIEF_SITE_INTENTS.find((member) => member === raw.intent);
    if (!intent) continue;
    const source = isPlainObject(raw.source) ? raw.source : {};
    sites.push({
      url: raw.url,
      intent,
      chosen: raw.chosen === true,
      source: {
        kind: source.kind === "answer" ? "answer" : "prompt",
        round: typeof source.round === "number" ? source.round : null,
        questionId: typeof source.question_id === "string" ? source.question_id : null,
        topic: typeof source.topic === "string" ? source.topic : null,
      },
    });
  }
  return sites;
}

/** The plan's logo URL when it is this team's brand-logo URL, else null. */
function storedLogoUrl(value: unknown, teamId: string | null): string | null {
  if (typeof value !== "string" || !teamId) return null;
  const version = parseTeamBrandLogoVersion(teamId, value);
  return version ? buildBrandLogoUrl(teamId, version) : null;
}

/** What the lookup and the confirmation write: the result, never the sites. */
export type BrandResult = Pick<BriefBrandState, "status" | "facts" | "reason">;

/**
 * The part of a brand state the lookup and the confirmation own: what was
 * found. They merge it over the stored brand, so the sites and the lookup's
 * identity written beside it are never lost.
 */
export function toStoredBrandResult(state: BrandResult): Record<string, unknown> {
  if (!state.facts) return { status: state.status, facts: null, reason: state.reason };
  return {
    status: state.status,
    reason: state.reason,
    facts: {
      name: state.facts.name,
      logo_url: state.facts.logoUrl,
      colors: state.facts.colors,
      tagline: state.facts.tagline,
    },
  };
}

/** The stored JSONB of a brand state, which is also its wire shape. */
export function toStoredBrand(state: BriefBrandState | null): Record<string, unknown> | null {
  if (!state) return null;
  return {
    ...toStoredBrandResult(state),
    sites: state.sites.map((site) => ({
      url: site.url,
      intent: site.intent,
      chosen: site.chosen,
      source: {
        kind: site.source.kind,
        round: site.source.round,
        question_id: site.source.questionId,
        topic: site.source.topic,
      },
    })),
    lookup_url: state.lookupUrl,
  };
}

export function fromRow(row: PlanRow): BriefPlan {
  const rounds = Array.isArray(row.rounds)
    ? row.rounds.map((round) => storedRound(round)).filter((round): round is BriefRound => round !== null)
    : [];
  return {
    taskId: row.task_id,
    userId: row.user_id,
    teamId: row.team_id,
    prompt: row.prompt,
    modelId: row.model_id,
    deliverable: row.deliverable,
    status: row.status,
    rounds,
    summary: row.summary,
    brand: storedBrand(row.brand, row.team_id),
    submissionContext: isPlainObject(row.submission_context) ? row.submission_context : null,
    outcome: row.outcome,
    buildMessageId: row.build_message_id,
    plannerError: row.planner_error,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    // The row's own version, at the resolution the database keeps: Postgres
    // stores microseconds and a Date keeps milliseconds, so two writes inside
    // the same millisecond would be indistinguishable. The version is read as
    // text for that reason, and in UTC because a connection's time zone is not
    // the database's: a route that sets a viewer's zone leaves it on the
    // pooled connection, and the same row would then read as two versions.
    updatedAt: row.updated_at_version,
  };
}
