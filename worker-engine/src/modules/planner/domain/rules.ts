/**
 * The planner's rules, in code (#4715, #4876). The prompt asks the model for
 * the same things; these functions make them true whatever the model answers.
 *
 *   - no product limit per round: the prompt aims for what matters (usually 5–6
 *     questions in all). Code keeps only a safety bound of
 *     `MAX_QUESTIONS_PER_PLAN` that stops a runaway model, and at most 2 rounds
 *     (the second only when an answer opened a new gap);
 *   - the client basics first (name, website, about the business), then what
 *     the deliverable must have, then what would only sharpen it;
 *   - a choice has 2–5 options, the recommended one first, plus a free answer;
 *     the name card offers "No name yet", a website card a typed address, and
 *     the about-the-business card a text box with hint prompts;
 *   - never ask what the request (or an earlier answer) already answers, and
 *     never ask a topic twice;
 *   - a complete request, or one with nothing left to ask, goes straight to build.
 *
 * Pure: no I/O, no clock.
 */

import { NO_NAME_OPTION, PICK_FOR_ME_LABEL, parsePickedPalette } from "@/shared/types/brief-plan.ts";
import {
  BASE_TOPIC_IDS,
  CLIENT_BASICS,
  type PlannerCatalog,
  type PlannerQuestionKind,
  topicHints,
  topicKind,
  topicMarkers,
} from "./catalog.ts";
import type { PlannerLayer } from "./decision.ts";

/**
 * A safety bound, not a product limit: it only stops a runaway model. The
 * prompt aims for usually 5–6 questions in all; a plan never asks more than
 * this many, across its rounds.
 */
export const MAX_QUESTIONS_PER_PLAN = 12;
/**
 * The first message's round and one follow-up when an answer opened a new
 * gap. The basics and the must-asks are all asked in round 1, so a second
 * follow-up would only ask what the first could have.
 */
export const MAX_PLAN_ROUNDS = 2;
export const MAX_HINTS_PER_QUESTION = 6;
export const MIN_OPTIONS_PER_QUESTION = 2;
export const MAX_OPTIONS_PER_QUESTION = 5;
export const MAX_OPTION_LABEL_CHARS = 80;

/** The free answer is always there: an "Other" chip would only repeat it and take a slot. */
const FREE_ANSWER_LABELS = new Set(["other", "other:", "something else", "none of these", "other (please specify)"]);

/** A question as the model proposed it, already parsed at the model boundary. */
export interface CandidateQuestion {
  topic: string;
  header: string;
  text: string;
  options: string[];
  /** The index of the recommended option in `options`. */
  recommended: number;
}

export interface PlanQuestion {
  id: string;
  topic: string;
  header: string;
  text: string;
  kind: PlannerQuestionKind;
  /**
   * A choice: 2–5 options, the recommended one first. The name: "No name yet".
   * A website: the model's options when it gave two or more, else none. An
   * open text: none. A free answer is always allowed.
   */
  options: Array<{ id: string; label: string }>;
  /** An open text's hint prompts; empty on every other kind. */
  hints: string[];
  layer: PlannerLayer;
}

/** What the code knows before it reads the model's questions. */
export interface QuestionContext {
  catalog: PlannerCatalog;
  /** The person's own words. */
  words: string;
  /** The design task type's hint topics; empty when the request is not a design task type. */
  hintTopics: readonly string[];
  /** The hints the deliverable must have; the rest would only sharpen it. Empty or absent: no tiers. */
  mustAskTopics?: readonly string[];
  /** A remix asks only its own topics; any other request never asks a remix-only topic. */
  remix: boolean;
  /** Topics answered in an earlier round. */
  answeredTopics: readonly string[];
  /** Topics asked in an earlier round, answered or not: never asked twice. */
  askedTopics: readonly string[];
  /** The person named their site or the team has a brand: the website is known. */
  websiteKnown: boolean;
  /**
   * A brand is already known (the team's saved brand): its name is the
   * client's name. A URL alone is not: the lookup may find no name, so the
   * name card stays and the UI pre-fills it from the lookup once it lands.
   */
  brandKnown?: boolean;
  /**
   * The person answered the website card with "no website" (#4879): the website
   * is settled, but its colours are not, so the colours card stays askable.
   */
  noWebsite?: boolean;
  /** Client basics the task type never asks (`PlannerTaskType.skipBasics`). */
  skippedBasics?: readonly string[];
  /**
   * The request is a known design task type: only then are the client basics
   * asked. A cold email's copy or a question never gets them, whatever the
   * model proposes.
   */
  designTask?: boolean;
  /**
   * The model said the words do not describe this business (`business_described:
   * false`) yet did not ask about it: the rules add the about-the-business card,
   * and a nice-to-have gives way so the round stays short.
   */
  businessUndescribed?: boolean;
}

