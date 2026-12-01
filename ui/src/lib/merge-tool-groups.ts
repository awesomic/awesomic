import type { RuntimeBackendKind } from "../api/agent-session";
import type { TaskConversationItem, TaskConversationToolGroup } from "../api/task-conversation";

const MAX_TOOL_NAMES = 20;
const MAX_PREVIEWS = 5;

/**
 * Folds tool groups that sit next to each other in the drawn list into one.
 * The server cuts a group wherever any row ends it, including rows the list
 * draws nothing for (a plan update, a model fallback, a runtime note), so one
 * agent turn reads as several groups in a row. The reader sees one turn of
 * work, so one row: counts add up, and the range spans from the first group's
 * start to the furthest end. The first group's id stays the merged id, so an
 * open row keeps its state while the turn grows.
 */
export function mergeAdjacentToolGroups(items: readonly TaskConversationItem[]): {
  items: TaskConversationItem[];
  /** For a merged row, the stored groups it sums (each loads from its own seq range). */
  partsById: ReadonlyMap<string, readonly TaskConversationToolGroup[]>;
} {
  const merged: TaskConversationItem[] = [];
  const partsById = new Map<string, TaskConversationToolGroup[]>();
  for (const item of items) {
    const previous = merged.at(-1);
    if (item.type === "tool_group" && previous?.type === "tool_group" && previous.sessionId === item.sessionId) {
      const parts = partsById.get(previous.id) ?? [previous];
      parts.push(item);
      partsById.set(previous.id, parts);
      merged[merged.length - 1] = mergeTwo(previous, item);
    } else {
      merged.push(item);
    }
  }
  return { items: merged, partsById };
}

function mergeTwo(first: TaskConversationToolGroup, next: TaskConversationToolGroup): TaskConversationToolGroup {
  return {
    ...first,
    toSeq: Math.max(first.toSeq, next.toSeq),
    callCount: first.callCount + next.callCount,
    thinkingCount: first.thinkingCount + next.thinkingCount,
    subagentCount: first.subagentCount + next.subagentCount,
    toolNames: [...new Set([...first.toolNames, ...next.toolNames])].slice(0, MAX_TOOL_NAMES),
    previews: [...first.previews, ...next.previews].slice(0, MAX_PREVIEWS),
    ...(first.toolCalls || next.toolCalls ? { toolCalls: mergeToolCalls(first.toolCalls, next.toolCalls) } : {}),
  };
}

function mergeToolCalls(
  first: TaskConversationToolGroup["toolCalls"],
  next: TaskConversationToolGroup["toolCalls"],
): { name: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const { name, count } of [...(first ?? []), ...(next ?? [])]) counts.set(name, (counts.get(name) ?? 0) + count);
  return Array.from(counts, ([name, count]) => ({ name, count }));
}

/**
 * When each tool group's work ended: the start of the next row the list draws
 * after it (the answer that closed the turn). A group with nothing after it, or
 * one the user's next prompt follows (a turn that closed with nothing drawn),
 * has no known end, and its row shows no duration.
 */
export function toolGroupEndTimes(items: readonly TaskConversationItem[]): ReadonlyMap<string, string> {
  const ends = new Map<string, string>();
  items.forEach((item, index) => {
    const next = items[index + 1];
    if (item.type === "tool_group" && next && !(next.type === "message" && next.role === "user")) {
      ends.set(item.id, next.createdAt);
    }
  });
  return ends;
}

/**
 * The runtime note ("Ran in an isolated cloud sandbox") that comes right
 * before a tool group moves into that group's open row, so it stops standing
 * between the answer and the work as a chip of its own. A note with no group
 * after it, or one that carries a trial-stop notice, stays a row.
 */
export function foldRuntimeNotesIntoToolGroups(items: readonly TaskConversationItem[]): {
  items: TaskConversationItem[];
  runtimeByGroupId: ReadonlyMap<string, RuntimeBackendKind>;
} {
  const kept: TaskConversationItem[] = [];
  const runtimeByGroupId = new Map<string, RuntimeBackendKind>();
  items.forEach((item, index) => {
    const next = items[index + 1];
    if (item.type === "lifecycle" && item.runtimeBackend && !item.trialStop && next?.type === "tool_group") {
      runtimeByGroupId.set(next.id, item.runtimeBackend);
      return;
    }
    kept.push(item);
  });
  return { items: kept, runtimeByGroupId };
}
