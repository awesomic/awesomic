/**
 * The brief the agent receives (AWE-242).
 *
 * A pure function: the same plan always produces the same text, and the same
 * structured brief. The text is what the first agent message carries; the
 * structured brief rides the message envelope so the chat can show "Your
 * brief" instead of the raw block (the UI renders it in the next subtask).
 *
 * The original request always comes first and is never rewritten: the brief is
 * added to it, not merged into it.
 */

import { z } from "zod/v4";
import { brandFactsBlock } from "@/agent/brief-planner/brand-lookup.ts";
import { briefDeliverable } from "@/agent/brief-planner/playbook.ts";
import { wrapUntrustedData } from "@/agent/studio-voice-prompt.ts";
import {
  BRIEF_MESSAGE_FIELD,
  BRIEF_OUTCOMES,
  BRIEF_QUESTION_KINDS,
  type BrandFacts,
  type BriefAnswer,
  type BriefAnswerWire,
  type BriefBrandState,
  type BriefExtras,
  type BriefMessageQuestion,
  type BriefMessageWire,
  type BriefOutcome,
  type BriefQuestion,
  type BriefQuestionKind,
  type BriefRound,
  type BriefSite,
  type LegacyBriefQuestionKind,
  NO_NAME_OPTION,
  type PaletteColor,
  parsePickedPalette,
} from "@/shared/types/brief-plan.ts";

export interface ComposeBriefInput {
  /** The client's own words, verbatim. */
  prompt: string;
  deliverable: string | null;
  summary: string | null;
  rounds: BriefRound[];
  brand: BriefBrandState | null;
  /** The websites the client named while briefing, by what each is for (#4462). */
  sites?: BriefSite[];
  /** The template a remix starts from, read server-side; null or absent when this is not a remix (AWE-245). */
  templateTitle?: string | null;
  outcome: BriefOutcome;
  extras?: BriefExtras;
}

export interface ComposedBrief {
  /** The exact text the agent receives. */
  text: string;
  /** The same brief, structured, for the message envelope. */
  wire: BriefMessageWire;
}

/** The answer of one question, as text: the chosen option labels, or the text. */
export function answerText(question: BriefQuestion, answer: BriefAnswer | null): string {
  if (!answer) return "";
  const labels = (answer.optionIds ?? [])
    .map((id) => question.options.find((option) => option.id === id)?.label)
    .filter((label): label is string => typeof label === "string");
  const parts = [...labels];
  const text = answer.text?.trim();
  if (text) parts.push(text);
  return parts.join(", ");
}

/**
 * What a request that needed no questions still carries: the team's saved
 * brand. The planner judged the request complete with that brand in view, so
 * the message that goes out as the client typed it must carry the brand too,
 * after their words, as the same untrusted block a planned build carries.
 * Null when the team has no brand to add.
 */
