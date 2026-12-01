import { normalizeToolActivity } from "./tool-activity";
import { redactToolPreviewSecrets } from "./tool-preview-sanitization";

export type ToolPayloadFormat = "json" | "html" | "shell" | "text";

export type ToolPayloadPreview = {
  text: string;
  format: ToolPayloadFormat;
  truncated: boolean;
  redacted: boolean;
  omitted: { chars?: number; lines?: number; keys?: number; items?: number };
};

export const TOOL_PAYLOAD_MAX_DEPTH = 6;
export const TOOL_PAYLOAD_MAX_KEYS = 50;
export const TOOL_PAYLOAD_MAX_ITEMS = 50;
export const TOOL_PAYLOAD_MAX_LINES = 400;
export const TOOL_PAYLOAD_MAX_CARD_CHARS = 32_768;
export const TOOL_PAYLOAD_MAX_CHARS = TOOL_PAYLOAD_MAX_CARD_CHARS / 2;
export const TOOL_PAYLOAD_MAX_PROJECTED_NODES = 4_096;
export const TOOL_PAYLOAD_UNREADABLE_VALUE = "[Unreadable value]";

const TOOL_PAYLOAD_STRING_BUDGET = TOOL_PAYLOAD_MAX_CHARS;
const TOOL_PAYLOAD_KEY_MAX_CHARS = 128;
const TOOL_PAYLOAD_OMISSION_MARKER_RESERVE = 256;
const REDACTED_VALUE = "[REDACTED]";
const SECRET_KEYS = new Set([
  "apikey",
  "accesstoken",
  "authtoken",
  "authorization",
  "password",
  "passwd",
  "secret",
  "privatekey",
  "clientsecret",
  "refreshtoken",
]);
const SECRET_KEY_SUFFIXES = [
  "apikey",
  "accesstoken",
  "authtoken",
  "password",
  "passwd",
  "privatekey",
  "clientsecret",
  "refreshtoken",
  "secretaccesskey",
] as const;

type Section = "input" | "result";

interface ProjectionOptions {
  toolName: string;
  section: Section;
}

interface ProjectionState {
  seen: WeakSet<object>;
  remainingStringChars: number;
  remainingNodes: number;
  remainingSerializedChars: number;
  truncated: boolean;
  redacted: boolean;
  omitted: { chars: number; lines: number; keys: number; items: number };
}

const OMIT_PROJECTED_NODE = Symbol("omit-projected-node");

function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[_-]/g, "").toLowerCase();
  const singularNormalized = normalized.endsWith("s") ? normalized.slice(0, -1) : normalized;
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const finalSegment = segments.at(-1);
  const singularFinalSegment = finalSegment?.endsWith("s") ? finalSegment.slice(0, -1) : finalSegment;
  return (
    SECRET_KEYS.has(singularNormalized) ||
    SECRET_KEY_SUFFIXES.some((suffix) => singularNormalized.endsWith(suffix)) ||
    singularFinalSegment === "secret" ||
    singularFinalSegment === "token"
  );
}

export function safeOwnDataValue(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) return undefined;
    return "value" in descriptor ? descriptor.value : TOOL_PAYLOAD_UNREADABLE_VALUE;
  } catch {
    return TOOL_PAYLOAD_UNREADABLE_VALUE;
  }
}

export function safeIsArray(value: unknown): boolean | null {
  try {
    return Array.isArray(value);
  } catch {
    return null;
  }
}

function claimSerializedChars(state: ProjectionState, chars: number): boolean {
  if (chars > state.remainingSerializedChars) {
    state.truncated = true;
    return false;
  }
  state.remainingSerializedChars -= chars;
  return true;
}

function arrayEntryChars(depth: number, hasEntries: boolean): number {
  const entryPrefix = (hasEntries ? 2 : 1) + (depth + 1) * 2;
  const firstEntryClosingIndent = hasEntries ? 0 : 1 + depth * 2;
  return entryPrefix + firstEntryClosingIndent;
}

function objectEntryChars(depth: number, hasEntries: boolean, key: string): number {
  return arrayEntryChars(depth, hasEntries) + JSON.stringify(key).length + 2;
}

function materializeProjectedString(value: string, state: ProjectionState): string | typeof OMIT_PROJECTED_NODE {
  const serializedLength = JSON.stringify(value).length;
  if (claimSerializedChars(state, serializedLength)) return value;
  if (state.remainingSerializedChars < 2) return OMIT_PROJECTED_NODE;

  const marker = "…";
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (JSON.stringify(`${value.slice(0, middle)}${marker}`).length <= state.remainingSerializedChars) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const bounded = `${value.slice(0, low)}${marker}`;
  const boundedLength = JSON.stringify(bounded).length;
  if (!claimSerializedChars(state, boundedLength)) return OMIT_PROJECTED_NODE;
  state.omitted.chars += value.length - low;
  state.truncated = true;
  return bounded;
}

