import type { ThreadTimelineMessage } from "../../api/chat-agent";
import type { Msg, RunSummary } from "../../api/chat-v1-types";
export function mergeThreadItems(
  older: readonly ThreadTimelineMessage[],
  newest: readonly ThreadTimelineMessage[],
): ThreadTimelineMessage[] {
  const rows = new Map(older.map((item) => [`${item.origin}:${item.id}`, item]));
  for (const item of newest) rows.set(`${item.origin}:${item.id}`, item);
  return [...rows.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

export function threadParentRedirect(
  expected: string | undefined,
  actual: string | undefined,
  id: string,
): string | null {
  if (!expected || expected === actual) return null;
  return actual
    ? `/chats/${encodeURIComponent(actual)}?thread=${encodeURIComponent(id)}`
    : `/chats/${encodeURIComponent(id)}`;
}

/** Durable run identity is available before the first agent transcript row. */
export function threadAgentName(items: readonly ThreadTimelineMessage[], run: RunSummary | null): string {
  const author = items.find((item) => item.author?.kind === "agent")?.author;
  const provider = author?.kind === "agent" ? author.provider : (run?.agent.provider ?? "Agent");
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

/**
 * What the thread list shows. Session bookkeeping (queued/running lifecycle rows), tool results
 * (drawn inside their tool card) and the run's own copy of the pinned root message are not
 * conversation, so they are left out; an agent row with nothing to show is dropped too, while an
 * error row stays so a failed run says why. Questions answered inline are listed once, below.
 */
export function visibleThreadItems(
  items: readonly ThreadTimelineMessage[],
  root: Msg | null,
  pendingQuestionIds: readonly string[] = [],
): ThreadTimelineMessage[] {
  let rootCopySkipped = false;
  return items.filter((message) => {
    const display = message.agentDisplay;
    if (message.agentEvent?.content.type === "tool_result") return false;
    if (display?.type === "lifecycle") return false;
    if (display?.type === "question" && pendingQuestionIds.includes(display.questionId)) return false;
    if (
      !rootCopySkipped &&
      root &&
      message.origin === "agent" &&
      message.source === "person" &&
      message.body.trim() === root.body.trim()
    ) {
      rootCopySkipped = true;
      return false;
    }
    if (message.source === "agent" && !message.body.trim() && !display && !message.agentEvent) return false;
    if (
      message.source === "agent" &&
      !message.body.trim() &&
      display?.type === "message" &&
      !(display as { text?: string }).text?.trim()
    )
      return false;
    return true;
  });
}
