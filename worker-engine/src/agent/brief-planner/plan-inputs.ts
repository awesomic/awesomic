/**
 * What a planner round reads off a plan (#4715): the answers flattened for the
 * model, the topics already asked or answered, and what the person said about
 * their website. Pure, so the service's state machine stays about state.
 */

import { extractUrl } from "@/agent/brief-planner/brand-lookup.ts";
import type { BriefPlan, BriefQuestion, BriefRound, BriefSite } from "@/shared/types/brief-plan.ts";

export function flattenAnswers(rounds: BriefPlan["rounds"]): Array<{ header: string; answer: string }> {
  const flat: Array<{ header: string; answer: string }> = [];
  for (const round of rounds) {
    for (const question of round.questions) {
      const answer = round.answers[question.id];
      if (!answer) continue;
      const labels = (answer.optionIds ?? [])
        .map((id) => question.options.find((option) => option.id === id)?.label)
        .filter((label): label is string => typeof label === "string");
      const parts = [...labels];
      if (answer.text?.trim()) parts.push(answer.text.trim());
      flat.push({ header: question.header, answer: parts.join(", ") });
    }
  }
  return flat;
}

/**
 * Whether the client already named a site the website question would ask
 * about: their own, or one whose role they have yet to say. A site they only
 * like is not their website, so the question is still worth asking.
 */
export function namesOwnSite(sites: BriefSite[]): boolean {
  return sites.some((site) => site.intent === "own" || (site.intent === "unknown" && !site.chosen));
}

/**
 * Whether the website question was answered in any round — it is never asked
 * again — and whether that answer said the client has no website yet, so the
 * planner asks for the name and the vibe instead.
 */
export function websiteAnswers(rounds: BriefRound[]): { answered: boolean; none: boolean } {
  let answered = false;
  let none = false;
  for (const round of rounds) {
    for (const question of round.questions) {
      if (question.topic !== "website") continue;
      const answer = round.answers[question.id];
      // An answer with no words and no chip says nothing: the question is
      // still open, so neither "answered" nor "no website" is inferred.
      const text = answer?.text?.trim();
      if (!answer || (!text && (answer.optionIds?.length ?? 0) === 0)) continue;
      answered = true;
      if (text && !extractUrl(text)) none = true;
    }
  }
  return { answered, none };
}

/** The playbook topics the client answered in any round, so a must-ask topic is never treated as unknown. */
export function answeredTopics(rounds: BriefRound[]): string[] {
  const topics = new Set<string>();
  for (const round of rounds) {
    for (const question of round.questions) {
      const answer = round.answers[question.id];
      if (answer && ((answer.optionIds?.length ?? 0) > 0 || answer.text?.trim())) topics.add(question.topic);
    }
  }
  return [...topics];
}

/** Every topic asked in any round, answered or not: the follow-up never asks one again. */
export function askedTopics(rounds: BriefRound[]): string[] {
  return [...new Set(rounds.flatMap((round) => round.questions.map((question) => question.topic)))];
}

export function roundQuestions(questions: BriefQuestion[]): BriefQuestion[] {
  return questions.map((question) => ({
    id: question.id,
    topic: question.topic,
    header: question.header,
    text: question.text,
    kind: question.kind,
    options: question.options,
    allowOther: question.allowOther,
    ...(question.hints ? { hints: question.hints } : {}),
    ...(question.layer ? { layer: question.layer } : {}),
  }));
}
