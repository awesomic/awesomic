import type { AgentEventEnvelope, AgentProvider } from "../api/agent-session";
import type { AgentModelPickerGroup } from "./agent-model-toggles";
import {
  type AgentModelId,
  getAgentModelOption,
  getDefaultAgentModelForProvider,
  RETIRED_MODEL_SUCCESSORS,
} from "./agent-models";
import { CHAT_MENTION_RE } from "./chat-mentions";
import { runtimeModelLabel } from "./runtime-model-label";
import { isStoppedSubAgent } from "./sub-agent-status";

export type AgentFusionProvider = Extract<AgentProvider, "claude" | "codex">;

interface AgentFusionMention {
  provider: AgentFusionProvider;
  rawText: string;
  index: number;
  model?: string;
}

export type AgentFusionTextSegment =
  | { kind: "text"; text: string; index: number }
  | { kind: "mention"; text: string; provider: AgentFusionProvider; model?: string; index: number };

export interface AgentFusionMentionToken {
  start: number;
  end: number;
  query: string;
}

export interface AgentFusionParticipant {
  key: string;
  subagentId: string;
  provider: AgentFusionProvider;
  label: string;
  modelLabel: string;
  executionProvider: AgentProvider | null;
  executionModel: string | null;
  mode: "read_only" | "workspace_write";
  status: "running" | "completed" | "failed" | "stopped";
  summary: string;
  finalAnswer: string | null;
  envelopes: readonly AgentEventEnvelope[];
}

const AGENT_FUSION_HANDLES = ["codex", "claude"] as const;

