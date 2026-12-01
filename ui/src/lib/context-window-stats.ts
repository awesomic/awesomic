import {
  type AgentEventEnvelope,
  type AgentProvider,
  type CompactBoundaryMetrics,
  isContextCompactionErrorPayload,
  type SessionSkill,
} from "../api/agent-session";
import { KIMI_K3_MODEL_ID } from "./agent-models";
import type { ContextCompactionState } from "./context-compaction-state";

export interface ContextWindowStats {
  usedTokens: number;
  maxTokens: number;
  usedPercent: number;
  usedLabel: string;
  maxLabel: string;
  percentLabel: string;
  omittedToolResultTokens: number;
  omittedToolResultLabel: string | null;
  omittedToolResultCount: number;
  latestUsage: ContextWindowLatestUsage | null;
  pricingThreshold: ContextWindowPricingThreshold | null;
  segments: readonly ContextWindowSegment[];
  tone: "neutral" | "warning" | "danger";
  /** Page-owned compaction view model carried through the existing context popover. */
  compaction?: {
    state: ContextCompactionState;
    latestReceipt: ContextCompactionReceiptEstimate | null;
  };
}

export interface ContextWindowSegment {
  id: "system" | "chat" | "skills" | "design_md";
  label: "System" | "Chat" | "Skills" | "Design.md";
  tokens: number;
  tokenLabel: string;
  percentOfWindow: number;
  percentLabel: string;
}

export interface ContextWindowLatestUsage {
  model: string | null;
  maxTokens: number;
  maxLabel: string;
  inputTokens: number;
  inputLabel: string;
  inputPercentOfWindow: number;
  inputPercentLabel: string;
  outputTokens: number | null;
  outputLabel: string | null;
  reasoningTokens: number | null;
  reasoningLabel: string | null;
  cacheReadInputTokens: number | null;
  cacheReadInputLabel: string | null;
}

export interface ContextWindowPricingThreshold {
  label: string;
  tokens: number;
  tokenLabel: string;
  active: boolean;
}

export interface ContextWindowEstimateOptions {
  charsPerToken?: number;
  systemOverheadTokens?: number;
  perEnvelopeOverheadTokens?: number;
  maxTokens?: number;
  modelId?: string;
  designMdContent?: string | null;
  skillContextContent?: string | readonly string[] | null;
}

type ContextWindowEnvelope = Pick<AgentEventEnvelope, "content"> &
  Partial<Pick<AgentEventEnvelope, "seq" | "createdAt">>;

export interface ContextCompactionReceiptEstimate {
  boundarySeq: number;
  summary: string;
  trigger: "manual" | "auto" | "deferred";
  requestId: string | null;
  createdAt: string;
  historicalBeforeTokens: number;
  historicalBeforeLabel: string;
  historicalAfterTokens: number;
  historicalAfterLabel: string;
  /** Server-measured accounting persisted on the boundary row; null on legacy rows. */
  metrics: CompactBoundaryMetrics | null;
}

const DEFAULT_CHARS_PER_TOKEN = 4;
const DEFAULT_SYSTEM_OVERHEAD_TOKENS = 1_200;
const DEFAULT_PER_ENVELOPE_OVERHEAD_TOKENS = 12;
const CLAUDE_CONTEXT_WINDOW_TOKENS = 200_000;
const CLAUDE_1M_CONTEXT_WINDOW_TOKENS = 1_000_000;
const LEGACY_CODEX_CONTEXT_WINDOW_TOKENS = 258_400;
const OPENCODE_GLM_5_2_CONTEXT_WINDOW_TOKENS = 1_000_000;
const OPENCODE_GLM_5_3_CONTEXT_WINDOW_TOKENS = 1_048_576;
const OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS = 1_048_576;
const GPT_5_CODEX_CONTEXT_WINDOW_TOKENS = 400_000;
const OPENAI_LONG_CONTEXT_WINDOW_TOKENS = 1_050_000;
const OPENAI_LONG_CONTEXT_PRICING_THRESHOLD_TOKENS = 272_000;
const OPENAI_LONG_CONTEXT_MODEL_IDS = new Set([
  "gpt-6-astra",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-luna",
  "gpt-5.5",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
]);
const LARGE_BINARY_STRING_MIN_CHARS = 4_096;

