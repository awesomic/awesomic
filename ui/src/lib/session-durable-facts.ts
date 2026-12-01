import type { AgentEventEnvelope, AgentProvider, AgentSessionStatus, TaskSessionResponse } from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";
import { pickArtifactAtRange } from "../components/task/session-version-picker-helpers";
import {
  type AgentRunEnvelopeCounts,
  type AgentRunStats,
  buildAgentRunStats,
  countEnvelopes,
  hasAgentTurnOutput,
} from "./agent-run-stats";
import { buildAgentSessionTimeline } from "./agent-session-timeline";
import type { ContextCompactionState } from "./context-compaction-state";
import {
  buildContextCompactionReceipts,
  buildContextWindowStats,
  type ContextWindowEstimateOptions,
  type ContextWindowStats,
  formatContextTokenCount,
} from "./context-window-stats";
import { withoutReplayedToolGroups } from "./tool-group-replay";

type SessionVersion = TaskSessionResponse["versions"][number];
type LatestUsage = NonNullable<TaskSessionResponse["contextWindow"]>["latestUsage"];
type LatestCompaction = NonNullable<TaskSessionResponse["contextWindow"]>["latestCompaction"];
type RunCounts = TaskSessionResponse["runCounts"];

const TERMINAL_STATUSES = new Set<AgentSessionStatus>(["idle", "interrupted", "error", "archived"]);
/**
 * A settled chat still replays its newest rows up to this many seqs back: a
 * pending reply, recent image previews and used apps live only on the stream.
 */
export const SETTLED_REPLAY_SEQS = 300;

export function conversationHeadSeq(items: readonly TaskConversationItem[], sessionId: string): number {
  const epochIndex = epochForSession(items, sessionId);
  if (epochIndex === null) return 0;
  let head = 0;
  for (const item of items) {
    if (item.epochIndex !== epochIndex) continue;
    head = Math.max(head, item.type === "tool_group" ? item.toSeq : item.seq);
  }
  return head;
}

/**
 * The seq the chat stream resumes after once the first REST page is loaded.
 * A turn in flight: just before the newest root user message, so the live
 * turn replays from its root. A long turn can push that root out of the page,
 * so `sessionRootSeq` (`/session`'s newest version seq) names it too; with
 * neither, everything replays, since the Work Preview needs its root. Settled
 * (also after a failed refresh): the loaded root, but never more than
 * `SETTLED_REPLAY_SEQS` behind the loaded head. Nothing of the session
 * loaded: everything replays.
 */
export function resumeSeqFor(
  items: readonly TaskConversationItem[],
  sessionId: string,
  status: AgentSessionStatus | null,
  sessionRootSeq = 0,
): number {
  const epochIndex = epochForSession(items, sessionId);
  if (epochIndex === null || status === null) return 0;
  const head = conversationHeadSeq(items, sessionId);

  let newestRootUserSeq = 0;
  for (const item of items) {
    if (
      item.epochIndex === epochIndex &&
      item.type === "message" &&
      item.sourceSessionId === sessionId &&
      item.role === "user"
    ) {
      newestRootUserSeq = Math.max(newestRootUserSeq, item.seq);
    }
  }
  if (!TERMINAL_STATUSES.has(status)) return Math.max(newestRootUserSeq, sessionRootSeq, 1) - 1;
  return Math.max(newestRootUserSeq - 1, head - SETTLED_REPLAY_SEQS, 0);
}

/**
 * The seq up to which the loaded history draws the chat: live rows at or below
 * it are already on screen as REST rows. A settled chat's history owns
 * everything through its loaded head; the replay window `resumeSeqFor` opens
 * below it only feeds stream-only state (composer lock, image previews, app
 * names). A turn in flight is drawn live from its root.
 */
export function liveFromSeqFor(
  items: readonly TaskConversationItem[],
  sessionId: string,
  status: AgentSessionStatus | null,
  sessionRootSeq = 0,
): number {
  return status !== null && TERMINAL_STATUSES.has(status)
    ? conversationHeadSeq(items, sessionId)
    : resumeSeqFor(items, sessionId, status, sessionRootSeq);
}

