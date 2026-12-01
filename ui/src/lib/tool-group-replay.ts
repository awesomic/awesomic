import type { AgentEventEnvelope } from "../api/agent-session";
import type { TaskConversationItem } from "../api/task-conversation";

/**
 * Drops durable tool groups the live replay already draws. A group's id never
 * matches an envelope id, so overlap is judged by session and seq range: a group
 * whose range touches the replayed seq span of its session is the same work.
 * Returns the same array when nothing is dropped.
 */
export function withoutReplayedToolGroups(
  items: readonly TaskConversationItem[],
  envelopes: readonly AgentEventEnvelope[],
): readonly TaskConversationItem[] {
  const spans = new Map<string, { min: number; max: number }>();
  for (const envelope of envelopes) {
    const span = spans.get(envelope.sessionId);
    if (span) {
      span.min = Math.min(span.min, envelope.seq);
      span.max = Math.max(span.max, envelope.seq);
    } else {
      spans.set(envelope.sessionId, { min: envelope.seq, max: envelope.seq });
    }
  }
  const replayed = (item: TaskConversationItem): boolean => {
    if (item.type !== "tool_group") return false;
    const span = spans.get(item.sessionId);
    return span !== undefined && item.fromSeq <= span.max && item.toSeq >= span.min;
  };
  return items.some(replayed) ? items.filter((item) => !replayed(item)) : items;
}