/**
 * Persisted provider-neutral usage is authoritative. Explicit skills stored on
 * user messages remain a compatibility fallback for sessions created before
 * usage events were exposed by the task-session endpoint.
 */
export function resolveLoadedSessionSkills(
  envelopes: readonly ContextWindowEnvelope[],
  persistedSkills: readonly SessionSkill[],
): SessionSkill[] {
  const resolved: SessionSkill[] = [];
  const seenIds = new Set<string>();
  const seenSlugs = new Set<string>();

  const append = (skill: SessionSkill): void => {
    const normalizedSlug = skill.slug.trim().toLowerCase();
    if (seenIds.has(skill.id) || seenSlugs.has(normalizedSlug)) return;
    seenIds.add(skill.id);
    seenSlugs.add(normalizedSlug);
    resolved.push(skill);
  };

  for (const skill of persistedSkills) append(skill);
  for (const envelope of envelopes) {
    const content = envelope.content;
    if (content.type !== "message" || content.role !== "user") continue;
    for (const skill of content.skills ?? []) append(skill);
  }
  return resolved;
}

export function contextWindowMaxTokensForProvider(provider: AgentProvider): number {
  if (provider === "opencode") return OPENCODE_GLM_5_2_CONTEXT_WINDOW_TOKENS;
  return provider === "codex" ? LEGACY_CODEX_CONTEXT_WINDOW_TOKENS : CLAUDE_CONTEXT_WINDOW_TOKENS;
}

export function contextWindowMaxTokensForModel(modelId: string, provider: AgentProvider): number {
  if (
    modelId.includes("[1m]") ||
    modelId === "claude-opus-5-5" ||
    modelId === "claude-opus-5" ||
    modelId === "claude-sonnet-5-5" ||
    modelId === "claude-sonnet-5" ||
    modelId === "claude-haiku-5-5" ||
    modelId === "claude-sonnet-4-6" ||
    modelId === "claude-fable-5-2" ||
    modelId === "claude-fable-5-1" ||
    modelId === "claude-fable-5"
  ) {
    return CLAUDE_1M_CONTEXT_WINDOW_TOKENS;
  }
  if (provider === "opencode" && modelId === "z-ai/glm-5.3") return OPENCODE_GLM_5_3_CONTEXT_WINDOW_TOKENS;
  if (provider === "opencode" && modelId === "z-ai/glm-5.2") return OPENCODE_GLM_5_2_CONTEXT_WINDOW_TOKENS;
  if (provider === "opencode" && modelId === KIMI_K3_MODEL_ID) {
    return OPENCODE_KIMI_K3_CONTEXT_WINDOW_TOKENS;
  }
  if (provider === "codex") {
    if (isOpenAiLongContextModel(modelId)) return OPENAI_LONG_CONTEXT_WINDOW_TOKENS;
    if (isGpt5CodexModel(modelId)) return GPT_5_CODEX_CONTEXT_WINDOW_TOKENS;
  }
  return contextWindowMaxTokensForProvider(provider);
}

export function contextWindowPricingThresholdForModel(modelId: string): number | null {
  return isOpenAiLongContextModel(modelId) ? OPENAI_LONG_CONTEXT_PRICING_THRESHOLD_TOKENS : null;
}

/**
 * After a compaction the model context is the recap summary, the recent turns
 * deliberately preserved before the boundary row, and turns after it. The
 * durable contract is sequence-based: array slicing from the boundary would
 * silently drop preserved messages whose seq is above compactedThroughSeq.
 */
function chatEnvelopesSinceLastCompaction(
  envelopes: readonly ContextWindowEnvelope[],
): readonly ContextWindowEnvelope[] {
  for (let i = envelopes.length - 1; i >= 0; i--) {
    const boundary = envelopes[i];
    if (boundary?.content.type !== "compact_boundary") continue;
    const compactedThroughSeq = boundary.content.compactedThroughSeq;
    const preservedBeforeBoundary = envelopes
      .slice(0, i)
      .filter(
        (envelope) =>
          isReceiptEligibleEnvelope(envelope) && typeof envelope.seq === "number" && envelope.seq > compactedThroughSeq,
      );
    return [boundary, ...preservedBeforeBoundary, ...envelopes.slice(i + 1)];
  }
  return envelopes;
}