// Mirror of the backend tag parser in
// `worker-engine/src/agent/agent-call/agent-tags.ts` (TAG_RE / URL_RE / EMAIL_* /
// isEmailTag / codeRanges / urlRanges / mentionRanges). Separate Bun/Vite packages
// can't share a module, so the suppression rules (emails, URLs, inline + fenced
// code, person/project mention tokens) MUST stay byte-identical. Slash-qualified models are part of the grammar; `:mode` is NOT
// and renders as literal text. See the helpers registry.
const TAG_RE = /@([a-z][a-z0-9_-]*)(\/[^\s,;!?()[\]{}<>:"'`—–]*)?/g;
const URL_RE = /https?:\/\/[^\s<>"'`)\]]+/g;
const EMAIL_LOCAL_RE = /[\w.!#$%&'*+/=?^`{|}~-]$/;
const EMAIL_DOMAIN_RE = /^(?:[\w-]+|\.[\w-]+)(?:\.[\w-]+)*\b/;
const AGENT_FUSION_HANDLE_SET = new Set<string>(AGENT_FUSION_HANDLES);

export function parseAgentFusionMentions(text: string): AgentFusionMention[] {
  const ignoredRanges = [...codeRanges(text), ...urlRanges(text), ...mentionRanges(text)];
  const mentions: AgentFusionMention[] = [];
  for (const match of text.matchAll(TAG_RE)) {
    const rawText = trimTrailingTagPunctuation(match[0]);
    const rawHandle = match[1] ?? "";
    const qualifiedModel = match[2];
    const typedModel = qualifiedModel !== undefined ? rawText.slice(rawText.indexOf("/") + 1) : undefined;
    // Same as the worker parser: a tag naming a retired model runs its successor.
    const model = typedModel !== undefined ? (RETIRED_MODEL_SUCCESSORS.get(typedModel) ?? typedModel) : undefined;
    const index = match.index ?? 0;
    if (!isAgentFusionProvider(rawHandle)) continue;
    if (isIgnoredIndex(index, ignoredRanges) || isEmailTag(text, index, rawText.length)) continue;
    mentions.push({
      provider: rawHandle,
      rawText,
      index,
      ...(qualifiedModel !== undefined ? { model: model ?? "" } : {}),
    });
  }
  return mentions;
}

function trimTrailingTagPunctuation(rawText: string): string {
  return rawText.replace(/\.+$/, "");
}

export function segmentAgentFusionMentions(text: string): AgentFusionTextSegment[] {
  const mentions = parseAgentFusionMentions(text);
  if (mentions.length === 0) return [{ kind: "text", text, index: 0 }];

  const segments: AgentFusionTextSegment[] = [];
  let cursor = 0;
  mentions.forEach((mention, index) => {
    if (mention.index > cursor) segments.push({ kind: "text", text: text.slice(cursor, mention.index), index: cursor });
    segments.push({
      kind: "mention",
      text: mention.rawText,
      provider: mention.provider,
      ...(mention.model !== undefined ? { model: mention.model } : {}),
      index: mention.index,
    });
    cursor = mention.index + mention.rawText.length;
    if (index === mentions.length - 1 && cursor < text.length) {
      segments.push({ kind: "text", text: text.slice(cursor), index: cursor });
    }
  });
  return segments;
}

export function findAgentFusionMentionToken(text: string, cursor: number): AgentFusionMentionToken | null {
  const boundedCursor = Math.max(0, Math.min(cursor, text.length));
  const beforeCursor = text.slice(0, boundedCursor);
  const start = beforeCursor.search(/(?:^|\s)@[a-z0-9_-]*$/i);
  if (start < 0) return null;
  const atIndex = beforeCursor.indexOf("@", start);
  if (atIndex < 0 || isEmailTag(text, atIndex, boundedCursor - atIndex)) return null;

  const afterCursor = text.slice(boundedCursor);
  const trailing = /^[a-z0-9_-]*/i.exec(afterCursor)?.[0] ?? "";
  const end = boundedCursor + trailing.length;
  const query = text.slice(atIndex + 1, end).toLowerCase();
  return { start: atIndex, end, query };
}

/**
 * The tag the composer inserts: bare `@codex` runs the provider default; a picked model is
 * slash-qualified (`@codex/gpt-6.1-sol`), the canonical form `TAG_RE` reads as that model.
 */
export function agentFusionTag(provider: AgentFusionProvider, model?: string): string {
  return model ? `@${provider}/${model}` : `@${provider}`;
}

export function replaceAgentFusionMentionToken(
  text: string,
  token: AgentFusionMentionToken,
  provider: AgentFusionProvider,
  model?: string,
): { value: string; cursor: number } {
  const mention = agentFusionTag(provider, model);
  const value = `${text.slice(0, token.start)}${mention} ${text.slice(token.end).replace(/^\s*/, "")}`;
  return { value, cursor: token.start + mention.length + 1 };
}

export function getAgentFusionSuggestions(query: string): AgentFusionProvider[] {
  return AGENT_FUSION_HANDLES.filter((handle) => handle.includes(query.toLowerCase()));
}

/** One model an `@codex` / `@claude` tag can name. */
export interface AgentFusionModelChoice {
  id: AgentModelId;
  label: string;
  /** The model a bare tag runs. */
  isDefault: boolean;
}

/**
 * The models the "@" menu offers for one Fusion provider: that provider's rows of the
 * composer model picker (`agentModelPickerGroups`, so the user's toggles and the team
 * allowlist apply the same way), in catalog order, the provider default marked.
 * A tag runs only on its own provider's models, so no other group is offered.
 */
export function agentFusionModelChoices(
  provider: AgentFusionProvider,
  pickerGroups: readonly AgentModelPickerGroup[],
): AgentFusionModelChoice[] {
  const defaultModel = getDefaultAgentModelForProvider(provider);
  const group = pickerGroups.find((candidate) => candidate.provider === provider);
  return (group?.rows ?? [])
    .filter((row) => !row.hiddenSelected)
    .map(({ option }) => ({ id: option.id, label: option.label, isDefault: option.id === defaultModel }));
}

export function agentFusionMentionLabel(segment: Extract<AgentFusionTextSegment, { kind: "mention" }>): string {
  if (!segment.model) return segment.text;
  const option = getAgentModelOption(segment.model);
  const modelLabel = option.id === segment.model && option.provider === segment.provider ? option.label : segment.model;
  return `@${segment.provider} · ${modelLabel}`;
}

export function buildAgentFusionParticipants(envelopes: readonly AgentEventEnvelope[]): AgentFusionParticipant[] {
  const entries = new Map<string, AgentEventEnvelope[]>();
  for (const envelope of envelopes) {
    const subagentId = envelope.subagentId ?? subagentIdFromPayload(envelope);
    if (!subagentId) continue;
    const existing = entries.get(subagentId);
    if (existing) existing.push(envelope);
    else entries.set(subagentId, [envelope]);
  }

  const counts: Partial<Record<AgentFusionProvider, number>> = {};
  const participants: AgentFusionParticipant[] = [];
  for (const [subagentId, participantEnvelopes] of entries) {
    const provider = fusionProviderOfSubagentId(subagentId);
    if (!provider) continue;

    const nextCount = (counts[provider] ?? 0) + 1;
    counts[provider] = nextCount;
    const model = latestParticipantModel(participantEnvelopes) ?? getDefaultAgentModelForProvider(provider);
    const execution = latestParticipantExecution(participantEnvelopes);
    const modelLabel = agentFusionModelLabel(model);
    const status = participantStatus(participantEnvelopes);
    const mode = participantEnvelopes.some((envelope) => envelope.content.type === "file_write")
      ? "workspace_write"
      : "read_only";

    participants.push({
      key: subagentId,
      subagentId,
      provider,
      label: `${provider === "claude" ? "Claude" : "Codex"} #${nextCount}`,
      modelLabel,
      executionProvider: execution?.provider ?? null,
      executionModel: execution?.model ?? null,
      mode,
      status,
      summary: participantSummary(participantEnvelopes),
      finalAnswer: latestAssistantText(participantEnvelopes),
      envelopes: participantEnvelopes,
    });
  }
  return participants;
}

function isAgentFusionProvider(value: string): value is AgentFusionProvider {
  return AGENT_FUSION_HANDLE_SET.has(value);
}

/** A Fusion child's id names its provider; any other subagent id (a Claude Task, a background job) is not Fusion. */
export function fusionProviderOfSubagentId(subagentId: string): AgentFusionProvider | null {
  if (subagentId.startsWith("codex-")) return "codex";
  if (subagentId.startsWith("claude-")) return "claude";
  return null;
}

export function agentFusionModelLabel(model: string): string {
  const known = getAgentModelOption(model);
  if (known.id === model) return known.label;
  if (model === "claude-opus-4-8") return "Opus 4.8";
  if (model === "claude-opus-4-7") return "Opus 4.7";
  // Replay-only catalog rows (GPT-5.5, Opus 5, Sonnet 4.6, …) keep naming the model that ran.
  return runtimeModelLabel(model);
}

function latestParticipantModel(envelopes: readonly AgentEventEnvelope[]): string | null {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = envelopes[index];
    if (!envelope) continue;
    const payload = envelope.content;
    if (payload.type === "sub_agent" && payload.model) return payload.model;
    if (payload.type === "message" && payload.model) return payload.model;
    if (payload.type === "model_fallback") return payload.fallbackModel;
  }
  return null;
}

function latestParticipantExecution(
  envelopes: readonly AgentEventEnvelope[],
): { provider: AgentProvider; model: string | null } | null {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const payload = envelopes[index]?.content;
    if (payload?.type !== "sub_agent" || !payload.executionProvider) continue;
    return { provider: payload.executionProvider, model: payload.executionModel ?? null };
  }
  return null;
}

function participantStatus(envelopes: readonly AgentEventEnvelope[]): AgentFusionParticipant["status"] {
  // The terminal `sub_agent` lifecycle event is authoritative: a child that
  // emitted `completed` stays completed even if it recovered from a mid-run tool
  // error. A transient `isError` tool_result is NOT a participant failure — only
  // a terminal `errored` (or a hard `error` envelope before any terminal) is.
  // Checking `isError` first re-introduces the "both Fusion children show failed
  // despite completing" bug (seen in Production).
  const startedIds = new Set<string>();
  const completedIds = new Set<string>();
  let erroredTerminal = false;
  let stoppedTerminal = false;
  for (const envelope of envelopes) {
    if (envelope.content.type !== "sub_agent") continue;
    if (envelope.content.kind === "started") startedIds.add(envelope.content.subagentId);
    else if (envelope.content.kind === "completed") completedIds.add(envelope.content.subagentId);
    else if (isStoppedSubAgent(envelope.content)) stoppedTerminal = true;
    else if (envelope.content.kind === "errored") erroredTerminal = true;
  }
  if (erroredTerminal) return "failed";
  // The user stopped it: a neutral end, not a failure.
  if (stoppedTerminal) return "stopped";
  if (startedIds.size > 0) {
    return [...startedIds].every((subagentId) => completedIds.has(subagentId)) ? "completed" : "running";
  }

  // No sub_agent lifecycle envelopes for this participant (live partial stream or
  // a hard session error before any terminal). A hard `error` envelope is a real
  // failure; transient `isError` tool_results are not. Otherwise resolve by
  // tool_use/result pairing.
  if (envelopes.some((envelope) => envelope.content.type === "error")) return "failed";
  const toolUseIds = new Set<string>();
  const resultIds = new Set<string>();
  for (const envelope of envelopes) {
    if (envelope.content.type === "tool_use") toolUseIds.add(envelope.content.toolUseId);
    if (envelope.content.type === "tool_result") resultIds.add(envelope.content.toolUseId);
  }
  if ([...toolUseIds].some((toolUseId) => !resultIds.has(toolUseId))) return "running";
  return "completed";
}

function participantSummary(envelopes: readonly AgentEventEnvelope[]): string {
  let toolCount = 0;
  let fileCount = 0;
  let noteCount = 0;
  for (const envelope of envelopes) {
    if (envelope.content.type === "tool_use") toolCount += 1;
    if (envelope.content.type === "file_write" && envelope.content.deletedAt == null) fileCount += 1;
    if (envelope.content.type === "thinking") noteCount += 1;
  }
  const parts: string[] = [];
  if (toolCount > 0) parts.push(`${toolCount} ${toolCount === 1 ? "step" : "steps"}`);
  if (fileCount > 0) parts.push(`${fileCount} ${fileCount === 1 ? "file" : "files"}`);
  if (noteCount > 0) parts.push(`${noteCount} ${noteCount === 1 ? "note" : "notes"}`);
  return parts.length > 0 ? parts.join(", ") : "No tool activity";
}

function latestAssistantText(envelopes: readonly AgentEventEnvelope[]): string | null {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const payload = envelopes[index]?.content;
    if (payload?.type === "message" && payload.role === "assistant" && payload.text.trim()) {
      return payload.text.trim();
    }
  }
  return null;
}

function subagentIdFromPayload(envelope: AgentEventEnvelope): string | null {
  const payload = envelope.content;
  if ("subagentId" in payload && typeof payload.subagentId === "string") return payload.subagentId;
  return null;
}

function isEmailTag(text: string, index: number, rawLength: number): boolean {
  const before = text.slice(0, index);
  if (!EMAIL_LOCAL_RE.test(before)) return false;
  const after = text.slice(index + rawLength);
  return EMAIL_DOMAIN_RE.test(after);
}

function isIgnoredIndex(index: number, ranges: ReadonlyArray<readonly [number, number]>): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

function urlRanges(text: string): Array<[number, number]> {
  return [...text.matchAll(URL_RE)].map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length]);
}

/** A `[@name](/u/<uuid>)` or `[@name](/projects/<uuid>)` token tags a person or project, never an agent. */
function mentionRanges(text: string): Array<[number, number]> {
  return [...text.matchAll(CHAT_MENTION_RE)].map((match) => [match.index ?? 0, (match.index ?? 0) + match[0].length]);
}

function codeRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < text.length) {
    if (text.startsWith("```", index)) {
      const end = text.indexOf("```", index + 3);
      const rangeEnd = end >= 0 ? end + 3 : text.length;
      ranges.push([index, rangeEnd]);
      index = rangeEnd;
      continue;
    }
    if (text[index] === "`") {
      const end = text.indexOf("`", index + 1);
      const rangeEnd = end >= 0 ? end + 1 : text.length;
      ranges.push([index, rangeEnd]);
      index = rangeEnd;
      continue;
    }
    index += 1;
  }
  return ranges;
}