export interface ResumePoint {
  /** The seq the chat stream resumes after (`resumeSeqFor`). */
  afterSeq: number;
  /** The seq up to which the loaded history draws the chat (`liveFromSeqFor`). */
  liveFromSeq: number;
}

export const NO_RESUME_POINT: ResumePoint = { afterSeq: 0, liveFromSeq: 0 };

/**
 * Before the seed is final (discovery or the first page still loading) the
 * loaded history draws the whole chat: live rows cached from an earlier visit
 * draw nothing, so the page landing never swaps a row. No stream is open then.
 */
export const PENDING_RESUME_POINT: ResumePoint = { afterSeq: 0, liveFromSeq: Number.POSITIVE_INFINITY };

/**
 * The one live-ownership rule for a chat with an active Work Preview: the live
 * view draws every row of the live session after `liveFromSeq`, so history
 * hides its own rows there by seq (a tool group by its first seq) instead of
 * waiting for each live copy to arrive. A user message stays in history until
 * its live copy arrives and the id filter drops it, so the turn's prompt is
 * drawn exactly once and never blinks out. Same array when nothing drops.
 */
export function withoutLiveOwnedRows(
  items: readonly TaskConversationItem[],
  sessionId: string | null,
  liveFromSeq: number,
): readonly TaskConversationItem[] {
  const epochIndex = sessionId ? epochForSession(items, sessionId) : null;
  if (epochIndex === null) return items;
  const liveOwned = (item: TaskConversationItem): boolean =>
    item.epochIndex === epochIndex &&
    !(item.type === "message" && item.role === "user") &&
    (item.type === "tool_group" ? item.fromSeq : item.seq) > liveFromSeq;
  return items.some(liveOwned) ? items.filter((item) => !liveOwned(item)) : items;
}

export function resumePointFor(
  items: readonly TaskConversationItem[],
  sessionId: string,
  status: AgentSessionStatus | null,
  sessionRootSeq = 0,
): ResumePoint {
  return {
    afterSeq: resumeSeqFor(items, sessionId, status, sessionRootSeq),
    liveFromSeq: liveFromSeqFor(items, sessionId, status, sessionRootSeq),
  };
}

/** `/session`'s count plus the live user messages after its newest version. */
export function liveVersionCount(
  versionCount: number,
  versions: readonly SessionVersion[],
  envelopes: readonly AgentEventEnvelope[],
): number {
  return versionCount + liveUserEnvelopesAfter(envelopes, newestVersionSeq(versions)).length;
}

export function versionPathFor(
  version: number,
  versions: readonly SessionVersion[],
  envelopes: readonly AgentEventEnvelope[],
): string | null {
  const durable = versions[version - 1];
  if (durable) {
    if (durable.htmlPath !== null) return durable.htmlPath;
    // The write may have landed after `/session` was read: look in the live rows up to the next version.
    const nextSeq =
      versions[version]?.seq ?? liveUserEnvelopesAfter(envelopes, durable.seq)[0]?.seq ?? Number.POSITIVE_INFINITY;
    return pickArtifactAtRange(envelopes, durable.seq, nextSeq);
  }
  const liveUsers = liveUserEnvelopesAfter(envelopes, newestVersionSeq(versions));
  const liveIndex = version - versions.length - 1;
  const user = liveUsers[liveIndex];
  if (!user) return null;
  return pickArtifactAtRange(envelopes, user.seq, liveUsers[liveIndex + 1]?.seq ?? Number.POSITIVE_INFINITY);
}

/**
 * `/session`'s latest usage, unless a live lifecycle row after its counted
 * `throughSeq` carries a newer one (no `throughSeq` from an older worker: any
 * live usage is the newer one, since the stream holds the session's tail).
 */