/**
 * Build immutable historical receipts. Each estimate stops at its boundary, so
 * later transcript growth cannot rewrite the before/after values shown beside a
 * committed database fact.
 */
export function buildContextCompactionReceipts(
  envelopes: readonly ContextWindowEnvelope[],
  options: ContextWindowEstimateOptions = {},
): ContextCompactionReceiptEstimate[] {
  const receipts: ContextCompactionReceiptEstimate[] = [];
  let previousBoundary: { envelope: ContextWindowEnvelope; index: number; compactedThroughSeq: number } | undefined;

  for (let index = 0; index < envelopes.length; index += 1) {
    const boundary = envelopes[index];
    if (boundary?.content.type !== "compact_boundary") continue;
    const prefix = envelopes.slice(0, index);
    const priorBoundary = previousBoundary;
    const compactedThroughSeq = boundary.content.compactedThroughSeq;
    const beforeEnvelopes = priorBoundary
      ? [
          priorBoundary.envelope,
          ...prefix.filter(
            (envelope, prefixIndex) =>
              prefixIndex !== priorBoundary.index &&
              isReceiptEligibleEnvelope(envelope) &&
              typeof envelope.seq === "number" &&
              envelope.seq > priorBoundary.compactedThroughSeq,
          ),
        ]
      : prefix.filter(isReceiptEligibleEnvelope);
    const afterEnvelopes = [
      boundary,
      ...prefix.filter(
        (envelope) =>
          isReceiptEligibleEnvelope(envelope) && typeof envelope.seq === "number" && envelope.seq > compactedThroughSeq,
      ),
    ];
    const historicalBeforeTokens = estimateEnvelopePayloadTokens(beforeEnvelopes, options).tokens;
    const historicalAfterTokens = estimateEnvelopePayloadTokens(afterEnvelopes, options).tokens;

    receipts.push({
      boundarySeq: boundary.seq ?? index + 1,
      summary: boundary.content.summary,
      trigger: boundary.content.trigger,
      requestId: boundary.content.trigger === "deferred" ? (boundary.content.requestId ?? null) : null,
      createdAt: boundary.createdAt ?? "",
      historicalBeforeTokens,
      historicalBeforeLabel: formatContextTokenCount(historicalBeforeTokens),
      historicalAfterTokens,
      historicalAfterLabel: formatContextTokenCount(historicalAfterTokens),
      metrics: boundary.content.metrics ?? null,
    });
    previousBoundary = {
      envelope: boundary,
      index,
      compactedThroughSeq: boundary.content.compactedThroughSeq,
    };
  }

  return receipts;
}

export function buildContextWindowStats(
  envelopes: readonly ContextWindowEnvelope[],
  provider: AgentProvider,
  options: ContextWindowEstimateOptions = {},
): ContextWindowStats | null {
  const hasDesignMdContext = hasUsableText(options.designMdContent);
  const hasSkillContext = hasSkillContextContent(options.skillContextContent);
  if (!envelopes.some(hasEstimatePayload) && !hasDesignMdContext && !hasSkillContext) return null;

  const maxTokens = options.maxTokens ?? contextWindowMaxTokensForProvider(provider);
  const chatEstimate = estimateEnvelopePayloadTokens(chatEnvelopesSinceLastCompaction(envelopes), options);
  const segments = buildContextWindowSegments(maxTokens, options, chatEstimate.tokens);
  const usedTokens = segments.reduce((sum, segment) => sum + segment.tokens, 0);
  const usedPercent = maxTokens > 0 ? (usedTokens / maxTokens) * 100 : 0;
  const latestUsage = latestLifecycleUsage(envelopes, provider, maxTokens);
  const pricingThresholdTokens = contextWindowPricingThresholdForModel(latestUsage?.model ?? options.modelId ?? "");
  const pricingThreshold =
    pricingThresholdTokens === null
      ? null
      : {
          label: "OpenAI long-context pricing",
          tokens: pricingThresholdTokens,
          tokenLabel: formatContextTokenCount(pricingThresholdTokens),
          active:
            usedTokens > pricingThresholdTokens ||
            (latestUsage?.inputTokens !== undefined && latestUsage.inputTokens > pricingThresholdTokens),
        };

  return {
    usedTokens,
    maxTokens,
    usedPercent,
    usedLabel: formatContextTokenCount(usedTokens),
    maxLabel: formatContextTokenCount(maxTokens),
    percentLabel: `${usedPercent.toFixed(1)}%`,
    omittedToolResultTokens: chatEstimate.omittedTokens,
    omittedToolResultLabel: chatEstimate.omittedTokens > 0 ? formatContextTokenCount(chatEstimate.omittedTokens) : null,
    omittedToolResultCount: chatEstimate.omittedCount,
    latestUsage,
    pricingThreshold,
    segments,
    tone: usedPercent >= 90 ? "danger" : usedPercent >= 70 ? "warning" : "neutral",
  };
}

