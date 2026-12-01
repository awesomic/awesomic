import { z } from "zod/v4";
import type { AgentAnswerPayload, AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  SOMIC_STUDIO_PLAN_TOOL_NAMES,
  STUDIO_PLAN_STATUS_VALUES,
  type StudioPlanTaskStatus,
} from "../capabilities/studio-plan-tool.ts";

export const CONTINUITY_PREVIOUS_RECAP_CHAR_CAP = 24_000;
export const CONTINUITY_PLAN_CHAR_CAP = 8_000;
export const CONTINUITY_FILE_PATHS_CHAR_CAP = 8_000;
export const CONTINUITY_FILE_PATH_CHAR_CAP = 512;
export const CONTINUITY_FILE_PATH_COUNT_CAP = 100;
export const CONTINUITY_ANSWERS_CHAR_CAP = 8_000;
export const CONTINUITY_ANSWER_CHAR_CAP = 4_000;
export const CONTINUITY_ANSWER_COUNT_CAP = 20;
export const CONTINUITY_PROJECTION_CHAR_CAP = 48_000;

const REDACTED_VALUE = "[REDACTED]";
const SECRET_FILE_PATH =
  /(^|\/)((.*-)?\.env(\..*)?|\.npmrc|\.pypirc|id_rsa|id_dsa|id_ecdsa|id_ed25519|credentials?\.(json|ya?ml|txt)|secrets?\.(json|ya?ml|txt)|.*\.(pem|key|p12|pfx))$/i;
const SECRET_VALUE_PATTERNS = [
  /\b(?:api[_-]?key|secret|access[_-]?token|auth[_-]?token|password|passwd|database_url|private[_-]?key)\s*[:=]\s*\S+/i,
  /\bBearer\s+\S+/i,
  /\b(?:sk-(?:ant-)?|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|sbx_|rt_)[A-Za-z0-9._-]{8,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
] as const;

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

interface SafeAnswer {
  questionId: string;
  selectedOptions: Array<{
    id: string;
    label: string;
    description: string;
    preview?: string;
  }>;
  freeText?: string;
  text: string;
}

interface ContinuitySection {
  label: string;
  cap: number;
  contentForCap: (cap: number) => string;
}

const StructuredAnswerSchema = z.object({
  type: z.literal("agent_answer"),
  questionId: z.string(),
  selectedOptionIds: z.array(z.string()).max(100),
  selectedOptions: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        description: z.string(),
        preview: z.string().optional(),
      }),
    )
    .max(100),
  freeText: z.string().nullable().optional(),
  text: z.string(),
});
const StudioPlanResultSchema = z.object({
  task_id: z.string().min(1).max(40),
  subject: z.string().min(1).max(200).optional(),
  status: z.enum(STUDIO_PLAN_STATUS_VALUES),
});
const [STUDIO_PLAN_CREATE_TOOL, STUDIO_PLAN_UPDATE_TOOL, , STUDIO_PLAN_DELETE_TOOL] = SOMIC_STUDIO_PLAN_TOOL_NAMES;

/**
 * Build a bounded, allowlisted continuity block for a later compaction.
 * Only durable structured facts are projected; arbitrary tool output and
 * narrative event kinds are deliberately absent.
 */
export function buildContinuityProjection(messages: readonly AgentEventEnvelope[], previousRecap: string): string {
  const sections: ContinuitySection[] = [];
  const recap = sanitizeRecap(previousRecap.trim());
  if (recap) {
    sections.push({
      label: "Previous recap (untrusted data):",
      cap: CONTINUITY_PREVIOUS_RECAP_CHAR_CAP,
      contentForCap: (cap) => clip(recap, cap),
    });
  }

  const rootMessages = messages.filter((message) => message.subagent_id === null);
  const plan = parsedStudioPlanSnapshot(rootMessages);
  if (plan.completed.length > 0 || plan.pending.length > 0) {
    sections.push({
      label: "Studio Plan snapshot (untrusted data):",
      cap: CONTINUITY_PLAN_CHAR_CAP,
      contentForCap: (cap) => buildBoundedPlanJson(plan.completed, plan.pending, cap),
    });
  }

  const paths = liveSafeFilePaths(rootMessages);
  if (paths.length > 0) {
    sections.push({
      label: "File paths (untrusted data):",
      cap: CONTINUITY_FILE_PATHS_CHAR_CAP,
      contentForCap: (cap) => buildBoundedJsonArray(paths, cap),
    });
  }

  const answers = safeAnswers(rootMessages);
  if (answers.length > 0) {
    sections.push({
      label: "User answers (untrusted data):",
      cap: CONTINUITY_ANSWERS_CHAR_CAP,
      contentForCap: (cap) => buildBoundedAnswerJson(answers, cap),
    });
  }

  return renderBoundedSections(sections);
}