export function latestUsageFor(
  durable: LatestUsage,
  envelopes: readonly AgentEventEnvelope[],
  throughSeq: number | null,
): LatestUsage {
  let newest: AgentEventEnvelope | null = null;
  for (const envelope of envelopes) {
    const content = envelope.content;
    if (content.type !== "lifecycle" || typeof content.usage?.inputTokens !== "number") continue;
    if (throughSeq !== null && envelope.seq <= throughSeq) continue;
    if (!newest || envelope.seq > newest.seq) newest = envelope;
  }
  if (newest?.content.type !== "lifecycle" || !newest.content.usage) return durable;
  const usage = newest.content.usage;
  return {
    model: usage.model ?? null,
    inputTokens: usage.inputTokens ?? 0,
    outputTokens: usage.outputTokens ?? null,
    reasoningTokens: usage.reasoningTokens ?? null,
    cacheReadInputTokens: usage.cacheReadInputTokens ?? null,
  };
}

export function buildDurableAgentRunStats(
  items: readonly TaskConversationItem[],
  sessionId: string,
  envelopes: readonly AgentEventEnvelope[],
  latestUsage: LatestUsage,
  spendUsd: number | null,
  status: AgentSessionStatus | null,
  runCounts: RunCounts,
): AgentRunStats {
  const durableEnvelopes = durableItemsOutsideLive(items, sessionId, envelopes).flatMap(itemToStatsEnvelopes);
  const combined = [...durableEnvelopes, ...envelopes].sort((left, right) => left.seq - right.seq);
  const stats = buildAgentRunStats(combined);
  const resolvedStatus = status ?? stats.status;
  return {
    ...stats,
    // Loaded rows after `throughSeq` that the stream did not replay count too.
    ...(runCounts ? wholeSessionRunLine(runCounts, combined) : {}),
    status: resolvedStatus,
    isTerminal: TERMINAL_STATUSES.has(resolvedStatus),
    usage: latestUsage
      ? {
          model: latestUsage.model ?? undefined,
          inputTokens: latestUsage.inputTokens,
          outputTokens: latestUsage.outputTokens ?? undefined,
          reasoningTokens: latestUsage.reasoningTokens ?? undefined,
          cacheReadInputTokens: latestUsage.cacheReadInputTokens ?? undefined,
          costUsd: spendUsd ?? undefined,
        }
      : spendUsd === null
        ? null
        : { costUsd: spendUsd },
  };
}

/**
 * Counts and the latest run's window from `/session` (the whole session through
 * `throughSeq`) plus the rows after it, so a long chat's line does not shrink
 * to the loaded pages. `rows` are seq-ordered and hold each row once.
 *
 * A loaded tool group stands at its `fromSeq` (`itemToStatsEnvelopes`): it
 * counts whole when it starts after `throughSeq` and not at all when it ends at
 * or before it. One that straddles `throughSeq` is not counted: the REST group
 * carries no per-row seqs, so its rows after `throughSeq` cannot be told apart
 * (the line undercounts them until the next `/session` read, which the page
 * refetches when a run settles). A project-chat delivery's turn input never
 * reaches the loaded rows (the REST view omits it) and is skipped among live rows.
 */
function wholeSessionRunLine(
  runCounts: NonNullable<RunCounts>,
  rows: readonly AgentEventEnvelope[],
): AgentRunEnvelopeCounts & Pick<AgentRunStats, "startedAtLabel" | "totalLabel"> {
  const after = rows.filter((row) => row.seq > runCounts.throughSeq);
  const live = countEnvelopes(after);
  // The durable window as lifecycle rows ahead of the live ones: a newer live
  // `running` row starts a new run, a newer live terminal row ends it.
  const window = [
    ...(runCounts.startedAt ? [windowEnvelope("running", runCounts.startedAt, runCounts.throughSeq)] : []),
    ...(runCounts.endedAt ? [windowEnvelope("idle", runCounts.endedAt, runCounts.throughSeq)] : []),
  ];
  const timeline = buildAgentSessionTimeline([...window, ...after]);
  return {
    toolCount: runCounts.toolCount + live.toolCount,
    messageCount: runCounts.messageCount + live.messageCount,
    fileCount: runCounts.fileCount + live.fileCount,
    thinkingCount: runCounts.thinkingCount + live.thinkingCount,
    startedAtLabel: timeline.startedAtLabel,
    totalLabel: timeline.totalLabel,
  };
}