export function shouldShowContextWindowStats(
  stats: ContextWindowStats | null | undefined,
): stats is ContextWindowStats {
  return stats !== null && stats !== undefined;
}

export function estimateContextTokensFromEnvelopes(
  envelopes: readonly ContextWindowEnvelope[],
  options: ContextWindowEstimateOptions = {},
): number {
  const systemOverheadTokens = options.systemOverheadTokens ?? DEFAULT_SYSTEM_OVERHEAD_TOKENS;
  const chatTokens = estimateEnvelopePayloadTokens(envelopes, options).tokens;
  const skillTokens = estimateSkillContextTokens(options.skillContextContent, options);
  const designMdTokens = estimateTextTokens(options.designMdContent ?? "", options);

  return Math.max(0, systemOverheadTokens + chatTokens + skillTokens + designMdTokens);
}

function buildContextWindowSegments(
  maxTokens: number,
  options: ContextWindowEstimateOptions,
  chatTokens: number,
): ContextWindowSegment[] {
  return [
    buildSegment("system", "System", options.systemOverheadTokens ?? DEFAULT_SYSTEM_OVERHEAD_TOKENS, maxTokens),
    buildSegment("chat", "Chat", chatTokens, maxTokens),
    buildSegment("skills", "Skills", estimateSkillContextTokens(options.skillContextContent, options), maxTokens),
    buildSegment("design_md", "Design.md", estimateTextTokens(options.designMdContent ?? "", options), maxTokens),
  ].filter((segment) => segment.tokens > 0);
}

function buildSegment(
  id: ContextWindowSegment["id"],
  label: ContextWindowSegment["label"],
  tokens: number,
  maxTokens: number,
): ContextWindowSegment {
  const safeTokens = Math.max(0, Math.round(tokens));
  const percentOfWindow = maxTokens > 0 ? Math.min(100, (safeTokens / maxTokens) * 100) : 0;
  return {
    id,
    label,
    tokens: safeTokens,
    tokenLabel: formatContextTokenCount(safeTokens),
    percentOfWindow,
    percentLabel: `${percentOfWindow.toFixed(1)}%`,
  };
}

function estimateEnvelopePayloadTokens(
  envelopes: readonly ContextWindowEnvelope[],
  options: ContextWindowEstimateOptions,
): { tokens: number; omittedTokens: number; omittedCount: number } {
  const charsPerToken = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  const perEnvelopeOverheadTokens = options.perEnvelopeOverheadTokens ?? DEFAULT_PER_ENVELOPE_OVERHEAD_TOKENS;
  const estimatePayloads = envelopes.filter(hasEstimatePayload);
  const payloadStats = estimatePayloads.reduce(
    (sum, envelope) => {
      const next = payloadTextStats(envelope.content);
      return {
        countedChars: sum.countedChars + next.countedChars,
        omittedChars: sum.omittedChars + next.omittedChars,
        omittedCount: sum.omittedCount + next.omittedCount,
      };
    },
    { countedChars: 0, omittedChars: 0, omittedCount: 0 },
  );
  const payloadChars = payloadStats.countedChars;
  const payloadTokens = Math.ceil(payloadChars / Math.max(1, charsPerToken));
  const envelopeTokens = estimatePayloads.length * perEnvelopeOverheadTokens;
  const omittedTokens = Math.ceil(payloadStats.omittedChars / Math.max(1, charsPerToken));

  return {
    tokens: Math.max(0, envelopeTokens + payloadTokens),
    omittedTokens: Math.max(0, omittedTokens),
    omittedCount: payloadStats.omittedCount,
  };
}

