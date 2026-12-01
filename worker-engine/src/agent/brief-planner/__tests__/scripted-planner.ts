/**
 * A planner for route and service tests: the real harness and its rules, with
 * a scripted model in place of Claude. The model proposes the questions a test
 * lists for each round; the harness decides what is actually asked. The ids
 * the harness assigns are mapped back to the test's own, so a test answers the
 * questions it wrote.
 */

import { type PlanRoundInput, planRound } from "@/agent/brief-planner/planner.ts";
import type { PlannerModel, PlanRoundResult } from "@/modules/planner/index.ts";
import type { BriefQuestion } from "@/shared/types/brief-plan.ts";

/** A choice needs two options; a scripted text or url question gets two plain ones. */
const FILLER_OPTIONS = ["Yes", "Not yet"];

function scriptedModel(questions: readonly BriefQuestion[]): PlannerModel {
  return {
    model: "scripted-planner",
    ask: async () => ({
      ok: true,
      usage: null,
      reply: {
        intent: "A landing page.",
        taskType: "landing_page",
        complete: questions.length === 0,
        plan: [],
        questions: questions.map((question) => ({
          topic: question.topic,
          header: question.header,
          text: question.text,
          options: question.options.length >= 2 ? question.options.map((option) => option.label) : [...FILLER_OPTIONS],
          recommended: 0,
        })),
      },
    }),
  };
}

function restoreIds(result: PlanRoundResult, source: readonly BriefQuestion[]): PlanRoundResult {
  const byTopic = new Map(source.map((question) => [question.topic, question]));
  const idOf = (topic: string, fallback: string) => byTopic.get(topic)?.id ?? fallback;
  return {
    ...result,
    questions: result.questions.map((question) => {
      const scripted = byTopic.get(question.topic);
      return {
        ...question,
        id: idOf(question.topic, question.id),
        options: question.options.map((option) => ({
          id: scripted?.options.find((candidate) => candidate.label === option.label)?.id ?? option.id,
          label: option.label,
        })),
      };
    }),
    record: {
      ...result.record,
      questions: result.record.questions.map((question) => ({ ...question, id: idOf(question.topic, question.id) })),
    },
  };
}

/** The `plan` dependency of the brief planner service, scripted per round. */
export function scriptedPlan(
  script: (input: PlanRoundInput) => readonly BriefQuestion[],
  onInput?: (input: PlanRoundInput) => void,
): (input: PlanRoundInput) => Promise<PlanRoundResult> {
  return async (input) => {
    onInput?.(input);
    const source = script(input);
    return restoreIds(await planRound(input, { model: scriptedModel(source) }), source);
  };
}
