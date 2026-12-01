import type { AgentEventEnvelope, AgentEventPayload, AgentProvider, AgentSessionStatus } from "@/api/agent-session";
import { type AgentSessionTimeline, buildAgentSessionTimeline } from "./agent-session-timeline";
import { isProjectChatDeliveryInput } from "./project-chats";

type AgentLifecyclePayload = Extract<AgentEventPayload, { type: "lifecycle" }>;

export interface AgentRunUsageStats {
  // exactOptionalPropertyTypes: lifecycle payload comes in as `... | undefined`
  // per field, so the explicit `| undefined` is required (otherwise the
  // optional `?` would forbid undefined values).
  model?: string | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  cacheReadInputTokens?: number | undefined;
  cacheCreationInputTokens?: number | undefined;
  reasoningTokens?: number | undefined;
  costUsd?: number | undefined;
}

export interface AgentRunStats {
  status: AgentSessionStatus | "idle";
  isTerminal: boolean;
  toolCount: number;
  messageCount: number;
  fileCount: number;
  thinkingCount: number;
  startedAtLabel: string | null;
  totalLabel: string | null;
  usage: AgentRunUsageStats | null;
  authSource: NonNullable<AgentLifecyclePayload["authSource"]> | null;
  authProvider: NonNullable<AgentLifecyclePayload["provider"]> | null;
  /** The turn `authSource` describes — its session and root message — for the owner-only provenance lookup. */
  authTurn: { sessionId: string; messageId: string } | null;
  effectiveProvider: AgentProvider | null;
  effectiveModel: string | null;
}

const TERMINAL_STATUSES = new Set<AgentSessionStatus>(["idle", "interrupted", "error", "archived"]);

export function buildAgentRunStats(
  envelopes: readonly AgentEventEnvelope[],
  // Callers that already built the timeline (the chat view re-uses it for
  // per-envelope elapsed labels) pass it in so we don't walk the envelope list
  // a second time on every SSE frame. Omit it for the stand-alone case.
  timeline: AgentSessionTimeline = buildAgentSessionTimeline(envelopes),
): AgentRunStats {
  // The chat store keeps `envelopes` seq-ascending by construction, so the copy
  // and full sort this did unconditionally were pure waste on every SSE frame —
  // and this function runs twice per frame. Check the order in one pass and pay
  // for a sort only when a caller really hands us an unordered list.
  const orderedEnvelopes = isSeqAscending(envelopes)
    ? envelopes
    : [...envelopes].sort((left, right) => left.seq - right.seq);
  let latestRootTurnIndex = -1;
  for (let index = orderedEnvelopes.length - 1; index >= 0; index -= 1) {
    const envelope = orderedEnvelopes[index];
    if (envelope?.content.type === "message" && envelope.content.role === "user" && !envelope.subagentId) {
      latestRootTurnIndex = index;
      break;
    }
  }
  const latestTurnEnvelopes = latestRootTurnIndex >= 0 ? orderedEnvelopes.slice(latestRootTurnIndex) : orderedEnvelopes;
  // Each of these used to copy the array just to read its last match. Walking
  // backwards finds the same envelope without allocating.
  const latestLifecycle = findLast(orderedEnvelopes, (envelope) => envelope.content.type === "lifecycle")?.content;
  let latestAuthLifecycleIndex = -1;
  for (let index = orderedEnvelopes.length - 1; index >= Math.max(latestRootTurnIndex, 0); index -= 1) {
    const content = orderedEnvelopes[index]?.content;
    if (content?.type === "lifecycle" && content.authSource && content.provider) {
      latestAuthLifecycleIndex = index;
      break;
    }
  }
  const latestAuthLifecycle =
    latestAuthLifecycleIndex >= 0 ? orderedEnvelopes[latestAuthLifecycleIndex]?.content : undefined;
  // The turn's selection is keyed by the root the person sent: their message, or
  // a question answer that queued its own turn — the pair the worker's
  // `parsePersistedRootAuthor` admits. The nearest one before the funding line
  // is the turn it describes.
  let authRoot: AgentEventEnvelope | undefined;
  for (let index = latestAuthLifecycleIndex; index >= 0; index -= 1) {
    const envelope = orderedEnvelopes[index];
    if (envelope && !envelope.subagentId && isPersonAuthoredTurnRoot(envelope.content)) {
      authRoot = envelope;
      break;
    }
  }
  const latestProviderInit = findLast(
    latestTurnEnvelopes,
    (envelope) => envelope.content.type === "lifecycle" && Boolean(envelope.content.providerInit),
  )?.content;
  const latestAssistantModel = findLast(
    latestTurnEnvelopes,
    (envelope) =>
      envelope.content.type === "message" &&
      envelope.content.role === "assistant" &&
      typeof envelope.content.model === "string",
  )?.content;
  const providerInitModel =
    latestProviderInit?.type === "lifecycle" && latestProviderInit.providerInit?.model
      ? latestProviderInit.providerInit.model
      : null;
  const assistantModel =
    latestAssistantModel?.type === "message" && typeof latestAssistantModel.model === "string"
      ? latestAssistantModel.model
      : null;
  const effectiveModel = providerInitModel ?? assistantModel;
  const status = latestLifecycle?.type === "lifecycle" ? latestLifecycle.status : "idle";
  // One pass instead of four separate `.filter().length` walks.
  const counts = countEnvelopes(envelopes);

  return {
    status,
    isTerminal: TERMINAL_STATUSES.has(status),
    toolCount: counts.toolCount,
    messageCount: counts.messageCount,
    fileCount: counts.fileCount,
    thinkingCount: counts.thinkingCount,
    startedAtLabel: timeline.startedAtLabel,
    totalLabel: timeline.totalLabel,
    usage: latestLifecycle?.type === "lifecycle" && latestLifecycle.usage ? latestLifecycle.usage : null,
    authSource:
      latestAuthLifecycle?.type === "lifecycle" && latestAuthLifecycle.authSource
        ? latestAuthLifecycle.authSource
        : null,
    authProvider:
      latestAuthLifecycle?.type === "lifecycle" && latestAuthLifecycle.provider ? latestAuthLifecycle.provider : null,
    authTurn: authRoot ? { sessionId: authRoot.sessionId, messageId: authRoot.id } : null,
    effectiveProvider:
      latestProviderInit?.type === "lifecycle" && latestProviderInit.providerInit
        ? latestProviderInit.providerInit.provider
        : assistantModel?.startsWith("cursor/")
          ? "cursor"
          : null,
    effectiveModel,
  };
}