/** The about-the-business card the rules add when the model judged the business undescribed but did not ask. */
export const ABOUT_BUSINESS_QUESTION: CandidateQuestion = {
  topic: "about_business",
  header: "About",
  text: "Tell us a bit more about it. The more we know, the more it'll feel like yours.",
  options: [],
  recommended: 0,
};

/**
 * The options a card offers: trimmed, without blanks or repeats, the
 * recommended one first, at most five. Null when fewer than two are left: a
 * "choice" with one option is not a choice, and the question is dropped.
 */
export function normalizeOptions(
  options: readonly string[],
  recommended: number,
  minOptions: number = MIN_OPTIONS_PER_QUESTION,
): string[] | null {
  const seen = new Set<string>();
  const cleaned: Array<{ label: string; index: number }> = [];
  options.forEach((raw, index) => {
    const label = raw.trim().replace(/\s+/g, " ").slice(0, MAX_OPTION_LABEL_CHARS).trim();
    const key = label.toLowerCase();
    if (!label || seen.has(key) || FREE_ANSWER_LABELS.has(key)) return;
    seen.add(key);
    cleaned.push({ label, index });
  });
  const pick = cleaned.findIndex((option) => option.index === recommended);
  if (pick > 0) cleaned.unshift(...cleaned.splice(pick, 1));
  const capped = cleaned.slice(0, MAX_OPTIONS_PER_QUESTION).map((option) => option.label);
  return capped.length >= minOptions ? capped : null;
}

/**
 * Whether the words already answer the topic. The markers are whole words,
 * not substrings: "claims" carries "aim" and must not answer the goal.
 */
export function wordsCoverTopic(catalog: PlannerCatalog, words: string, topicId: string, asHint = true): boolean {
  const lower = words.toLowerCase();
  return topicMarkers(catalog, topicId, asHint).some((marker) => containsPhrase(lower, marker.toLowerCase()));
}

function containsPhrase(text: string, phrase: string): boolean {
  if (!phrase) return false;
  const edge = (character: string) => character === "" || !/[\p{L}\p{N}]/u.test(character);
  for (let from = 0; ; ) {
    const at = text.indexOf(phrase, from);
    if (at === -1) return false;
    if (edge(text[at - 1] ?? "") && edge(text[at + phrase.length] ?? "")) return true;
    from = at + 1;
  }
}

/**
 * Whether a topic may be asked at all in this round: a remix asks only its own
 * topics; any other request asks the base topics and, for a design task type,
 * its hints. A topic the model invents, or another task type's, is dropped, so
 * a request with no design task type is asked base questions only and every
 * recorded layer is exact.
 */
function topicAllowed(context: QuestionContext, topic: string): boolean {
  if (context.remix) return context.hintTopics.includes(topic);
  if (CLIENT_BASICS.includes(topic)) return context.designTask === true && !context.skippedBasics?.includes(topic);
  if (context.catalog.remixOnlyTopics.includes(topic)) return false;
  return BASE_TOPIC_IDS.has(topic) || context.hintTopics.includes(topic);
}