function lineCount(value: string): number {
  let count = 1;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

function stripInvalidControlCharacters(value: string): { text: string; removed: number } {
  const kept: string[] = [];
  let removed = 0;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31) || code === 127) {
      removed += 1;
    } else {
      kept.push(character);
    }
  }
  return { text: kept.join(""), removed };
}

function sanitizeString(value: string, state: ProjectionState, maxChars = state.remainingStringChars): string {
  const available = Math.max(0, Math.min(maxChars, state.remainingStringChars));
  let rawHead = value.slice(0, available);
  if (rawHead.length < value.length) {
    const omittedChars = value.length - rawHead.length;
    const marker = `[… ${omittedChars} chars omitted]`;
    const keptChars = Math.max(0, available - marker.length);
    rawHead = `${value.slice(0, keptChars)}${marker.slice(0, available - keptChars)}`;
    state.truncated = true;
    state.omitted.chars += value.length - keptChars;
  }
  const totalLines = lineCount(value);
  const controls = stripInvalidControlCharacters(rawHead);
  let text = controls.text;
  if (controls.removed > 0) {
    state.truncated = true;
    state.omitted.chars += controls.removed;
  }
  const redaction = redactToolPreviewSecrets(text);
  text = redaction.text;
  state.redacted ||= redaction.redacted;
  const lines = text.split("\n");
  if (lines.length > TOOL_PAYLOAD_MAX_LINES) {
    const omittedLines = lines.length - (TOOL_PAYLOAD_MAX_LINES - 1);
    text = [...lines.slice(0, TOOL_PAYLOAD_MAX_LINES - 1), `[… ${omittedLines} lines omitted]`].join("\n");
    state.truncated = true;
    state.omitted.lines += omittedLines;
  } else if (totalLines > lines.length) {
    state.truncated = true;
    state.omitted.lines += totalLines - lines.length;
  }
  state.remainingStringChars = Math.max(0, state.remainingStringChars - text.length);
  return text;
}

