import type { BriefAnswer, BriefPlan, BriefQuestion, BriefSite, PlannerDecision } from "@/api/brief-planner";
import { pickedPalette } from "./brand";

/** Pure reads of the server's plan (AWE-243), so the components stay thin. */

/** The round on screen: the last one the planner asked. */
export function currentRound(plan: BriefPlan): BriefPlan["rounds"][number] | null {
  return plan.rounds[plan.rounds.length - 1] ?? null;
}

/**
 * The composer stays closed while a build is on its way (an ordinary message
 * would race it) and while the plan is loading, when a plan that exists still
 * looks like none. While the brief is planning or ready the composer is open,
 * but it answers the brief instead of sending a turn (`briefTakesComposer`).
 * A failed load does not close it: the server's build refuses a task that
 * already has a message, so a normal send is safe.
 */
export function briefHoldsComposer({ plan, loading }: { plan: BriefPlan | null; loading: boolean }): boolean {
  return loading || plan?.status === "building";
}

/**
 * While a brief is open — planning or ready — the composer takes a note for
 * the build (#4468), never an ordinary agent turn: the brief holds the task's
 * first message, and a turn sent beside it would make the later build refuse.
 * While a round is open the question card stands in its place (#4710); once
 * the person skips the questions the composer is back, and still only notes.
 */
export function briefTakesComposer(plan: BriefPlan | null): boolean {
  // The talent's read-only copy never holds the composer: the talent prompts the Agent here.
  if (plan?.readOnly) return false;
  return plan?.status === "planning" || plan?.status === "ready";
}

export function hasAnswer(selection: BriefSelection | undefined): boolean {
  return Boolean(selection && ((selection.optionIds?.length ?? 0) > 0 || selection.text?.trim()));
}

/**
 * The sites whose role nobody settled (#4462): each asks "Is this your brand's
 * website or a reference?" inline. Two own-site candidates are both here, so
 * the client picks which one is theirs; nothing is guessed. Only while the
 * brief can still change.
 */
export function unresolvedSites(plan: BriefPlan): BriefSite[] {
  if (plan.status !== "planning" && plan.status !== "ready") return [];
  return (plan.brand?.sites ?? []).filter((site) => site.intent === "unknown" && !site.chosen);
}

/**
 * The client's own site the team's saved brand outranks (#4462): the saved
 * brand stays active and the site is kept as context, so the card says so
 * instead of silently ignoring it. Null when there is no such site.
 */
export function ownSiteBehindSavedBrand(plan: BriefPlan): string | null {
  if (plan.brand?.status !== "saved") return null;
  return plan.brand.sites?.find((site) => site.intent === "own")?.url ?? null;
}

/** The address as the client reads it: no scheme, no trailing slash. */
export function siteLabel(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
}

/**
 * What the site the brand was read from says about the business (#4876): the
 * about-the-business card starts from it and asks "Anything to add?". Null
 * when no brand was found or saved, or it says nothing about itself.
 */
export function siteSummary(plan: BriefPlan): string | null {
  if (plan.brand?.status !== "found" && plan.brand?.status !== "saved") return null;
  return plan.brand.facts?.tagline?.trim() || null;
}

/**
 * The name the brand lookup read from the client's site (#4876): the name card
 * starts from it so the person only confirms. Only a lookup's brand (`found`):
 * a team's saved brand already gives the name and the card is never asked.
 * Null while looking, or when the site gave nothing.
 */
export function siteName(plan: BriefPlan): string | null {
  if (plan.brand?.status !== "found") return null;
  return plan.brand.facts?.name?.trim() || null;
}

/** The brief holds the task's first turn: planning, ready, or a build on its way. */
export function briefHoldsTurn(plan: BriefPlan | null): boolean {
  if (plan?.readOnly) return false;
  return plan?.status === "planning" || plan?.status === "ready" || plan?.status === "building";
}

/** What the person picked on a card, before it is sent. */
export interface BriefSelection {
  optionIds?: string[];
  text?: string;
}

/** The round's answers as the server wants them. A card nobody answered is left out. */
export function buildRoundAnswers(
  questions: ReadonlyArray<BriefQuestion>,
  selections: Record<string, BriefSelection | undefined>,
): BriefAnswer[] {
  const answers: BriefAnswer[] = [];
  for (const question of questions) {
    const selection = selections[question.id];
    if (!selection) continue;
    const answer: BriefAnswer = { questionId: question.id };
    if (selection.optionIds && selection.optionIds.length > 0) answer.optionIds = selection.optionIds;
    const text = selection.text?.trim();
    if (text) answer.text = text;
    // A chip toggled off leaves nothing: an empty answer would close the question unanswered.
    if (!answer.optionIds && !answer.text) continue;
    answers.push(answer);
  }
  return answers;
}

/** One read-only line of the brief; `colors` are the swatches of a palette the person picked. */
export interface BriefLine {
  key: string;
  header: string;
  answer: string;
  colors?: string[];
}

/** How a chosen "Pick for me" palette reads in the brief: the studio's pick and its colours' names. */
export const STUDIO_PICK_LABEL = "Studio's pick";

/**
 * The palette a colours answer accepted (#4879): only when the person selected
 * the card's first option and it is the planner's palette; typed words never count.
 */
function pickedFromAnswer(question: BriefQuestion, answer: BriefAnswer) {
  const offered = question.options[0];
  if (question.topic !== "colors" || !offered || !answer.optionIds?.includes(offered.id)) return [];
  return pickedPalette(offered.label);
}