/** Whether the request, an earlier round, the brand or the site already settle the topic. */
export function topicKnown(context: QuestionContext, topic: string): boolean {
  if (context.answeredTopics.includes(topic) || context.askedTopics.includes(topic)) return true;
  if ((topic === "website" || topic === "brand") && context.websiteKnown) return true;
  // A brand, or a website the person gave, gives the colours (#4879). An answered
  // website card that said "no website" does not: that is who "Pick for me" is for.
  if (topic === "colors" && (context.brandKnown === true || (context.websiteKnown && context.noWebsite !== true))) {
    return true;
  }
  if (topic === "name" && context.brandKnown === true) return true;
  return wordsCoverTopic(context.catalog, context.words, topic, context.hintTopics.includes(topic));
}

/** The layer a question came from: the design task type's hints, or the base layer. */
export function layerOf(context: QuestionContext, topic: string): PlannerLayer {
  if (CLIENT_BASICS.includes(topic)) return "base";
  return context.hintTopics.includes(topic) && !BASE_TOPIC_IDS.has(topic) ? "task_type" : "base";
}

/** Option labels as ids a, b, c…: ids are the code's own, so a reply cannot collide two options. */
function lettered(labels: readonly string[]): Array<{ id: string; label: string }> {
  return labels.map((label, index) => ({ id: String.fromCharCode(97 + index), label }));
}

/**
 * An open text's hint prompts: trimmed, one line, no blanks or repeats, at
 * most `MAX_HINTS_PER_QUESTION`. Unlike options, a single hint is kept and
 * nothing is dropped as a free-answer label: a hint is not a choice.
 */
export function normalizeHints(hints: readonly string[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const raw of hints) {
    const hint = raw.trim().replace(/\s+/g, " ").slice(0, MAX_OPTION_LABEL_CHARS).trim();
    const key = hint.toLowerCase();
    if (!hint || seen.has(key)) continue;
    seen.add(key);
    kept.push(hint);
  }
  return kept.slice(0, MAX_HINTS_PER_QUESTION);
}

/** An open text's hints: the model's own (about an idea or an occasion) when it wrote any, else the topic's. */
function hintsFor(topic: string, proposed: readonly string[]): string[] {
  const own = normalizeHints(proposed);
  return own.length > 0 ? own : normalizeHints(topicHints(topic));
}

/**
 * The studio's palette (#4879), at most once and only where it belongs: on the
 * colours card, the first "Pick for me" option that parses into colours
 * (`parsePickedPalette`) moves to the front and becomes the recommendation (the
 * recommendation is the first option on the wire, and the brief and the card
 * read a palette from the first option alone); a later one, or one with no
 * colours that parse, is dropped. On any other card a "Pick for me" option is dropped.
 * A card with no palette keeps the model's recommendation.
 */
function fitPickForMe(topic: string, options: readonly string[], recommended: number): [string[], number] {
  const prefix = `${PICK_FOR_ME_LABEL}:`;
  const offered = options.map((option, index) => ({ option: option.trim(), index }));
  const others = offered.filter((entry) => !entry.option.startsWith(prefix));
  const palette =
    topic === "colors"
      ? offered.find((entry) => entry.option.startsWith(prefix) && parsePickedPalette(entry.option).length > 0)
      : undefined;
  if (palette) {
    const rest = others.map((entry) => entry.option);
    return [[palette.option, ...rest], 0];
  }
  const pick = others.findIndex((entry) => entry.index === recommended);
  return [others.map((entry) => entry.option), Math.max(0, pick)];
}

/** What a card offers, by its kind; null when a choice is left with fewer than two options. */
function shapeQuestion(
  candidate: CandidateQuestion,
  kind: PlannerQuestionKind,
): Pick<PlanQuestion, "options" | "hints"> | null {
  if (kind === "text") return { options: candidate.topic === "name" ? [{ ...NO_NAME_OPTION }] : [], hints: [] };
  if (kind === "open_text") return { options: [], hints: hintsFor(candidate.topic, candidate.options) };
  const [fitted, recommended] = fitPickForMe(candidate.topic, candidate.options, candidate.recommended);
  // A colours card whose palette stands alone is still a choice: the card always takes the person's own words.
  const paletteOnly =
    candidate.topic === "colors" && fitted.length === 1 && parsePickedPalette(fitted[0] ?? "").length > 0;
  const options = normalizeOptions(fitted, recommended, paletteOnly ? 1 : MIN_OPTIONS_PER_QUESTION);
  // A website or reference card takes a typed address: it needs no options to be asked.
  if (kind === "url") return { options: lettered(options ?? []), hints: [] };
  return options ? { options: lettered(options), hints: [] } : null;
}

