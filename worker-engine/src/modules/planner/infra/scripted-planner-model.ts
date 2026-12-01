/**
 * A scripted planner model for LOCAL DEVELOPMENT ONLY (#4710): deterministic
 * replies per prompt, so the real app shows every planner flow without a
 * working Anthropic key. It never runs in Production:
 *
 *   - it is chosen only when `LOCAL_SCRIPTED_PLANNER=true`, AND
 *   - `NODE_ENV` is not `production`, AND
 *   - the local-checkout opt-in `LOCAL_DEV_AUTH_SHORTCUTS=true` is set (only
 *     `scripts/setup-worktree.sh` writes it, into a local `worker-engine/.env`).
 *
 * Any one missing keeps the real Claude Haiku 5.5 model (`createPlannerModel`).
 *
 * Which prompt does what (case-insensitive, first match wins; the replies are
 * in `scripted-planner-replies.ts`):
 *   - "no credit"        → fails with `no_credit` on the first call, then plans;
 *   - "planner error"    → fails with `provider_error` on the first call, then plans;
 *   - "unusable"         → fails with `unusable_reply` on the first call, then plans;
 *   - more than 40 words → complete: straight to build, no questions;
 *   - "webflow", "wordpress", "framer" → the no-code developer (design link, languages, …);
 *   - "logo", "brand identity"         → the brand designer (personality, then colours with
 *                                        "Pick for me" first; never a website);
 *   - "email"                          → the copywriter's cold email (the offer and the tone);
 *   - "blog", "article", "seo", "copy" → the copywriter's blog post (goal, tone, length,
 *                                        keywords, after the name and the business);
 *   - "flyer", "poster", "banner", "packaging", "brochure", "business card", "gift card for my
 *                                        store / shop / business" → the graphic designer;
 *   - "illustration", "mascot", "headshot" → the illustrator;
 *   - "video", "animation", "reel"     → the motion designer;
 *   - an occasion's message, note or card, or one for someone ("birthday message", "a note for my family")
 *                                      → the copywriter's personal text (occasion, tone, length;
 *                                        none of the basics), after every business flow;
 *   - anything else      → the Web/UI designer's landing page: the client basics (name,
 *                          website, about the business with hints), then the goal and
 *                          references;
 *   - a follow-up round keeps its flow's reading and plan: after "I don't have a website
 *                          yet" it asks the colours card with that flow's "Pick for me"
 *                          palette first (#4879); any other follow-up is complete.
 * The rules still run on every scripted reply, so a basic the request already
 * answers (a URL, "called …", a saved brand) is dropped as with the real model.
 * Each call streams a few lines of "thinking" first, about a second and a half.
 */

import { createLogger } from "@/shared/logger.ts";
import { PLANNER_CALL_CANCELLED } from "../domain/decision.ts";
import type { PlannerModel, PlannerModelOutcome, PlannerProgressListener } from "./anthropic-planner-model.ts";
import type { PlannerPrompt } from "./planner-prompt.ts";
import type { PlannerReply } from "./planner-reply.ts";
import {
  BLOG,
  COMPLETE,
  EMAIL,
  GRAPHIC,
  ILLUSTRATION,
  LANDING,
  LOGO,
  MOTION,
  NO_CODE,
  PERSONAL,
  pickForMe,
} from "./scripted-planner-replies.ts";

export const LOCAL_SCRIPTED_PLANNER_ENV = "LOCAL_SCRIPTED_PLANNER";
export const SCRIPTED_PLANNER_MODEL = "scripted-planner (local only)";

const log = createLogger("planner");

/** The three guards; all must hold. */
export function isLocalScriptedPlannerEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env[LOCAL_SCRIPTED_PLANNER_ENV] === "true" &&
    env.NODE_ENV !== "production" &&
    env.LOCAL_DEV_AUTH_SHORTCUTS === "true"
  );
}

const FAILURES = [
  ["no credit", "no_credit"],
  ["planner error", "provider_error"],
  ["unusable", "unusable_reply"],
] as const;

/** The person's own words, as the prompt carries them in its request block. */
function requestWords(prompt: PlannerPrompt): string {
  const match = /<untrusted_data source="request">\n([\s\S]*?)\n<\/untrusted_data>/.exec(prompt.user);
  return (match?.[1] ?? prompt.user).toLowerCase();
}

/** The prompt's line for a person who has no website (`buildPlannerPrompt`). */
const NO_WEBSITE_LINE = "The person has no website yet";

