/**
 * Admin's view of what the planner asked (#4878): the breakdown by persona and
 * category, and the recent plans with their questions, which were answered,
 * and whether the person built. Read-only; Admin only (the route checks it).
 */

import type { BriefAnswer, RecentPlanResult } from "@/shared/types/brief-plan.ts";
import { PLANNER_CATEGORIES } from "../domain/personas.ts";
import { storedRound } from "../infra/brief-plan-codec.ts";
import {
  type PlannerBreakdownRow,
  type PlannerReviewQueryable,
  type RecentPlanRow,
  readPlannerBreakdownRows,
  readRecentPlanRows,
} from "../infra/planner-review-repository.ts";

export interface PlannerBreakdown {
  persona: string | null;
  category: string | null;
  /** The category's display label; null for no category (or one this build does not know). */
  categoryLabel: string | null;
  plans: number;
  /** Questions asked per plan, rounded to one decimal; null with no plan. */
  avgQuestions: number | null;
  /** Plans by questions asked: none, 1–3, 4–6, 7 or more. */
  asked: [number, number, number, number];
  /** Straight to build over the plans. */
  straightRate: number | null;
  /** Skipped over the plans the person built or skipped. */
  skipRate: number | null;
  medianFirstQuestionMs: number | null;
}

export interface RecentPlanQuestion {
  round: number;
  topic: string;
  header: string;
  text: string;
  answered: boolean;
}

export interface RecentPlan {
  taskId: string;
  createdAt: string;
  request: string | null;
  requestTruncated: boolean;
  persona: string | null;
  category: string | null;
  categoryLabel: string | null;
  taskType: string | null;
  result: RecentPlanResult;
  questions: RecentPlanQuestion[];
}

export interface PlannerReview {
  breakdown: PlannerBreakdown[];
  recentPlans: RecentPlan[];
}

function rate(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 1000) / 1000 : null;
}

function categoryLabel(id: string | null): string | null {
  return PLANNER_CATEGORIES.find((category) => category.id === id)?.label ?? null;
}

export function toBreakdown(row: PlannerBreakdownRow): PlannerBreakdown {
  return {
    persona: row.persona,
    category: row.category,
    categoryLabel: categoryLabel(row.category),
    plans: row.plans,
    avgQuestions: row.avgQuestions === null ? null : Math.round(row.avgQuestions * 10) / 10,
    asked: row.asked,
    straightRate: rate(row.straight, row.plans),
    skipRate: rate(row.skips, row.builds + row.skips),
    medianFirstQuestionMs: row.medianFirstQuestionMs === null ? null : Math.round(row.medianFirstQuestionMs),
  };
}

function isAnswered(answer: BriefAnswer | null | undefined): boolean {
  return Boolean(answer && ((answer.optionIds?.length ?? 0) > 0 || answer.text?.trim()));
}

function resultOf(row: RecentPlanRow): RecentPlanResult {
  if (row.planOutcome === "build") return "built";
  if (row.planOutcome === "skip") return "skipped";
  if (row.outcome === "complete") return "straight";
  if (row.outcome === "failed") return "failed";
  return "open";
}

/** One recent plan as Admin reads it: the stored rounds parsed by the plan's own codec, a round it cannot read left out. */
export function toRecentPlan(row: RecentPlanRow): RecentPlan {
  const rounds = Array.isArray(row.rounds) ? row.rounds.map(storedRound) : [];
  const questions = rounds.flatMap((round, index) =>
    round
      ? round.questions.map((question) => ({
          round: index + 1,
          topic: question.topic,
          header: question.header,
          text: question.text,
          answered: isAnswered(round.answers[question.id]),
        }))
      : [],
  );
  return {
    taskId: row.taskId,
    createdAt: row.createdAt,
    request: row.request,
    requestTruncated: row.requestTruncated,
    persona: row.persona,
    category: row.category,
    categoryLabel: categoryLabel(row.category),
    taskType: row.taskType,
    result: resultOf(row),
    questions,
  };
}

export async function readPlannerReview(
  pool: PlannerReviewQueryable,
  period: { from: string; to: string },
): Promise<PlannerReview> {
  const [breakdown, recent] = await Promise.all([
    readPlannerBreakdownRows(pool, period),
    readRecentPlanRows(pool, period),
  ]);
  return { breakdown: breakdown.map(toBreakdown), recentPlans: recent.map(toRecentPlan) };
}
