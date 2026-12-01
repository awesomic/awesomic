import { randomUUID } from "node:crypto";
import { CHAT_MENTION_RE } from "@/shared/chat-mentions.ts";
import { runnableModelId } from "../model-capabilities/catalog.ts";
import {
  AGENT_TAG_HANDLES,
  type AgentTag,
  type AgentTagOccurrence,
  isAgentTag,
  type UnknownAgentTagOccurrence,
} from "./contract.ts";
import { resolveNaturalAgentModelSelection } from "./model-selection.ts";

export { AGENT_TAG_HANDLES };

// Mirror of the frontend mention parser in `ui/src/lib/agent-fusion-ui.ts`
// (TAG_RE / URL_RE / EMAIL_* / isEmailTag / codeRanges / urlRanges / mentionRanges).
// The two live in separate Bun/Vite packages and cannot share a module, so they
// MUST be kept byte-identical for what they ignore (emails, URLs, inline + fenced
// code, and person/project mention tokens — a teammate named "claude" is not a
// Fusion participant).
// A slash-qualified model is part of the grammar; mode is NOT. AgentCallInput.mode
// remains out-of-band, so `:mode` stays literal text. See helpers-registry.md.

interface ParseAgentTagOptions {
  createOccurrenceId?: (tag: AgentTag, index: number) => string;
}

interface ParsedAgentTags {
  prompt: string;
  occurrences: AgentTagOccurrence[];
  unknownTags: UnknownAgentTagOccurrence[];
}

const TAG_RE = /@([a-z][a-z0-9_-]*)(\/[^\s,;!?()[\]{}<>:"'`—–]*)?/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;
const EMAIL_LOCAL_RE = /[\w.!#$%&'*+/=?^`{|}~-]$/;
const EMAIL_DOMAIN_RE = /^(?:[\w-]+|\.[\w-]+)(?:\.[\w-]+)*\b/;

export function parseAgentTagOccurrences(prompt: string, options: ParseAgentTagOptions = {}): ParsedAgentTags {
  const ignoredRanges = [...codeRanges(prompt), ...urlRanges(prompt), ...mentionRanges(prompt)];
  const createOccurrenceId = options.createOccurrenceId ?? ((tag: AgentTag) => `${tag}-${randomUUID()}`);
  const occurrences: AgentTagOccurrence[] = [];
  const unknownTags: UnknownAgentTagOccurrence[] = [];

  for (const match of prompt.matchAll(TAG_RE)) {
    let rawText = trimTrailingTagPunctuation(match[0]);
    const rawTag = match[1] ?? "";
    const qualifiedModel = match[2];
    let model = qualifiedModel !== undefined ? rawText.slice(rawText.indexOf("/") + 1) : undefined;
    // A tag written before its model retired (`@claude/claude-opus-5`) runs the successor.
    if (model !== undefined) model = runnableModelId(model);
    const index = match.index ?? 0;
    if (isIgnoredIndex(index, ignoredRanges) || isEmailTag(prompt, index, rawText.length)) continue;

    if (!isAgentTag(rawTag)) {
      unknownTags.push({ rawText, tag: rawTag, index });
      continue;
    }

    if (qualifiedModel === undefined) {
      const naturalSelection = resolveNaturalAgentModelSelection(prompt, index + rawText.length);
      if (naturalSelection) {
        model = naturalSelection.model;
        rawText = prompt.slice(index, naturalSelection.end);
      }
    }

    occurrences.push({
      occurrenceId: createOccurrenceId(rawTag, index),
      tag: rawTag,
      rawText,
      index,
      ...(model !== undefined ? { model } : {}),
    });
  }

  return { prompt, occurrences, unknownTags };
}

function trimTrailingTagPunctuation(rawText: string): string {
  return rawText.replace(/\.+$/, "");
}

export function buildPromptWithoutLeadingAgentTags(prompt: string, occurrences: readonly AgentTagOccurrence[]): string {
  const leading = getLeadingAgentTagOccurrences(prompt, occurrences);
  if (leading.length === 0) return prompt.trimStart();
  const last = leading[leading.length - 1];
  if (!last) return prompt.trimStart();
  // Drop the leading whitespace AND a single run of separator punctuation left
  // behind by the stripped tag(s) — e.g. "@codex, review" → "review", "@codex —
  // review" → "review" — so the child prompt doesn't start with stray glue.
  return prompt.slice(last.index + last.rawText.length).replace(/^[\s,;.!?—–-]+/, "");
}

export function getLeadingAgentTagOccurrences(
  prompt: string,
  occurrences: readonly AgentTagOccurrence[],
): AgentTagOccurrence[] {
  const leading = [...occurrences].sort((a, b) => a.index - b.index);
  const selected: AgentTagOccurrence[] = [];
  let cursor = 0;
  for (const occurrence of leading) {
    const between = prompt.slice(cursor, occurrence.index);
    if (between.trim().length > 0) break;
    selected.push(occurrence);
    cursor = occurrence.index + occurrence.rawText.length;
  }
  return selected;
}

function isEmailTag(prompt: string, index: number, rawLength: number): boolean {
  const before = prompt.slice(0, index);
  if (!EMAIL_LOCAL_RE.test(before)) return false;
  const after = prompt.slice(index + rawLength);
  return EMAIL_DOMAIN_RE.test(after);
}

function isIgnoredIndex(index: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

function urlRanges(prompt: string): Array<[number, number]> {
  return [...prompt.matchAll(URL_RE)].map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length]);
}

/** A `[@name](/u/<uuid>)` or `[@name](/projects/<uuid>)` token tags a person or project, never an agent. */
function mentionRanges(prompt: string): Array<[number, number]> {
  return [...prompt.matchAll(CHAT_MENTION_RE)].map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length]);
}

function codeRanges(prompt: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let i = 0;
  while (i < prompt.length) {
    if (prompt.startsWith("```", i)) {
      const end = prompt.indexOf("```", i + 3);
      const rangeEnd = end >= 0 ? end + 3 : prompt.length;
      ranges.push([i, rangeEnd]);
      i = rangeEnd;
      continue;
    }
    if (prompt[i] === "`") {
      const end = prompt.indexOf("`", i + 1);
      const rangeEnd = end >= 0 ? end + 1 : prompt.length;
      ranges.push([i, rangeEnd]);
      i = rangeEnd;
      continue;
    }
    i++;
  }
  return ranges;
}
