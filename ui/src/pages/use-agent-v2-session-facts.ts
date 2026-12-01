import { useCallback, useMemo } from "react";
import type { AgentEventEnvelope, AgentSessionStatus, TaskSessionResponse } from "@/api/agent-session";
import type { TaskConversationItem } from "@/api/task-conversation";
import { getModel, type ModelId, modelToProvider } from "@/lib/agent-models";
import { hasSettledLifecycleAfterLatestUser, resolveComposerRunningStartedAtMs } from "@/lib/agent-v2-page-status";
import type { ContextCompactionState } from "@/lib/context-compaction-state";
import {
  buildDurableAgentRunStats,
  buildDurableContextWindowStats,
  versionPathFor as durableVersionPathFor,
  hasDurableAgentTurn,
  latestUsageFor,
  liveVersionCount,
} from "@/lib/session-durable-facts";
import { selectSentRequests, useChatSessionStore } from "@/stores/chat-session-store";

const EMPTY_ITEMS: readonly TaskConversationItem[] = [];

export interface AgentV2SessionFactsInput {
  /** Loaded REST rows of the task (first page plus any earlier pages). */
  items: readonly TaskConversationItem[] | undefined;
  sessionId: string | null;
  /** Live rows from the chat stream. */
  envelopes: readonly AgentEventEnvelope[];
  pinnedVersion: number | null;
  versionCount: number;
  versions: TaskSessionResponse["versions"];
  contextWindow: TaskSessionResponse["contextWindow"];
  runCounts: TaskSessionResponse["runCounts"];
  sessionSpendUsd: number | null;
  status: AgentSessionStatus | null;
  model: ModelId;
  designMdContent: string | null;
  compactionState: ContextCompactionState;
}

/**
 * The chat page's session facts — versions, run stats, the running clock and
 * the context popover — built from `/session` facts, loaded REST rows and live
 * rows, so none of them needs the whole transcript replayed over the stream.
 */
export function useAgentV2SessionFacts(input: AgentV2SessionFactsInput) {
  const { envelopes, versions, versionCount, contextWindow, compactionState, designMdContent, model } = input;
  const items = input.items ?? EMPTY_ITEMS;
  const sessionId = input.sessionId ?? "";
  const sentRequests = useChatSessionStore(selectSentRequests);
  const latestVersion = useMemo(
    () => Math.max(1, liveVersionCount(versionCount, versions, envelopes)),
    [envelopes, versionCount, versions],
  );
  // Active generation number = a pinned older version, else the latest.
  const artifactVersion = input.pinnedVersion ?? latestVersion;
  const versionPathFor = useCallback(
    (version: number) => durableVersionPathFor(version, versions, envelopes),
    [envelopes, versions],
  );
  const latestUsage = useMemo(
    () => latestUsageFor(contextWindow?.latestUsage ?? null, envelopes, input.runCounts?.throughSeq ?? null),
    [contextWindow, envelopes, input.runCounts],
  );
  const runStats = useMemo(
    () =>
      buildDurableAgentRunStats(
        items,
        sessionId,
        envelopes,
        latestUsage,
        input.sessionSpendUsd,
        input.status,
        input.runCounts,
      ),
    [envelopes, input.runCounts, input.sessionSpendUsd, input.status, items, latestUsage, sessionId],
  );
  const hasAgentTurn = useMemo(
    () => hasDurableAgentTurn(items, sessionId, envelopes, input.runCounts),
    [envelopes, input.runCounts, items, sessionId],
  );
  const runningStartedAtMs = useMemo(
    () => resolveComposerRunningStartedAtMs(envelopes, sentRequests),
    [envelopes, sentRequests],
  );
  const hasSettledCurrentTurn = useMemo(() => hasSettledLifecycleAfterLatestUser(envelopes), [envelopes]);
  const contextStats = useMemo(
    () =>
      buildDurableContextWindowStats(
        items,
        sessionId,
        envelopes,
        modelToProvider(model),
        latestUsage,
        contextWindow?.latestCompaction ?? null,
        contextWindow?.observedContextTokens ?? null,
        { designMdContent, maxTokens: getModel(model).maxContextTokens },
        compactionState,
      ),
    [compactionState, contextWindow, designMdContent, envelopes, items, latestUsage, model, sessionId],
  );
  return {
    artifactVersion,
    latestVersion,
    versionPathFor,
    runStats,
    hasAgentTurn,
    runningStartedAtMs,
    hasSettledCurrentTurn,
    contextStats,
  };
}