/**
 * Each persona's scripted flow, by a word of the request (first match wins),
 * with the palette its "Pick for me" follow-up proposes; null for a flow whose
 * work has no colours to pick (a build from a design, copy).
 */
const PERSONA_FLOWS: ReadonlyArray<[RegExp, PlannerReply, string | null]> = [
  [/\b(webflow|wordpress|framer)\b/, NO_CODE, null],
  [/\b(logo|brand identity)\b/, LOGO, "wheat #E8C07D, cocoa #6B4226, cream #FFF6E5"],
  [/\bemail\b/, EMAIL, null],
  [/\b(blog|article|seo|copy)\b/, BLOG, null],
  [
    // A business's card: a business card, or a gift card a store, shop or business sells.
    /\b(flyer|poster|banner|packaging|brochure|business cards?)\b|\bgift cards? for (my|our|a|the) (store|shop|business)\b/,
    GRAPHIC,
    "sunrise #F6A03C, sky #6FB7E0, chalk #FAF7F0",
  ],
  [/\b(illustration|mascot|headshots?)\b/, ILLUSTRATION, "grape #6A4C93, mint #8AC926, cream #FFF8E7"],
  [/\b(video|animation|reel)\b/, MOTION, "night #1D2440, coral #FF6F59, white #FFFFFF"],
  // After every business flow, and only a message, a note or a card: "a wedding logo" is the brand designer's,
  // "a landing page for a wedding venue" the Web/UI designer's, "a birthday email to my team" an email.
  [
    // An occasion's message, or a message, note or card for someone; the business shapes (a business
    // card, a store's gift card) are the graphic designer's and are matched before this.
    /\b(birthday|wedding|anniversary|thank-you|thank you|congratulations|farewell|get well)\s+(message|note|card|speech|toast)\b|\b(message|note|card|speech|toast)s? for my\b/,
    PERSONAL,
    null,
  ],
];
const LANDING_PALETTE = "sage #9CAF88, cream #F5F0E1, clay #C26A4A";

function flowFor(words: string): { reply: PlannerReply; palette: string | null } {
  const found = PERSONA_FLOWS.find(([pattern]) => pattern.test(words));
  return found ? { reply: found[1], palette: found[2] } : { reply: LANDING, palette: LANDING_PALETTE };
}

function pick(prompt: PlannerPrompt, words: string, round: number): PlannerReply {
  if (round > 1) {
    // The follow-up keeps its own flow's reading and plan: after "I don't have a
    // website yet" it asks the colours, Pick for me first; otherwise nothing is left.
    const { reply, palette } = flowFor(words);
    if (prompt.user.includes(NO_WEBSITE_LINE) && palette) return pickForMe(reply, palette);
    return { ...reply, complete: true, questions: [] };
  }
  if (words.split(/\s+/).filter(Boolean).length > 40) return COMPLETE;
  return flowFor(words).reply;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createScriptedPlannerModel(options: { delayMs?: number } = {}): PlannerModel {
  const delayMs = options.delayMs ?? 400;
  /** Prompts whose scripted failure already happened: the next call succeeds, so Try again works. */
  const failedOnce = new Set<string>();
  log.warn("planner is SCRIPTED (local development only)", { env: LOCAL_SCRIPTED_PLANNER_ENV });

  async function ask(
    prompt: PlannerPrompt,
    onProgress?: PlannerProgressListener,
    signal?: AbortSignal,
  ): Promise<PlannerModelOutcome> {
    const words = requestWords(prompt);
    const round = /This is round (\d+)/.exec(prompt.user)?.[1];
    for (const line of ["Reading the request. ", "Checking what it already says. ", "Choosing what to ask. "]) {
      await wait(delayMs);
      // A cancelled call stops like the real one.
      if (signal?.aborted) return { ok: false, reason: PLANNER_CALL_CANCELLED, usage: null };
      onProgress?.({ type: "thinking", text: line });
    }
    const failure = FAILURES.find(([marker]) => words.includes(marker));
    if (failure && !failedOnce.has(words)) {
      failedOnce.add(words);
      return { ok: false, reason: failure[1], usage: null };
    }
    onProgress?.({ type: "writing" });
    await wait(delayMs);
    return {
      ok: true,
      reply: pick(prompt, words, round ? Number(round) : 1),
      usage: { inputTokens: 0, outputTokens: 0 },
    };
  }

  return { model: SCRIPTED_PLANNER_MODEL, ask };
}