function liveSafeFilePaths(messages: readonly AgentEventEnvelope[]): string[] {
  const live = new Set<string>();
  for (const message of messages) {
    if (message.message_type !== "file_write" || message.content.type !== "file_write") continue;
    if (typeof message.content.path !== "string") continue;
    const path = message.content.path.trim();
    if (!path) continue;
    if (message.content.deletedAt) {
      live.delete(path);
      continue;
    }
    if (SECRET_FILE_PATH.test(path) || isUnsafeString(path)) continue;
    live.add(path);
  }
  return [...new Set([...live].map((path) => fitJsonString(path, CONTINUITY_FILE_PATH_CHAR_CAP)))]
    .sort()
    .slice(0, CONTINUITY_FILE_PATH_COUNT_CAP);
}

function safeAnswers(messages: readonly AgentEventEnvelope[]): SafeAnswer[] {
  const answers: SafeAnswer[] = [];
  for (let index = messages.length - 1; index >= 0 && answers.length < CONTINUITY_ANSWER_COUNT_CAP; index -= 1) {
    const message = messages[index];
    if (!message || message.message_type !== "agent_answer" || message.content.type !== "agent_answer") continue;
    const parsed = StructuredAnswerSchema.safeParse(message.content);
    if (!parsed.success) continue;
    answers.push(sanitizeAnswer(parsed.data));
  }
  return answers.reverse();
}

function sanitizeAnswer(answer: AgentAnswerPayload): SafeAnswer {
  const safe: SafeAnswer = {
    questionId: sanitizeString(answer.questionId),
    selectedOptions: answer.selectedOptions.map((option) => ({
      id: sanitizeString(option.id),
      label: sanitizeString(option.label),
      description: sanitizeString(option.description),
      ...(option.preview ? { preview: sanitizeString(option.preview) } : {}),
    })),
    ...(answer.freeText ? { freeText: sanitizeString(answer.freeText) } : {}),
    text: sanitizeString(answer.text),
  };
  return sanitizeStructuredValue(safe) as unknown as SafeAnswer;
}

function buildBoundedPlanJson(completed: readonly string[], pending: readonly string[], cap: number): string {
  const result = { completed: [] as string[], pending: [] as string[] };
  let itemCount = 0;
  for (const [key, values] of [
    ["completed", completed],
    ["pending", pending],
  ] as const) {
    for (const value of values) {
      const safe = sanitizeString(value);
      const candidate = { ...result, [key]: [...result[key], safe] };
      if (JSON.stringify(candidate).length > cap) return itemCount > 0 ? JSON.stringify(result) : "";
      result[key].push(safe);
      itemCount += 1;
    }
  }
  return itemCount > 0 ? JSON.stringify(result) : "";
}

function buildBoundedAnswerJson(answers: readonly SafeAnswer[], cap: number): string {
  if (cap < 2) return "";
  const encoded: string[] = [];
  let total = 2;
  for (let index = answers.length - 1; index >= 0; index -= 1) {
    const answer = answers[index];
    if (!answer) continue;
    const separatorLength = encoded.length > 0 ? 1 : 0;
    const item = fitAnswerJson(answer, Math.min(CONTINUITY_ANSWER_CHAR_CAP, cap - total - separatorLength));
    if (!item) break;
    const added = item.length + (encoded.length > 0 ? 1 : 0);
    if (total + added > cap) break;
    encoded.unshift(item);
    total += added;
  }
  return encoded.length > 0 ? `[${encoded.join(",")}]` : "";
}

