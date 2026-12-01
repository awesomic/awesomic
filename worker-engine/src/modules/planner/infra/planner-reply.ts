/**
 * The planner model's reply: its JSON schema and its one parse (#4715).
 *
 * The reply is untrusted: it arrives as text from a model that can be wrong in
 * any way. It is parsed ONCE, here, at the model boundary. A reply whose shape
 * is wrong is refused as a whole (the round fails, visibly); one bad
 * question inside a good reply is dropped on its own, so a single overlong
 * label cannot throw away the other questions.
 */

import { fitQuestionHeader } from "@/agent/questions.ts";
import { PLANNER_CATEGORY_IDS, type PlannerCategory, parsePlannerCategory } from "../domain/personas.ts";
import { type CandidateQuestion, MAX_QUESTIONS_PER_PLAN } from "../domain/rules.ts";

/** The model's reading of the request, kept as the plan's summary. */
export const MAX_INTENT_CHARS = 600;
export const MAX_QUESTION_TEXT_CHARS = 500;
const MAX_TOPIC_CHARS = 40;
const MAX_TASK_TYPE_CHARS = 80;
/** The parse keeps at most the plan's safety bound of candidates; the rules decide which are asked. */
const MAX_CANDIDATES = MAX_QUESTIONS_PER_PLAN;
/** "The plan" the brief shows: a few short steps, each one line. */
export const MAX_PLAN_STEPS = 5;
export const MAX_PLAN_STEP_CHARS = 160;

export interface PlannerReply {
  /**
   * The Awesomic task category the model triaged the request into (#4877).
   * Null or absent when it named none this module knows: the generalist then interviews it.
   */
  category?: PlannerCategory | null;
  intent: string;
  taskType: string | null;
  complete: boolean;
  /**
   * The model's verdict on whether the words say something specific about this
   * business (#4876). Null or absent when the reply did not say: the rules then add nothing.
   */
  businessDescribed?: boolean | null;
  questions: CandidateQuestion[];
  /** The steps the studio will follow for this request, in order; empty when the model wrote none. */
  plan: string[];
}

/**
 * The structured-output schema sent with the request. Lengths and counts are
 * not expressible there; the parse below enforces them.
 */
export const PLANNER_REPLY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["category", "intent", "task_type", "complete", "business_described", "questions", "plan"],
  properties: {
    // First, so the model triages before it writes anything else.
    category: { type: "string", enum: PLANNER_CATEGORY_IDS },
    intent: { type: "string" },
    task_type: { anyOf: [{ type: "string" }, { type: "null" }] },
    complete: { type: "boolean" },
    business_described: { type: "boolean" },
    plan: { type: "array", items: { type: "string" } },
    questions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["topic", "header", "text", "options", "recommended_option"],
        properties: {
          topic: { type: "string" },
          header: { type: "string" },
          text: { type: "string" },
          options: { type: "array", items: { type: "string" } },
          recommended_option: { type: "integer" },
        },
      },
    },
  },
} as const;

export type PlannerReplyParse = { ok: true; reply: PlannerReply } | { ok: false; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function trimmed(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim().replace(/\s+/g, " ");
  return text.length > 0 && text.length <= max ? text : null;
}

/** A topic id: lower-case words joined by underscores, as the catalog writes them. */
function topicId(value: unknown): string | null {
  const text = trimmed(value, MAX_TOPIC_CHARS)
    ?.toLowerCase()
    .replace(/[\s-]+/g, "_");
  return text && /^[a-z][a-z0-9_]*$/.test(text) ? text : null;
}

function candidate(value: unknown): CandidateQuestion | null {
  if (!isPlainObject(value)) return null;
  const topic = topicId(value.topic);
  const header = trimmed(value.header, MAX_QUESTION_TEXT_CHARS);
  const text = trimmed(value.text, MAX_QUESTION_TEXT_CHARS);
  if (!topic || !header || !text || !Array.isArray(value.options)) return null;
  const options = value.options.filter((option): option is string => typeof option === "string");
  const recommended = Number.isInteger(value.recommended_option) ? (value.recommended_option as number) : 0;
  return { topic, header: fitQuestionHeader(header), text, options, recommended };
}

/** The plan's steps: trimmed, one line each, blanks, repeats and overlong ones dropped, at most five. */
function planSteps(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const steps = value.map((step) => trimmed(step, MAX_PLAN_STEP_CHARS)).filter((step): step is string => step !== null);
  return [...new Set(steps)].slice(0, MAX_PLAN_STEPS);
}

/** Parses the reply's JSON text. Never throws. */
export function parsePlannerReply(text: string): PlannerReplyParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, error: "the reply is not JSON" };
  }
  if (!isPlainObject(raw)) return { ok: false, error: "the reply is not an object" };
  if (typeof raw.complete !== "boolean") return { ok: false, error: "complete must be a boolean" };
  if (!Array.isArray(raw.questions)) return { ok: false, error: "questions must be an array" };
  const intent = typeof raw.intent === "string" ? raw.intent.trim().replace(/\s+/g, " ") : "";
  if (!intent) return { ok: false, error: "intent must be a non-empty string" };
  const taskType = raw.task_type === null ? null : trimmed(raw.task_type, MAX_TASK_TYPE_CHARS);
  const questions = raw.questions
    .slice(0, MAX_CANDIDATES)
    .map(candidate)
    .filter((question): question is CandidateQuestion => question !== null);
  return {
    ok: true,
    reply: {
      category: parsePlannerCategory(raw.category),
      intent: intent.length > MAX_INTENT_CHARS ? `${intent.slice(0, MAX_INTENT_CHARS - 1)}…` : intent,
      taskType,
      complete: raw.complete,
      businessDescribed: typeof raw.business_described === "boolean" ? raw.business_described : null,
      questions,
      plan: planSteps(raw.plan),
    },
  };
}