function estimateSkillContextTokens(
  content: ContextWindowEstimateOptions["skillContextContent"],
  options: ContextWindowEstimateOptions,
): number {
  if (Array.isArray(content)) {
    return content.reduce((sum, item) => sum + estimateTextTokens(item, options), 0);
  }
  return typeof content === "string" ? estimateTextTokens(content, options) : 0;
}

function estimateTextTokens(text: string, options: ContextWindowEstimateOptions): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const charsPerToken = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
  return Math.ceil(trimmed.length / Math.max(1, charsPerToken));
}

export function formatContextTokenCount(tokens: number): string {
  const safe = Math.max(0, Math.round(tokens));
  if (safe >= 1_000_000) {
    const decimals = safe < 2_000_000 && safe % 100_000 !== 0 ? 2 : 1;
    return `${(safe / 1_000_000).toFixed(decimals)}M`;
  }
  if (safe >= 1_000) return `${(safe / 1_000).toFixed(1)}k`;
  return String(safe);
}

function payloadTextStats(payload: AgentEventEnvelope["content"]): SerializedTextStats {
  switch (payload.type) {
    case "message":
    case "thinking":
      return counted(payload.text.length);
    case "tool_use":
      // Route the input through the same large-blob-aware estimator used for
      // tool_result output so a tool call carrying a base64 image / huge HTML
      // payload is omitted, not fully JSON.stringified on every SSE frame.
      return addStats(counted(payload.toolName.length), safeEstimatedSerializedLength(payload.input));
    case "tool_result":
      return addStats(counted(payload.toolUseId.length), safeEstimatedSerializedLength(payload.output));
    case "agent_question":
      return counted(
        payload.header.length +
          payload.question.length +
          payload.options.reduce((sum, option) => sum + option.label.length + option.description.length, 0) +
          (payload.freeText?.length ?? 0),
      );
    case "agent_answer":
      return counted(
        payload.text.length +
          payload.selectedOptions.reduce((sum, option) => sum + option.label.length + option.description.length, 0) +
          (payload.freeText?.length ?? 0),
      );
    case "file_write":
      return counted(payload.path.length + payload.mimeType.length + String(payload.size).length);
    case "sub_agent":
      return counted(payload.kind.length + payload.agentName.length + payload.subagentId.length);
    case "error":
      return counted(payload.message.length);
    case "lifecycle":
      return counted(payload.status.length);
    case "compact_boundary":
      // After compaction the recap summary is what occupies the model context.
      return counted(payload.summary.length);
    case "model_fallback":
      return counted(
        payload.trigger.length +
          payload.originalModel.length +
          payload.fallbackModel.length +
          (payload.category?.length ?? 0) +
          (payload.explanation?.length ?? 0),
      );
    case "tool_summary":
      return counted(payload.summary.length + payload.precedingToolUseIds.reduce((sum, id) => sum + id.length, 0));
    case "boot_note":
      return counted(0);
    default: {
      const _never: never = payload;
      return counted(safeSerializedLength(_never));
    }
  }
}

function hasEstimatePayload(envelope: ContextWindowEnvelope): boolean {
  return (
    envelope.content.type !== "lifecycle" &&
    !(envelope.content.type === "error" && isContextCompactionErrorPayload(envelope.content))
  );
}

function isReceiptEligibleEnvelope(envelope: ContextWindowEnvelope): boolean {
  return envelope.content.type !== "lifecycle" && envelope.content.type !== "compact_boundary";
}

function hasUsableText(text: string | null | undefined): boolean {
  return typeof text === "string" && text.trim().length > 0;
}

function hasSkillContextContent(content: ContextWindowEstimateOptions["skillContextContent"]): boolean {
  if (Array.isArray(content)) return content.some(hasUsableText);
  return typeof content === "string" ? hasUsableText(content) : false;
}

function safeSerializedLength(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (value === null || value === undefined) return 0;
  try {
    return JSON.stringify(value).length;
  } catch {
    return String(value).length;
  }
}

interface SerializedTextStats {
  countedChars: number;
  omittedChars: number;
  omittedCount: number;
}