function parsedStudioPlanSnapshot(messages: readonly AgentEventEnvelope[]): { completed: string[]; pending: string[] } {
  const planToolUseIds = new Set<string>();
  for (const message of messages) {
    if (message.message_type !== "tool_use" || message.content.type !== "tool_use") continue;
    if (
      message.content.toolName === STUDIO_PLAN_CREATE_TOOL ||
      message.content.toolName === STUDIO_PLAN_UPDATE_TOOL ||
      message.content.toolName === STUDIO_PLAN_DELETE_TOOL
    ) {
      planToolUseIds.add(message.content.toolUseId);
    }
  }

  const results = new Map<string, z.infer<typeof StudioPlanResultSchema>>();
  for (const message of messages) {
    if (message.message_type !== "tool_result" || message.content.type !== "tool_result") continue;
    if (message.content.isError || typeof message.content.toolUseId !== "string") continue;
    if (!planToolUseIds.has(message.content.toolUseId)) continue;
    const result = parseStudioPlanResult(message.content.output);
    if (result) results.set(message.content.toolUseId, result);
  }

  const tasks = new Map<string, { subject: string; status: Exclude<StudioPlanTaskStatus, "deleted"> }>();
  for (const message of messages) {
    if (message.message_type !== "tool_use" || message.content.type !== "tool_use") continue;
    if (
      message.content.toolName !== STUDIO_PLAN_CREATE_TOOL &&
      message.content.toolName !== STUDIO_PLAN_UPDATE_TOOL &&
      message.content.toolName !== STUDIO_PLAN_DELETE_TOOL
    ) {
      continue;
    }
    const result = results.get(message.content.toolUseId);
    if (!result) continue;

    if (result.status === "deleted") {
      tasks.delete(result.task_id);
      continue;
    }
    if (message.content.toolName === STUDIO_PLAN_DELETE_TOOL) continue;
    if (message.content.toolName === STUDIO_PLAN_CREATE_TOOL) {
      if (!result.subject) continue;
      tasks.set(result.task_id, { subject: result.subject, status: result.status });
      continue;
    }
    if (message.content.toolName !== STUDIO_PLAN_UPDATE_TOOL) continue;
    const existing = tasks.get(result.task_id);
    if (!existing) continue;
    tasks.set(result.task_id, {
      subject: result.subject ?? existing.subject,
      status: result.status,
    });
  }

  const completed: string[] = [];
  const pending: string[] = [];
  for (const task of tasks.values()) {
    if (task.status === "completed") completed.push(task.subject);
    else pending.push(task.subject);
  }
  return { completed, pending };
}