function projectValue(
  value: unknown,
  state: ProjectionState,
  depth: number,
  secret = false,
): unknown | typeof OMIT_PROJECTED_NODE {
  if (state.remainingNodes <= 0) {
    state.truncated = true;
    return OMIT_PROJECTED_NODE;
  }
  state.remainingNodes -= 1;
  if (secret) {
    state.redacted = true;
    return materializeProjectedString(REDACTED_VALUE, state);
  }
  if (value === null) return claimSerializedChars(state, 4) ? value : OMIT_PROJECTED_NODE;
  if (typeof value === "boolean") return claimSerializedChars(state, value ? 4 : 5) ? value : OMIT_PROJECTED_NODE;
  if (typeof value === "number") {
    const serialized = JSON.stringify(value);
    return claimSerializedChars(state, serialized.length) ? value : OMIT_PROJECTED_NODE;
  }
  if (typeof value === "string") return materializeProjectedString(sanitizeString(value, state), state);
  if (typeof value === "bigint") {
    return materializeProjectedString(sanitizeString(value.toString(), state), state);
  }
  if (typeof value === "undefined") return materializeProjectedString("[Undefined]", state);
  if (typeof value === "function" || typeof value === "symbol") {
    return materializeProjectedString("[Unsupported value]", state);
  }
  if (depth >= TOOL_PAYLOAD_MAX_DEPTH) {
    state.truncated = true;
    return materializeProjectedString("[Max depth reached]", state);
  }
  if (state.seen.has(value)) {
    state.truncated = true;
    return materializeProjectedString("[Circular]", state);
  }
  state.seen.add(value);

  const arrayKind = safeIsArray(value);
  if (arrayKind === null) {
    state.truncated = true;
    return materializeProjectedString("[Unreadable value]", state);
  }
  if (arrayKind) {
    if (!claimSerializedChars(state, 2)) return OMIT_PROJECTED_NODE;
    const output: unknown[] = [];
    const rawLength = safeOwnDataValue(value, "length");
    if (typeof rawLength !== "number" || !Number.isSafeInteger(rawLength) || rawLength < 0) {
      state.truncated = true;
      return "[Unreadable value]";
    }
    const selectedLength = Math.min(rawLength, TOOL_PAYLOAD_MAX_ITEMS);
    let processed = 0;
    for (; processed < selectedLength && state.remainingNodes > 0; processed += 1) {
      const entryChars = arrayEntryChars(depth, output.length > 0);
      if (!claimSerializedChars(state, entryChars)) break;
      const projected = projectValue(safeOwnDataValue(value, String(processed)), state, depth + 1);
      if (projected === OMIT_PROJECTED_NODE) {
        state.remainingSerializedChars += entryChars;
        break;
      }
      output.push(projected);
    }
    const omittedItems = rawLength - processed;
    if (omittedItems > 0) {
      state.truncated = true;
      state.omitted.items += omittedItems;
      if (state.remainingNodes > 0) {
        const entryChars = arrayEntryChars(depth, output.length > 0);
        const marker = `[… ${omittedItems} items omitted]`;
        if (claimSerializedChars(state, entryChars)) {
          const projectedMarker = materializeProjectedString(marker, state);
          if (projectedMarker !== OMIT_PROJECTED_NODE) {
            state.remainingNodes -= 1;
            output.push(projectedMarker);
          } else {
            state.remainingSerializedChars += entryChars;
          }
        }
      }
    }
    return output;
  }

  if (!claimSerializedChars(state, 2)) return OMIT_PROJECTED_NODE;
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  let entries: Array<{ key: string; value: unknown }>;
  let hasAdditionalKeys = false;
  try {
    entries = [];
    let inspectedKeys = 0;
    for (const key in value as Record<string, unknown>) {
      inspectedKeys += 1;
      if (inspectedKeys > TOOL_PAYLOAD_MAX_KEYS + 1) {
        hasAdditionalKeys = true;
        break;
      }
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor?.enumerable) continue;
      if (entries.length >= TOOL_PAYLOAD_MAX_KEYS) {
        hasAdditionalKeys = true;
        break;
      }
      entries.push({
        key,
        value: "value" in descriptor ? descriptor.value : TOOL_PAYLOAD_UNREADABLE_VALUE,
      });
    }
  } catch {
    state.truncated = true;
    return "[Unreadable object]";
  }
  let processed = 0;
  for (; processed < entries.length && state.remainingNodes > 0; processed += 1) {
    const entry = entries[processed];
    if (!entry) continue;
    const rawKey = entry.key;
    const keyState: ProjectionState = {
      seen: state.seen,
      remainingStringChars: TOOL_PAYLOAD_KEY_MAX_CHARS,
      remainingNodes: state.remainingNodes,
      remainingSerializedChars: TOOL_PAYLOAD_KEY_MAX_CHARS * 2 + 2,
      truncated: false,
      redacted: false,
      omitted: { chars: 0, lines: 0, keys: 0, items: 0 },
    };
    const key = sanitizeString(rawKey, keyState, TOOL_PAYLOAD_KEY_MAX_CHARS) || "[empty key]";
    state.truncated ||= keyState.truncated;
    state.redacted ||= keyState.redacted;
    state.omitted.chars += keyState.omitted.chars;
    state.omitted.lines += keyState.omitted.lines;
    const keyPrefixChars = objectEntryChars(depth, processed > 0, key);
    if (!claimSerializedChars(state, keyPrefixChars)) break;
    const projected = projectValue(entry.value, state, depth + 1, isSecretKey(rawKey));
    if (projected === OMIT_PROJECTED_NODE) {
      state.remainingSerializedChars += keyPrefixChars;
      break;
    }
    output[key] = projected;
  }
  const omittedKeys = entries.length - processed + (hasAdditionalKeys ? 1 : 0);
  if (omittedKeys > 0) {
    state.truncated = true;
    state.omitted.keys += omittedKeys;
    if (state.remainingNodes > 0) {
      const marker = `[… ${omittedKeys} keys omitted]`;
      const markerPrefixChars = objectEntryChars(depth, processed > 0, marker);
      if (claimSerializedChars(state, markerPrefixChars + 4)) {
        state.remainingNodes -= 1;
        output[marker] = true;
      }
    }
  }
  return output;
}

function inferFormat(value: unknown, options: ProjectionOptions): ToolPayloadFormat {
  const activity = normalizeToolActivity(options.toolName);
  if (activity.category === "command") return "shell";
  if (
    typeof value === "string" &&
    (activity.category === "read" || activity.category === "write") &&
    /<(?:!doctype|html|head|body|main|section|div|svg)\b/i.test(value)
  ) {
    return "html";
  }
  const arrayKind = safeIsArray(value);
  const record = value && typeof value === "object" && arrayKind === false ? (value as Record<string, unknown>) : null;
  const htmlCandidate = record
    ? (safeOwnDataValue(record, "html_code") ??
      safeOwnDataValue(record, "htmlCode") ??
      safeOwnDataValue(record, "html") ??
      safeOwnDataValue(record, "content"))
    : undefined;
  if (
    activity.category === "write" &&
    typeof htmlCandidate === "string" &&
    /<(?:!doctype|html|head|body|main|section|div|svg)\b/i.test(htmlCandidate)
  ) {
    return "html";
  }
  if (value !== null && typeof value === "object") return "json";
  return "text";
}