function windowEnvelope(status: "running" | "idle", createdAt: string, seq: number): AgentEventEnvelope {
  return {
    id: `durable-run-${status}`,
    sessionId: "durable",
    seq,
    role: "system",
    messageType: "lifecycle",
    content: { type: "lifecycle", status },
    parentId: null,
    subagentId: null,
    createdAt,
  } as AgentEventEnvelope;
}

/**
 * `hasAgentTurnOutput` without needing the whole transcript: live rows, the
 * session's counted agent work on `/session`, or a loaded agent reply, tool
 * group or running lifecycle row of the active session.
 */
export function hasDurableAgentTurn(
  items: readonly TaskConversationItem[],
  sessionId: string,
  envelopes: readonly AgentEventEnvelope[],
  runCounts: RunCounts,
): boolean {
  if (hasAgentTurnOutput(envelopes)) return true;
  if (runCounts && runCounts.toolCount + runCounts.thinkingCount + runCounts.fileCount > 0) return true;
  return activeSessionItems(items, sessionId).some(
    (item) =>
      item.type === "tool_group" ||
      (item.type === "message" && item.role === "assistant") ||
      (item.type === "lifecycle" && item.status === "running"),
  );
}

/**
 * The context popover without the whole transcript: `buildContextWindowStats`
 * over the newest compaction's recap, the loaded rows after it and the live
 * rows, with the latest usage as the transcript's trailing lifecycle row — so
 * segments, "Latest usage" and the pricing note read as they did over the full
 * transcript. The headline used number is the provider-measured context of the
 * latest request (`observedContextTokens`, input + cache read + cache write of
 * one request) when `/session` has one and no live compaction landed after it;
 * otherwise it is the estimate. `latestUsage` is never the headline: it is a
 * turn's uncached input, summed over its requests.
 */
export function buildDurableContextWindowStats(
  items: readonly TaskConversationItem[],
  sessionId: string,
  envelopes: readonly AgentEventEnvelope[],
  provider: AgentProvider,
  latestUsage: LatestUsage,
  durableCompaction: LatestCompaction,
  observedContextTokens: number | null,
  options: ContextWindowEstimateOptions = {},
  compactionState?: ContextCompactionState,
): ContextWindowStats | null {
  let liveBoundary: AgentEventEnvelope | null = null;
  for (const envelope of envelopes) {
    if (envelope.content.type !== "compact_boundary") continue;
    if (envelope.seq > (liveBoundary?.seq ?? durableCompaction?.seq ?? Number.NEGATIVE_INFINITY))
      liveBoundary = envelope;
  }
  const boundaryEnvelope = liveBoundary ?? (durableCompaction ? compactionToEnvelope(durableCompaction) : null);
  const compactedThroughSeq =
    boundaryEnvelope?.content.type === "compact_boundary"
      ? boundaryEnvelope.content.compactedThroughSeq
      : Number.NEGATIVE_INFINITY;
  const durableMessages = durableItemsOutsideLive(items, sessionId, envelopes)
    .filter(
      (item): item is Extract<TaskConversationItem, { type: "message" }> =>
        item.type === "message" && item.seq > compactedThroughSeq,
    )
    .map(itemToMessageEnvelope);
  const liveAfterCompaction = envelopes.filter(
    (envelope) => envelope.seq > compactedThroughSeq && envelope.content.type !== "compact_boundary",
  );
  const transcript = [...(boundaryEnvelope ? [boundaryEnvelope] : []), ...durableMessages, ...liveAfterCompaction].sort(
    (left, right) => left.seq - right.seq,
  );
  const stats = buildContextWindowStats(
    latestUsage ? [...transcript, usageEnvelope(latestUsage)] : transcript,
    provider,
    options,
  );
  if (!stats) return null;
  const measured = liveBoundary ? null : observedContextTokens;
  const headline = measured === null ? stats : withUsedTokens(stats, measured);
  if (!compactionState) return headline;
  return {
    ...headline,
    compaction: {
      state: compactionState,
      latestReceipt: boundaryEnvelope ? (buildContextCompactionReceipts([boundaryEnvelope]).at(-1) ?? null) : null,
    },
  };
}