/** The brief as read-only lines, one per answered question — from the plan or from the built message. */
export function briefLines(rounds: ReadonlyArray<{ questions: BriefQuestion[]; answers: BriefAnswer[] }>): BriefLine[] {
  const lines: BriefLine[] = [];
  for (const [roundIndex, round] of rounds.entries()) {
    for (const question of round.questions) {
      const answer = round.answers.find((candidate) => candidate.questionId === question.id);
      if (!answer) continue;
      const palette = pickedFromAnswer(question, answer);
      const offeredId = palette.length > 0 ? question.options[0]?.id : undefined;
      const parts = (answer.optionIds ?? [])
        .filter((id) => id !== offeredId)
        .map((id) => question.options.find((option) => option.id === id)?.label)
        .filter((label): label is string => typeof label === "string");
      // A picked palette reads as the studio's pick and its colours' names, never the raw option label.
      if (palette.length > 0) parts.unshift(`${STUDIO_PICK_LABEL}: ${palette.map((color) => color.name).join(", ")}`);
      const text = answer.text?.trim();
      if (text) parts.push(text);
      if (parts.length === 0) continue;
      // A topic can be asked again in a later round: the header alone is not a unique key.
      lines.push({
        key: `${roundIndex}:${question.id}`,
        header: question.header,
        answer: parts.join(", "),
        ...(palette.length > 0 ? { colors: palette.map((color) => color.hex) } : {}),
      });
    }
  }
  return lines;
}

/** The planner's opening line on a remix: it names the template (AWE-245). Null for any other plan. */
export function remixOpeningLine(plan: BriefPlan): string | null {
  const title = plan.templateTitle?.trim();
  return title ? `You're remixing ${title}` : null;
}

/** The one-line summary the ready bar shows. */
export function planSummary(plan: BriefPlan): string {
  const summary = plan.summary?.trim();
  if (summary) return summary;
  const lines = briefLines(plan.rounds);
  if (lines.length === 0) return plan.prompt.trim();
  return lines.map((line) => `${line.header}: ${line.answer}`).join(" · ");
}

/** The failure the plan carries (#4710): the plan then waits for Try again or Build from my request. */
export function plannerFailed(plan: BriefPlan | null): boolean {
  return plan?.status === "ready" && plan.plannerFailure != null;
}

/** One question the card asks, with the round it belongs to (1-based). */
export interface CardQuestion {
  round: number;
  question: BriefQuestion;
}

/** The card's key for one question: ids repeat across rounds, so the round is part of it. */
export function cardKey(item: CardQuestion): string {
  return `${item.round}:${item.question.id}`;
}

/**
 * What the card asks: the open round's questions while planning, or every
 * question asked so far when the person adjusts a Ready brief.
 */
export function cardQuestions(plan: BriefPlan, mode: "planning" | "adjust"): CardQuestion[] {
  if (mode === "planning") {
    const round = currentRound(plan);
    return round ? round.questions.map((question) => ({ round: plan.rounds.length, question })) : [];
  }
  return plan.rounds.flatMap((round, index) => round.questions.map((question) => ({ round: index + 1, question })));
}

/** The answers already saved on the plan, keyed for the card, so Adjust reopens them as they were. */
export function savedSelections(plan: BriefPlan): Record<string, BriefSelection> {
  const out: Record<string, BriefSelection> = {};
  plan.rounds.forEach((round, index) => {
    for (const answer of round.answers) {
      out[`${index + 1}:${answer.questionId}`] = {
        ...(answer.optionIds ? { optionIds: answer.optionIds } : {}),
        ...(answer.text ? { text: answer.text } : {}),
      };
    }
  });
  return out;
}

/** The card's answers for one round, as the server wants them. */
export function roundAnswersFromCard(
  items: ReadonlyArray<CardQuestion>,
  selections: Record<string, BriefSelection | undefined>,
  round: number,
): BriefAnswer[] {
  const questions = items.filter((item) => item.round === round);
  return buildRoundAnswers(
    questions.map((item) => item.question),
    Object.fromEntries(questions.map((item) => [item.question.id, selections[cardKey(item)]])),
  );
}

/** "Planned in 1.9s · 2 questions · Landing page": the planning line once the planner has decided. */
export function plannedLine(decision: PlannerDecision): {
  seconds: string;
  questions: string;
  taskType: string | null;
} {
  const seconds = `${(decision.latencyMs / 1000).toFixed(1)}s`;
  const count = decision.questionsAsked;
  return {
    seconds,
    questions: count === 0 ? "no questions" : `${count} question${count === 1 ? "" : "s"}`,
    taskType: decision.taskTypeLabel,
  };
}

/** The brief's facts: the deliverable, then each answered question. */
export function briefFacts(plan: BriefPlan): Array<{ key: string; label: string; value: string; colors?: string[] }> {
  const deliverable = plan.planner?.taskTypeLabel ?? null;
  return [
    ...(deliverable ? [{ key: "deliverable", label: "Deliverable", value: deliverable }] : []),
    ...briefLines(plan.rounds).map((line) => ({
      key: line.key,
      label: line.header,
      value: line.answer,
      ...(line.colors ? { colors: line.colors } : {}),
    })),
  ];
}

/** The composer's placeholder around the brief: a note for the build at Ready, changes once built. */
export function briefComposerPlaceholder(plan: BriefPlan | null, assigned: boolean): string | undefined {
  if (briefTakesComposer(plan)) return "Anything else before I start? (optional)";
  if (plan?.status === "built") return "Ask for changes…";
  return assigned ? "Ask the agent…" : undefined;
}