export function formatRunTokenCount(value: number | undefined): string {
  return value === undefined ? "Not reported" : value.toLocaleString();
}

// Exhaustive Record so a new provider fails to compile here instead of silently
// inheriting another provider's label (OpenCode/GLM was shown as "via Codex").
const PROVIDER_DISPLAY_LABELS: Record<AgentProvider, string> = {
  claude: "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
};

export function formatModelName(model: string, provider: AgentProvider): string {
  return `${model} via ${PROVIDER_DISPLAY_LABELS[provider]}`;
}

function isPersonAuthoredTurnRoot(content: AgentEventPayload): boolean {
  return (content.type === "message" && content.role === "user") || content.type === "agent_answer";
}

/** True when `seq` never decreases — the chat store's standing invariant. */
function isSeqAscending(envelopes: readonly AgentEventEnvelope[]): boolean {
  for (let index = 1; index < envelopes.length; index += 1) {
    const previous = envelopes[index - 1];
    const current = envelopes[index];
    if (previous && current && current.seq < previous.seq) return false;
  }
  return true;
}

/** Last match, without copying or reversing the array. */
function findLast(
  envelopes: readonly AgentEventEnvelope[],
  predicate: (envelope: AgentEventEnvelope) => boolean,
): AgentEventEnvelope | undefined {
  for (let index = envelopes.length - 1; index >= 0; index -= 1) {
    const envelope = envelopes[index];
    if (envelope && predicate(envelope)) return envelope;
  }
  return undefined;
}

export interface AgentRunEnvelopeCounts {
  toolCount: number;
  messageCount: number;
  fileCount: number;
  thinkingCount: number;
}

/**
 * Whether the agent ever took a turn in this session: it replied, used a tool,
 * thought, wrote a file or started running. A session only people have written in
 * (a task a person assigned, before anyone asks the agent) has no run to report,
 * so its run footer stays hidden instead of claiming "completed · 0 tools".
 */
export function hasAgentTurnOutput(envelopes: readonly AgentEventEnvelope[]): boolean {
  return envelopes.some(({ content }) => {
    switch (content.type) {
      case "message":
        return content.role === "assistant";
      case "tool_use":
      case "thinking":
      case "file_write":
        return true;
      case "lifecycle":
        return content.status === "running";
      default:
        return false;
    }
  });
}

export function countEnvelopes(envelopes: readonly AgentEventEnvelope[]): AgentRunEnvelopeCounts {
  const counts: AgentRunEnvelopeCounts = { toolCount: 0, messageCount: 0, fileCount: 0, thinkingCount: 0 };
  for (const envelope of envelopes) {
    const content = envelope.content;
    switch (content.type) {
      case "tool_use":
        counts.toolCount += 1;
        break;
      case "message":
        // A cross-chat delivery's turn input is shown only as its labeled note.
        if (!isProjectChatDeliveryInput(content)) counts.messageCount += 1;
        break;
      case "file_write":
        // A deleted write is not a produced file; matches the previous filter.
        if (content.deletedAt === null || content.deletedAt === undefined) counts.fileCount += 1;
        break;
      case "thinking":
        counts.thinkingCount += 1;
        break;
      default:
        break;
    }
  }
  return counts;
}