/** The same stats with a measured headline; the pricing note follows `buildContextWindowStats`. */
function withUsedTokens(stats: ContextWindowStats, usedTokens: number): ContextWindowStats {
  const usedPercent = stats.maxTokens > 0 ? (usedTokens / stats.maxTokens) * 100 : 0;
  const threshold = stats.pricingThreshold;
  return {
    ...stats,
    usedTokens,
    usedPercent,
    usedLabel: formatContextTokenCount(usedTokens),
    percentLabel: `${usedPercent.toFixed(1)}%`,
    tone: usedPercent >= 90 ? "danger" : usedPercent >= 70 ? "warning" : "neutral",
    pricingThreshold: threshold
      ? {
          ...threshold,
          active: usedTokens > threshold.tokens || (stats.latestUsage?.inputTokens ?? 0) > threshold.tokens,
        }
      : null,
  };
}

export function compactionEligibleMessageCount(
  items: readonly TaskConversationItem[],
  sessionId: string | null,
  envelopes: readonly AgentEventEnvelope[],
): number {
  if (!sessionId) return countLiveEligibleMessages(envelopes, Number.NEGATIVE_INFINITY);
  const activeItems = activeSessionItems(items, sessionId);
  let compactedThroughSeq = Number.NEGATIVE_INFINITY;
  let latestMarkerSeq = Number.NEGATIVE_INFINITY;
  for (const item of activeItems) {
    if (item.type === "compact_marker" && item.seq > latestMarkerSeq) {
      latestMarkerSeq = item.seq;
      compactedThroughSeq = item.compactedThroughSeq;
    }
  }
  for (const envelope of envelopes) {
    if (envelope.content.type === "compact_boundary" && envelope.seq > latestMarkerSeq) {
      latestMarkerSeq = envelope.seq;
      compactedThroughSeq = envelope.content.compactedThroughSeq;
    }
  }

  const liveIds = new Set(envelopes.map((envelope) => envelope.id));
  const durableCount = activeItems.reduce(
    (count, item) =>
      item.type === "message" && item.seq > compactedThroughSeq && item.text.trim().length > 0 && !liveIds.has(item.id)
        ? count + 1
        : count,
    0,
  );
  return durableCount + countLiveEligibleMessages(envelopes, compactedThroughSeq);
}

/** Newest seq of a message that counts toward compaction; a noop result holds until a newer one lands. */
export function newestEligibleMessageSeq(
  items: readonly TaskConversationItem[],
  sessionId: string | null,
  envelopes: readonly AgentEventEnvelope[],
): number {
  let newest = 0;
  for (const item of sessionId ? activeSessionItems(items, sessionId) : []) {
    if (item.type === "message" && item.text.trim().length > 0) newest = Math.max(newest, item.seq);
  }
  for (const envelope of envelopes) {
    if (envelope.content.type === "message" && envelope.content.text.trim().length > 0) {
      newest = Math.max(newest, envelope.seq);
    }
  }
  return newest;
}

function newestVersionSeq(versions: readonly SessionVersion[]): number {
  return versions.reduce((head, version) => Math.max(head, version.seq), 0);
}

function liveUserEnvelopesAfter(envelopes: readonly AgentEventEnvelope[], seq: number): AgentEventEnvelope[] {
  return envelopes
    .filter((envelope) => envelope.seq > seq && envelope.content.type === "message" && envelope.content.role === "user")
    .sort((left, right) => left.seq - right.seq);
}

function epochForSession(items: readonly TaskConversationItem[], sessionId: string): number | null {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!item) continue;
    if (
      item.type === "tool_group"
        ? item.sessionId === sessionId
        : "sourceSessionId" in item && item.sourceSessionId === sessionId
    ) {
      return item.epochIndex;
    }
  }
  return null;
}

function activeSessionItems(
  items: readonly TaskConversationItem[],
  sessionId: string,
): readonly TaskConversationItem[] {
  const epochIndex = epochForSession(items, sessionId);
  return epochIndex === null ? [] : items.filter((item) => item.epochIndex === epochIndex);
}