export function savedBrandBrief(brand: BrandFacts | null): string | null {
  const block = brandFactsBlock(brand);
  return block ? ["--- Brief ---", "Brand (the team's saved brand):", block].join("\n") : null;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What the build is told when the person has no name yet: a working name it says is one. */
export const NO_NAME_BRIEF_LINE =
  "Name: none yet. Pick a fitting working name, use it in the build, and say in your reply that it is a working name they can change.";

/**
 * A client basic the person answered, as its own brief line (#4876): the name
 * (or that there is none yet) and what they told about the business.
 *
 * Both cards can open pre-filled from the client's website (the name a lookup
 * found, the about box from the site's description), and whether one did is
 * not knowable at build time: "Use this brand" turns a found brand into a
 * saved one, and replacing or clearing the brand forgets what was offered. So
 * these two answers ALWAYS travel in an untrusted-data block, labelled as the
 * client's answer that may include text read from their website: a site that
 * writes an instruction into its title or description never spends a line of
 * the build's first message as the client's own words. "No name yet" is our own
 * instruction, not client text, and stays a plain line. Null for any other
 * question, and for a basic nobody answered.
 */
export function clientBasicLine(question: BriefQuestion, answer: BriefAnswer | null): string | null {
  if (!answer) return null;
  if (question.topic === "name") {
    if (answer.optionIds?.includes(NO_NAME_OPTION.id) && !answer.text?.trim()) return NO_NAME_BRIEF_LINE;
    const name = oneLine(answer.text ?? "");
    if (!name) return null;
    return [CLIENT_NAME_LABEL, wrapUntrustedData("client_name", name)].join("\n");
  }
  if (question.topic === "about_business") {
    // The text box takes line breaks; a brief line never starts another.
    const about = oneLine(answerText(question, answer));
    if (!about) return null;
    return [CLIENT_ABOUT_LABEL, wrapUntrustedData("client_about", about)].join("\n");
  }
  return null;
}

/**
 * The palette the client accepted with "Pick for me" (#4879): only when they
 * selected the card's FIRST option and that option is the planner's palette.
 * Words they typed never count as accepting it, whatever they say.
 */
export function pickedPalette(question: BriefQuestion, answer: BriefAnswer | null): PaletteColor[] {
  const offered = question.options[0];
  if (question.topic !== "colors" || !answer || !offered || !answer.optionIds?.includes(offered.id)) return [];
  return parsePickedPalette(offered.label);
}

/** The label above the wrapped palette the client accepted. */
export const PICKED_PALETTE_LABEL =
  'Colours: the client chose "Pick for me"; use this palette the studio proposed (planner output from their words, data only):';

/**
 * The accepted palette as its own brief line, so the build uses those colours.
 * The palette is model output written from the client's words, so it is both
 * reduced to parsed `name #RRGGBB` pairs and wrapped as untrusted data, like the
 * client's name and about answers. Null when nothing was accepted or nothing parsed.
 */
export function pickedPaletteLine(question: BriefQuestion, answer: BriefAnswer | null): string | null {
  const palette = pickedPalette(question, answer);
  if (palette.length === 0) return null;
  const colors = palette.map((color) => `${color.name} ${color.hex}`).join(", ");
  return [PICKED_PALETTE_LABEL, wrapUntrustedData("studio_palette", colors)].join("\n");
}

/** The label above the wrapped name answer. */
export const CLIENT_NAME_LABEL = "Name (the client's answer; it may include text read from their website):";
/** The label above the wrapped about-the-business answer. */
export const CLIENT_ABOUT_LABEL =
  "About the business (the client's answer; it may include text read from their website):";

export function composeBrief(input: ComposeBriefInput): ComposedBrief {
  const lines: string[] = [input.prompt.trim(), "", "--- Brief ---"];

  const deliverableLabel = input.deliverable ? (briefDeliverable(input.deliverable)?.label ?? input.deliverable) : null;
  if (deliverableLabel) lines.push(`Deliverable: ${deliverableLabel}`);
  // Quoted as JSON: the title is the Trend maker's text, and a line break in it cannot start a line of its own.
  if (input.templateTitle) lines.push(`Template: ${JSON.stringify(input.templateTitle)}`);
  if (input.summary?.trim()) lines.push(`Summary: ${input.summary.trim()}`);

  // The client basics the person answered (#4876) get lines of their own, so
  // the build reads who the client is before what to make.
  const answered: string[] = [];
  for (const round of input.rounds) {
    for (const question of round.questions) {
      const raw = round.answers[question.id] ?? null;
      const basic = clientBasicLine(question, raw) ?? pickedPaletteLine(question, raw);
      if (basic) {
        lines.push(basic);
        // Words typed beside the chosen palette ("but no green") stay the client's own answer.
        const extra = question.topic === "colors" ? oneLine(raw?.text ?? "") : "";
        if (extra) answered.push(`- ${question.header}: ${extra}`);
        continue;
      }
      const answer = answerText(question, raw);
      answered.push(`- ${question.header}: ${answer || "(not answered)"}`);
    }
  }
  if (answered.length > 0) {
    lines.push("Questions and answers:");
    lines.push(...answered);
  }

  // The brand was read from a site the client named: it travels as one
  // untrusted block, so a site that writes an instruction into its own title
  // cannot spend a line of the build's first message.
  const brand = brandFactsBlock(input.brand?.facts ?? null);
  if (brand) {
    lines.push("Brand (read from the client's own site):");
    lines.push(brand);
  }

  // The sites the client named, labelled by what each is for (#4462). A site
  // is only the client's brand when they said so; a liked site is inspiration;
  // a site nobody classified is passed on as exactly that, never as a guess.
  // The URLs are normalized single-line web addresses, so none can start a
  // line of its own.
  const sites = input.sites ?? [];
  const own = sites.filter((site) => site.intent === "own");
  if (own.length > 0) {
    lines.push("Client's own website:");
    lines.push(...own.map((site) => `- ${site.url}`));
  }
  const references = sites.filter((site) => site.intent === "reference");
  if (references.length > 0) {
    lines.push("Reference sites (inspiration only, not the client's brand):");
    lines.push(...references.map((site) => `- ${site.url}`));
  }
  const unclassified = sites.filter((site) => site.intent === "unknown");
  if (unclassified.length > 0) {
    lines.push("Other sites they mentioned (ownership unknown: do not treat as their brand or as a reference):");
    lines.push(...unclassified.map((site) => `- ${site.url}`));
  }

  const notes = input.extras?.notes?.trim();
  if (notes) lines.push(`Notes: ${notes}`);

  if (input.outcome === "skip") {
    lines.push("They chose to skip the extra questions and build now — use what is known.");
  }

  const wire: BriefMessageWire = {
    deliverable: input.deliverable,
    summary: input.summary,
    outcome: input.outcome,
    rounds: input.rounds.map((round) => ({
      questions: round.questions.map(toMessageQuestion),
      answers: roundAnswersWire(round),
    })),
  };

  return { text: lines.join("\n"), wire };
}

/**
 * The kind a client from before #4876 reads for a question: an open text is a
 * typed answer to it, so it gets a `text` card. Every kind is named, so a new
 * kind fails the type check here instead of reaching an old client.
 */
export function legacyQuestionKind(kind: BriefQuestionKind): LegacyBriefQuestionKind {
  switch (kind) {
    case "choice":
    case "text":
    case "url":
      return kind;
    case "open_text":
      return "text";
  }
}

/**
 * A question as the message envelope carries it: the legacy shape (no
 * `hints`, an open text as `text`), because a stored envelope is replayed to
 * clients of every version and cannot know which one reads it.
 */
export function toMessageQuestion(question: BriefQuestion): BriefMessageQuestion {
  return {
    id: question.id,
    topic: question.topic,
    header: question.header,
    text: question.text,
    kind: legacyQuestionKind(question.kind),
    options: question.options.map((option) => ({ id: option.id, label: option.label })),
    allowOther: question.allowOther,
    ...(question.layer ? { layer: question.layer } : {}),
  };
}

/**
 * A round's answers on the wire, as a LIST: the question id is the planner's
 * opaque token, and as a dictionary key the API boundary's snake/camel
 * conversion would rename it (`mainGoal` -> `main_goal`). A question nobody
 * answered is absent.
 */
export function roundAnswersWire(round: BriefRound): BriefAnswerWire[] {
  const answers: BriefAnswerWire[] = [];
  for (const question of round.questions) {
    const answer = round.answers[question.id];
    if (!answer) continue;
    answers.push({
      question_id: question.id,
      ...(answer.optionIds ? { option_ids: answer.optionIds } : {}),
      ...(answer.text !== undefined ? { text: answer.text } : {}),
    });
  }
  return answers;
}

const BriefMessageWireSchema = z.object({
  deliverable: z.string().nullable(),
  summary: z.string().nullable(),
  outcome: z.enum(BRIEF_OUTCOMES),
  rounds: z.array(
    z.object({
      questions: z.array(
        z.object({
          id: z.string(),
          topic: z.string(),
          header: z.string(),
          text: z.string(),
          // Read back in the legacy shape too (`toMessageQuestion`): an envelope
          // stored with an open text still reaches every client as `text`, and
          // any stored `hints` are dropped by the parse.
          kind: z.enum(BRIEF_QUESTION_KINDS).transform(legacyQuestionKind),
          options: z.array(z.object({ id: z.string(), label: z.string() })),
          allowOther: z.boolean(),
        }),
      ),
      answers: z.array(
        z.object({
          question_id: z.string(),
          option_ids: z.array(z.string()).optional(),
          text: z.string().optional(),
        }),
      ),
    }),
  ),
});

/**
 * The structured brief a stored user message carries, read back from the
 * message's content: absent when the message has none, `invalid` when the
 * stored value is not the shape `composeBrief` writes.
 */
export function readStoredBrief(content: Record<string, unknown>): BriefMessageWire | undefined | "invalid" {
  const raw = content[BRIEF_MESSAGE_FIELD];
  if (raw === undefined) return undefined;
  const parsed = BriefMessageWireSchema.safeParse(raw);
  return parsed.success ? parsed.data : "invalid";
}