function counted(countedChars: number): SerializedTextStats {
  return { countedChars, omittedChars: 0, omittedCount: 0 };
}

function omitted(omittedChars: number): SerializedTextStats {
  return { countedChars: 64, omittedChars, omittedCount: 1 };
}

function addStats(...stats: SerializedTextStats[]): SerializedTextStats {
  return stats.reduce(
    (sum, item) => ({
      countedChars: sum.countedChars + item.countedChars,
      omittedChars: sum.omittedChars + item.omittedChars,
      omittedCount: sum.omittedCount + item.omittedCount,
    }),
    counted(0),
  );
}

function safeEstimatedSerializedLength(value: unknown): SerializedTextStats {
  if (typeof value === "string")
    return isLikelyLargeBinaryString(value) ? omitted(value.length) : counted(value.length);
  if (value === null || value === undefined) return counted(0);
  if (Array.isArray(value)) {
    return addStats(...value.map(safeEstimatedSerializedLength), counted(value.length * 2));
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    return addStats(
      counted(entries.reduce((sum, [key]) => sum + key.length + 4, 2)),
      ...entries.map(([, item]) => safeEstimatedSerializedLength(item)),
    );
  }
  return counted(String(value).length);
}

function isLikelyLargeBinaryString(value: string): boolean {
  if (value.length < LARGE_BINARY_STRING_MIN_CHARS) return false;
  const sample = value.slice(0, 512);
  if (sample.startsWith("data:image/")) return true;
  return /^[A-Za-z0-9+/=\r\n]+$/.test(sample) && !/\s{2,}/.test(sample);
}

function latestLifecycleUsage(
  envelopes: readonly ContextWindowEnvelope[],
  provider: AgentProvider,
  fallbackMaxTokens: number,
): ContextWindowLatestUsage | null {
  for (let i = envelopes.length - 1; i >= 0; i--) {
    const payload = envelopes[i]?.content;
    if (payload?.type !== "lifecycle" || !payload.usage || typeof payload.usage.inputTokens !== "number") continue;
    const model = payload.usage.model ?? null;
    const usageProvider = model ? providerForModelId(model, provider) : provider;
    const maxTokens = model ? contextWindowMaxTokensForModel(model, usageProvider) : fallbackMaxTokens;
    const inputTokens = Math.max(0, Math.round(payload.usage.inputTokens));
    const inputPercentOfWindow = maxTokens > 0 ? (inputTokens / maxTokens) * 100 : 0;
    const outputTokens = optionalTokenCount(payload.usage.outputTokens);
    const reasoningTokens = optionalTokenCount(payload.usage.reasoningTokens);
    const cacheReadInputTokens = optionalTokenCount(payload.usage.cacheReadInputTokens);
    return {
      model,
      maxTokens,
      maxLabel: formatContextTokenCount(maxTokens),
      inputTokens,
      inputLabel: formatContextTokenCount(inputTokens),
      inputPercentOfWindow,
      inputPercentLabel: `${inputPercentOfWindow.toFixed(1)}%`,
      outputTokens,
      outputLabel: outputTokens === null ? null : formatContextTokenCount(outputTokens),
      reasoningTokens,
      reasoningLabel: reasoningTokens === null ? null : formatContextTokenCount(reasoningTokens),
      cacheReadInputTokens,
      cacheReadInputLabel: cacheReadInputTokens === null ? null : formatContextTokenCount(cacheReadInputTokens),
    };
  }
  return null;
}

function optionalTokenCount(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : null;
}

function isOpenAiLongContextModel(modelId: string): boolean {
  return OPENAI_LONG_CONTEXT_MODEL_IDS.has(modelId) || modelId.startsWith("gpt-5.5-");
}

function isGpt5CodexModel(modelId: string): boolean {
  return modelId === "gpt-5-codex" || modelId.startsWith("gpt-5-codex-") || modelId === "gpt-5.3-codex";
}

function providerForModelId(modelId: string, fallback: AgentProvider): AgentProvider {
  if (modelId.startsWith("claude-")) return "claude";
  if (modelId.startsWith("gpt-") || modelId.includes("codex")) return "codex";
  if (modelId.startsWith("z-ai/")) return "opencode";
  return fallback;
}