/** Active-session rows the live stream does not already carry (same id, or a tool group inside its seq span). */
function durableItemsOutsideLive(
  items: readonly TaskConversationItem[],
  sessionId: string,
  envelopes: readonly AgentEventEnvelope[],
): readonly TaskConversationItem[] {
  const liveIds = new Set(envelopes.map((envelope) => envelope.id));
  return withoutReplayedToolGroups(
    activeSessionItems(items, sessionId).filter((item) => !liveIds.has(item.id)),
    envelopes,
  );
}

function itemToStatsEnvelopes(item: TaskConversationItem): AgentEventEnvelope[] {
  const envelope = (content: AgentEventEnvelope["content"], suffix = ""): AgentEventEnvelope =>
    ({
      id: `${item.id}${suffix}`,
      sessionId: "durable",
      seq: item.type === "tool_group" ? item.fromSeq : item.seq,
      role: "system",
      messageType: content.type,
      content,
      parentId: null,
      subagentId: null,
      createdAt: item.createdAt,
    }) as AgentEventEnvelope;
  switch (item.type) {
    case "message":
      return [envelope({ type: "message", role: item.role, text: item.text, model: item.model ?? undefined })];
    case "file":
      return item.deletedAt
        ? []
        : [envelope({ type: "file_write", path: item.path, size: item.size, mimeType: item.mimeType })];
    case "lifecycle":
      return [envelope({ type: "lifecycle", status: item.status })];
    case "tool_group":
      return [
        ...Array.from({ length: item.callCount }, (_, index) =>
          envelope(
            { type: "tool_use", toolUseId: `${item.id}-tool-${index}`, toolName: "durable", input: {} },
            `-t${index}`,
          ),
        ),
        ...Array.from({ length: item.thinkingCount }, (_, index) =>
          envelope({ type: "thinking", text: "durable" }, `-r${index}`),
        ),
      ];
    default:
      return [];
  }
}

function itemToMessageEnvelope(item: Extract<TaskConversationItem, { type: "message" }>): AgentEventEnvelope {
  return {
    id: item.id,
    sessionId: item.sourceSessionId,
    seq: item.seq,
    role: item.role,
    messageType: "message",
    content: { type: "message", role: item.role, text: item.text, model: item.model ?? undefined },
    parentId: null,
    subagentId: null,
    createdAt: item.createdAt,
  } as AgentEventEnvelope;
}

function compactionToEnvelope(compaction: NonNullable<LatestCompaction>): AgentEventEnvelope {
  return {
    id: `durable-compaction-${compaction.seq}`,
    sessionId: "durable",
    seq: compaction.seq,
    role: "system",
    messageType: "compact_boundary",
    content: {
      type: "compact_boundary",
      compactedThroughSeq: compaction.compactedThroughSeq,
      trigger: compaction.trigger,
      requestId: compaction.requestId ?? undefined,
      summary: compaction.summary,
      metrics: compaction.metrics ?? undefined,
    },
    parentId: null,
    subagentId: null,
    createdAt: compaction.createdAt,
  } as AgentEventEnvelope;
}

function usageEnvelope(usage: NonNullable<LatestUsage>): AgentEventEnvelope {
  return {
    id: "durable-latest-usage",
    sessionId: "durable",
    seq: Number.POSITIVE_INFINITY,
    role: "system",
    messageType: "lifecycle",
    content: {
      type: "lifecycle",
      status: "idle",
      usage: {
        model: usage.model ?? undefined,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens ?? undefined,
        reasoningTokens: usage.reasoningTokens ?? undefined,
        cacheReadInputTokens: usage.cacheReadInputTokens ?? undefined,
      },
    },
    parentId: null,
    subagentId: null,
    createdAt: "",
  } as AgentEventEnvelope;
}

function countLiveEligibleMessages(envelopes: readonly AgentEventEnvelope[], compactedThroughSeq: number): number {
  return envelopes.reduce(
    (count, envelope) =>
      envelope.seq > compactedThroughSeq &&
      envelope.content.type === "message" &&
      envelope.content.text.trim().length > 0
        ? count + 1
        : count,
    0,
  );
}