function specializedValue(value: unknown, format: ToolPayloadFormat): unknown {
  if (!value || typeof value !== "object" || safeIsArray(value) !== false) return value;
  const record = value as Record<string, unknown>;
  if (format === "shell") {
    const command = safeOwnDataValue(record, "command") ?? safeOwnDataValue(record, "cmd");
    return typeof command === "string" && command !== TOOL_PAYLOAD_UNREADABLE_VALUE ? command : value;
  }
  if (format === "html") {
    const html =
      safeOwnDataValue(record, "html_code") ??
      safeOwnDataValue(record, "htmlCode") ??
      safeOwnDataValue(record, "html") ??
      safeOwnDataValue(record, "content");
    return typeof html === "string" && html !== TOOL_PAYLOAD_UNREADABLE_VALUE ? html : value;
  }
  return value;
}

function omissionMarker(state: ProjectionState): string {
  const parts: string[] = [];
  if (state.omitted.chars > 0) parts.push(`${state.omitted.chars} chars omitted`);
  if (state.omitted.lines > 0) parts.push(`${state.omitted.lines} lines omitted`);
  if (state.omitted.keys > 0) parts.push(`${state.omitted.keys} keys omitted`);
  if (state.omitted.items > 0) parts.push(`${state.omitted.items} items omitted`);
  return parts.length > 0 ? `[… omitted: ${parts.join(" · ")}]` : "[… projection truncated]";
}

function boundFinalText(text: string, state: ProjectionState): string {
  let bounded = text;
  const lines = bounded.split("\n");
  const lineBudget = state.truncated ? TOOL_PAYLOAD_MAX_LINES - 1 : TOOL_PAYLOAD_MAX_LINES;
  if (lines.length > lineBudget) {
    const omittedLines = lines.length - lineBudget;
    bounded = lines.slice(0, lineBudget).join("\n");
    state.truncated = true;
    state.omitted.lines += omittedLines;
  }
  if (bounded.length > TOOL_PAYLOAD_MAX_CHARS || state.truncated) {
    state.truncated = true;
    const baseOmittedChars = state.omitted.chars;
    let marker = omissionMarker(state);
    let bodyBudget = Math.max(0, TOOL_PAYLOAD_MAX_CHARS - marker.length - 1);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      state.omitted.chars = baseOmittedChars + Math.max(0, bounded.length - bodyBudget);
      const nextMarker = omissionMarker(state);
      const nextBudget = Math.max(0, TOOL_PAYLOAD_MAX_CHARS - nextMarker.length - 1);
      marker = nextMarker;
      if (nextBudget === bodyBudget) break;
      bodyBudget = nextBudget;
    }
    bounded = `${bounded.slice(0, bodyBudget)}\n${marker}`;
  }
  return bounded;
}

export function projectToolPayload(value: unknown, options: ProjectionOptions): ToolPayloadPreview {
  const state: ProjectionState = {
    seen: new WeakSet(),
    remainingStringChars: TOOL_PAYLOAD_STRING_BUDGET,
    remainingNodes: TOOL_PAYLOAD_MAX_PROJECTED_NODES,
    remainingSerializedChars: TOOL_PAYLOAD_MAX_CHARS - TOOL_PAYLOAD_OMISSION_MARKER_RESERVE,
    truncated: false,
    redacted: false,
    omitted: { chars: 0, lines: 0, keys: 0, items: 0 },
  };
  const format = inferFormat(value, options);
  const projected = projectValue(specializedValue(value, format), state, 0);
  const serialized =
    typeof projected === "string" ? projected : JSON.stringify(projected, null, format === "json" ? 2 : undefined);
  const text = boundFinalText(serialized ?? "", state);
  const omitted: ToolPayloadPreview["omitted"] = {};
  if (state.omitted.chars > 0) omitted.chars = state.omitted.chars;
  if (state.omitted.lines > 0) omitted.lines = state.omitted.lines;
  if (state.omitted.keys > 0) omitted.keys = state.omitted.keys;
  if (state.omitted.items > 0) omitted.items = state.omitted.items;
  return { text, format, truncated: state.truncated, redacted: state.redacted, omitted };
}

export function previewToolScalar(value: unknown, maxChars: number): string {
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return "";
  const state: ProjectionState = {
    seen: new WeakSet(),
    remainingStringChars: Math.max(0, maxChars),
    remainingNodes: 1,
    remainingSerializedChars: Math.max(2, maxChars * 2 + 2),
    truncated: false,
    redacted: false,
    omitted: { chars: 0, lines: 0, keys: 0, items: 0 },
  };
  const text = sanitizeString(String(value), state, maxChars);
  if (!state.truncated) return text;
  const marker = "…";
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
}