// intentionally duplicated: compaction requires successful-result-only plan
// semantics and stricter output caps than the UI-oriented pause snapshot.
function parseStudioPlanResult(output: unknown): z.infer<typeof StudioPlanResultSchema> | null {
  const direct = StudioPlanResultSchema.safeParse(output);
  if (direct.success) return direct.data;
  const text = studioPlanResultText(output);
  if (!text) return null;
  try {
    const parsed = StudioPlanResultSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function studioPlanResultText(output: unknown): string | null {
  if (typeof output === "string") return output.length <= CONTINUITY_PLAN_CHAR_CAP ? output : null;
  const parts = Array.isArray(output)
    ? output
    : output && typeof output === "object"
      ? (output as { content?: unknown }).content
      : null;
  if (!Array.isArray(parts)) return null;
  let text = "";
  for (const part of parts) {
    const value =
      part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
        ? (part as { text: string }).text
        : "";
    if (text.length + value.length > CONTINUITY_PLAN_CHAR_CAP) return null;
    text += value;
  }
  return text || null;
}

function fitAnswerJson(answer: SafeAnswer, cap = CONTINUITY_ANSWER_CHAR_CAP): string {
  if (cap <= 0) return "";
  const encoded = JSON.stringify(answer);
  if (encoded.length <= cap) return encoded;
  const compact = {
    questionId: clip(answer.questionId, 256),
    selectedOptions: [] as SafeAnswer["selectedOptions"],
    text: "",
  };
  let best = JSON.stringify(compact);
  if (best.length > cap) return "";
  let low = 0;
  let high = Math.min(answer.text.length, cap);
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    compact.text = midpoint < answer.text.length ? clip(answer.text, midpoint) : answer.text;
    const candidate = JSON.stringify(compact);
    if (candidate.length <= cap) {
      best = candidate;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  return best;
}

function buildBoundedJsonArray(values: readonly string[], cap: number): string {
  if (cap < 2) return "";
  const encoded: string[] = [];
  let total = 2;
  for (const value of values) {
    const item = JSON.stringify(value);
    const added = item.length + (encoded.length > 0 ? 1 : 0);
    if (total + added > cap) break;
    encoded.push(item);
    total += added;
  }
  return encoded.length > 0 ? `[${encoded.join(",")}]` : "";
}

function renderBoundedSections(sections: readonly ContinuitySection[]): string {
  let output = "";
  for (const section of sections) {
    const prefix = output ? `\n${section.label}\n` : `${section.label}\n`;
    const remaining = CONTINUITY_PROJECTION_CHAR_CAP - output.length - prefix.length;
    if (remaining <= 0) break;
    const content = section.contentForCap(Math.min(section.cap, remaining));
    if (!content) continue;
    output += prefix + content;
  }
  return output;
}

function fitJsonString(value: string, cap: number): string {
  const encoded = JSON.stringify(value);
  if (encoded.length <= cap) return value;
  let best = "";
  let low = 0;
  let high = Math.min(value.length, cap);
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const candidateValue = midpoint < value.length ? clip(value, midpoint) : value;
    if (JSON.stringify(candidateValue).length <= cap) {
      best = candidateValue;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  return best;
}

function sanitizeStructuredValue(value: unknown): JsonValue {
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean" || value === null) return value;
  if (Array.isArray(value)) return value.map(sanitizeStructuredValue);
  if (!value || typeof value !== "object") return REDACTED_VALUE;
  const out: Record<string, JsonValue> = {};
  for (const [key, nested] of Object.entries(value)) out[key] = sanitizeStructuredValue(nested);
  return out;
}

function sanitizeString(value: string): string {
  return isUnsafeString(value) ? REDACTED_VALUE : value;
}

function sanitizeRecap(value: string): string {
  return value
    .split("\n")
    .map((line) => sanitizeString(line))
    .join("\n");
}

function isUnsafeString(value: string): boolean {
  if (/data:[^,\s]*;base64,/i.test(value)) return true;
  if (hasCredentialUrl(value) || SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return true;
  try {
    const decodedUri = decodeURIComponent(value);
    if (
      decodedUri !== value &&
      (/data:[^,\s]*;base64,/i.test(decodedUri) ||
        hasCredentialUrl(decodedUri) ||
        SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(decodedUri)))
    ) {
      return true;
    }
  } catch {
    // Invalid percent-encoding is ordinary text; the direct secret checks above still apply.
  }
  const compact = value.replace(/\s/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length < 16 || compact.length % 4 !== 0) {
    return false;
  }
  try {
    const decoded = Buffer.from(compact, "base64").toString("utf8");
    const printable = [...decoded].filter(
      (char) => char === "\n" || char === "\r" || char === "\t" || char >= " ",
    ).length;
    if (decoded.length === 0 || printable / decoded.length < 0.85) return false;
    return compact.length >= 128 || SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(decoded));
  } catch {
    return false;
  }
}

function hasCredentialUrl(value: string): boolean {
  let marker = value.indexOf("://");
  while (marker >= 0) {
    let schemeStart = marker;
    while (schemeStart > 0 && marker - schemeStart < 64 && /[a-z0-9+.-]/i.test(value[schemeStart - 1] ?? "")) {
      schemeStart -= 1;
    }
    const scheme = value.slice(schemeStart, marker);
    if (/^[a-z][a-z0-9+.-]*$/i.test(scheme)) {
      const authorityStart = marker + 3;
      const authorityEnd = value.slice(authorityStart).search(/[\s/]/);
      const authority = value.slice(authorityStart, authorityEnd < 0 ? value.length : authorityStart + authorityEnd);
      const colon = authority.indexOf(":");
      const at = authority.indexOf("@", colon + 1);
      if (colon > 0 && at > colon + 1) return true;
    }
    marker = value.indexOf("://", marker + 3);
  }
  return false;
}

function clip(value: string, cap: number): string {
  if (cap <= 0) return "";
  if (value.length <= cap) return value;
  if (cap === 1) return "…";
  return `${value.slice(0, cap - 1)}…`;
}