/**
 * The model's questions after the rules: allowed, not yet known, one per
 * topic, valid options, in the order basics → must-ask → the rest, and never
 * past the plan's safety bound. Ids are the code's own, so a reply cannot
 * collide two questions.
 */
export function applyQuestionRules(candidates: readonly CandidateQuestion[], context: QuestionContext): PlanQuestion[] {
  const topics = new Set<string>();
  const kept: Array<Omit<PlanQuestion, "id">> = [];
  // The model's own verdict, made consistent: a business it says is undescribed is asked about.
  const added =
    context.businessUndescribed === true &&
    !candidates.some((candidate) => candidate.topic === ABOUT_BUSINESS_QUESTION.topic);
  for (const candidate of added ? [...candidates, ABOUT_BUSINESS_QUESTION] : candidates) {
    if (topics.has(candidate.topic)) continue;
    if (!topicAllowed(context, candidate.topic) || topicKnown(context, candidate.topic)) continue;
    const kind = topicKind(context.catalog, candidate.topic);
    const shaped = shapeQuestion(candidate, kind);
    if (!shaped) continue;
    topics.add(candidate.topic);
    kept.push({
      topic: candidate.topic,
      header: candidate.header,
      text: candidate.text,
      kind,
      ...shaped,
      layer: layerOf(context, candidate.topic),
    });
  }
  const room = Math.max(0, MAX_QUESTIONS_PER_PLAN - context.askedTopics.length);
  const mustAsk = context.mustAskTopics ?? [];
  let ordered = orderRound(kept, mustAsk);
  if (added && topics.has(ABOUT_BUSINESS_QUESTION.topic)) {
    // The added card takes the place of the last nice-to-have, never a basic or a must-ask.
    const last = ordered.findLastIndex(
      (question) => !CLIENT_BASICS.includes(question.topic) && !mustAsk.includes(question.topic),
    );
    if (last >= 0) ordered = ordered.filter((_, index) => index !== last);
  }
  return ordered.slice(0, room).map((question, index) => ({ id: `q${index + 1}`, ...question }));
}

/**
 * The order a round is asked in, whatever order the model used: the client
 * basics first (in `CLIENT_BASICS` order), then what the deliverable must
 * have, then what would only sharpen it. Within the last two tiers the
 * model's own order stands (a stable sort).
 */
export function orderRound<T extends { topic: string }>(kept: readonly T[], mustAskTopics: readonly string[]): T[] {
  const rank = (topic: string): number => {
    const basic = CLIENT_BASICS.indexOf(topic);
    if (basic >= 0) return basic;
    return CLIENT_BASICS.length + (mustAskTopics.includes(topic) ? 0 : 1);
  };
  return [...kept].sort((a, b) => rank(a.topic) - rank(b.topic));
}

/**
 * Whether the round asks or goes on to build. A reply that says the request
 * is complete goes straight to build even if it also listed questions: the
 * model's own verdict that nothing is missing wins over a stray question.
 */
export function roundAsks(complete: boolean, questions: readonly PlanQuestion[]): boolean {
  return !complete && questions.length > 0;
}

const MAX_SUMMARY_CHARS = 600;

/** The summary of a plan the model could not summarize: the request itself. */
export function summaryFromPrompt(prompt: string): string {
  const text = prompt.trim().replace(/\s+/g, " ");
  return text.length > MAX_SUMMARY_CHARS ? `${text.slice(0, MAX_SUMMARY_CHARS - 1)}…` : text;
}
