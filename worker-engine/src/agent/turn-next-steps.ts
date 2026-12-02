/**
 * Next steps: the two or three short nudges under a result card ("Add pricing",
 * "Add my logo", "Brighter style"). Pure rules and the fast-model call live
 * here; `turn-next-steps-updater.ts` owns the database read/write.
 *
 * The model proposes; code decides. Everything it returns passes through
 * `normalizeNextSteps`, so the card never shows a chip that is too long, a
 * repeat of one the chat already showed, or more than three.
 */

import Anthropic from "@anthropic-ai/sdk";
import type { AnthropicLike } from "@/agent/title-generator.ts";
import { recordStudioProviderSpend } from "@/monitoring/studio-provider-spend.ts";
import { loadConfigSafe } from "@/shared/config.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import {
  MAX_NEXT_STEPS,
  NEXT_STEP_KINDS,
  NEXT_STEP_MAX_CHARS,
  NEXT_STEP_MAX_WORDS,
  type NextStep,
  type TurnResult,
} from "@/shared/types/turn-result.ts";

const MAX_OUTPUT_TOKENS = 200;
/** Reply and request text handed to the model; the start of each carries the intent. */
const MAX_PROMPT_TEXT_CHARS = 1_500;
const KEEP_GOING_SLOTS = 2;
const NEW_DIRECTION_SLOTS = 1;

const SYSTEM_PROMPT = [
  "You pick the next steps shown as small buttons under something an AI agent just made for a user (a website, slides, images).",
  "Look at what was actually built, and choose in this order for the two keep_going buttons:",
  "1. something the user asked for that is not done yet;",
  "2. a placeholder the agent had to use (logo, photos, prices, copy);",
  "3. a common part this kind of result is missing;",
  "4. the natural next asset (a logo leads to a social kit, a site leads to publishing).",
  "The one new_direction button proposes a clearly different style or approach from the one chosen.",
  "Never suggest something the result already has, and never repeat a button from the 'Already shown' list.",
  `Each button is an action the agent can finish in one run, at most ${NEXT_STEP_MAX_WORDS} words, no punctuation, no quotes.`,
  "Write in the language of the user's request.",
  'Answer with JSON only: {"next":[{"text":"Add pricing","kind":"keep_going"},{"text":"Add my logo","kind":"keep_going"},{"text":"Brighter style","kind":"new_direction"}]}',
].join(" ");

export interface NextStepsInput {
  result: TurnResult;
  /** The user's request that started the turn. */
  request: string;
  /** The agent's final reply. */
  reply: string;
  /** Every button this chat already showed under an earlier result. */
  alreadyShown: readonly string[];
}

/**
 * The buttons a model proposed, cleaned: trimmed, within the word and
 * character limits, no repeats (of each other or of `alreadyShown`, ignoring
 * case), at most two keep_going and one new_direction, and never more than
 * three in all. Anything else is dropped; an empty list means no buttons.
 */
export function normalizeNextSteps(raw: unknown, alreadyShown: readonly string[]): NextStep[] {
  const proposed = raw && typeof raw === "object" ? (raw as { next?: unknown }).next : null;
  if (!Array.isArray(proposed)) return [];
  const seen = new Set(alreadyShown.map(chipKey));
  const slots: Record<NextStep["kind"], number> = { keep_going: KEEP_GOING_SLOTS, new_direction: NEW_DIRECTION_SLOTS };
  const steps: NextStep[] = [];
  for (const item of proposed) {
    if (steps.length >= MAX_NEXT_STEPS) break;
    if (!item || typeof item !== "object") continue;
    const { text, kind } = item as { text?: unknown; kind?: unknown };
    if (typeof text !== "string" || typeof kind !== "string") continue;
    if (!(NEXT_STEP_KINDS as readonly string[]).includes(kind)) continue;
    const stepKind = kind as NextStep["kind"];
    const clean = cleanChip(text);
    if (!clean || slots[stepKind] === 0 || seen.has(chipKey(clean))) continue;
    slots[stepKind] -= 1;
    seen.add(chipKey(clean));
    steps.push({ text: clean, kind: stepKind });
  }
  // The dashed "new direction" chip closes the row, after the keep-going ones.
  return [...steps.filter((s) => s.kind === "keep_going"), ...steps.filter((s) => s.kind === "new_direction")];
}

function cleanChip(text: string): string | null {
  const clean = text
    .replace(/["'“”«»`*_#]/g, "")
    .replace(/[.,;:!?…]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!clean) return null;
  if (clean.split(" ").length > NEXT_STEP_MAX_WORDS) return null;
  if (Array.from(clean).length > NEXT_STEP_MAX_CHARS) return null;
  return clean;
}

function chipKey(text: string): string {
  return text.trim().toLowerCase();
}

function clip(text: string): string {
  const chars = Array.from(text.trim());
  return chars.length <= MAX_PROMPT_TEXT_CHARS ? chars.join("") : `${chars.slice(0, MAX_PROMPT_TEXT_CHARS).join("")}…`;
}

function describeResultForPrompt(result: TurnResult): string {
  const count = result.main.count ? `, ${result.main.count} in all` : "";
  return `kind: ${result.kind}${count}; main file: ${result.main.path}; other deliverables in the turn: ${result.extraFiles}`;
}

export interface GenerateNextStepsOptions {
  apiKey?: string;
  client?: AnthropicLike;
}

/** Ask the fast model for the buttons; an empty list when it offers nothing usable. */
export async function generateNextSteps(input: NextStepsInput, opts: GenerateNextStepsOptions): Promise<NextStep[]> {
  const client: AnthropicLike =
    opts.client ?? new Anthropic({ apiKey: opts.apiKey ?? serverProviderKey("anthropic") ?? "" });
  const model = loadConfigSafe().fastModel;
  if (!model) return [];
  const shown = input.alreadyShown.length > 0 ? input.alreadyShown.join("; ") : "(none)";
  const response = await client.messages.create({
    model,
    max_tokens: MAX_OUTPUT_TOKENS,
    system: SYSTEM_PROMPT,
    messages: [
      {
        role: "user",
        content: [
          `What was built: ${describeResultForPrompt(input.result)}`,
          `User's request:\n${clip(input.request)}`,
          `Agent's reply:\n${clip(input.reply)}`,
          `Already shown: ${shown}`,
          "JSON:",
        ].join("\n\n"),
      },
    ],
  });
  void recordStudioProviderSpend({ source: "next_steps", model, usage: response.usage });
  // A list cut off mid-way is worse than none.
  if (response.stop_reason === "max_tokens") return [];
  const text = response.content
    .filter((block): block is Anthropic.TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
  return normalizeNextSteps(parseJsonObject(text), input.alreadyShown);
}

function parseJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}
