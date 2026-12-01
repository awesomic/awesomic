import { describe, expect, it } from "bun:test";
import type { TaskConversationItem, TaskConversationToolGroup } from "../../api/task-conversation";
import { foldRuntimeNotesIntoToolGroups, mergeAdjacentToolGroups, toolGroupEndTimes } from "../merge-tool-groups";

function group(id: string, fromSeq: number, toSeq: number, over: Partial<TaskConversationToolGroup> = {}) {
  return {
    id,
    type: "tool_group",
    epochIndex: 1,
    seq: fromSeq,
    createdAt: `2026-10-19T00:00:${String(fromSeq).padStart(2, "0")}.000Z`,
    sessionId: "s1",
    fromSeq,
    toSeq,
    toolNames: ["Bash"],
    callCount: 2,
    thinkingCount: 1,
    subagentCount: 0,
    previews: [`Bash: ${id}`],
    contentTruncated: true,
    ...over,
  } as TaskConversationToolGroup;
}

function message(id: string, seq: number): TaskConversationItem {
  return {
    id,
    type: "message",
    epochIndex: 1,
    seq,
    createdAt: `2026-10-19T00:01:${String(seq).padStart(2, "0")}.000Z`,
    role: "assistant",
    text: "hi",
  } as unknown as TaskConversationItem;
}

function lifecycle(id: string, seq: number, extra: Record<string, unknown> = {}): TaskConversationItem {
  return {
    id,
    type: "lifecycle",
    epochIndex: 1,
    seq,
    createdAt: "2026-10-19T00:00:00.000Z",
    status: "idle",
    runtimeBackend: "vercel",
    ...extra,
  } as unknown as TaskConversationItem;
}

describe("mergeAdjacentToolGroups", () => {
  it("folds neighbouring groups into one that keeps the first id and adds the counts", () => {
    const { items: merged } = mergeAdjacentToolGroups([
      group("a", 1, 9, { toolNames: ["Bash", "Read"], subagentCount: 1 }),
      group("b", 10, 20, { toolNames: ["Read", "Agent"], callCount: 5 }),
    ]);
    expect(merged).toHaveLength(1);
    const [only] = merged as TaskConversationToolGroup[];
    expect(only).toMatchObject({ id: "a", fromSeq: 1, toSeq: 20, callCount: 7, thinkingCount: 2, subagentCount: 1 });
    expect(only?.toolNames).toEqual(["Bash", "Read", "Agent"]);
    expect(only?.previews).toEqual(["Bash: a", "Bash: b"]);
  });

  it("adds up the calls per tool", () => {
    const [only] = mergeAdjacentToolGroups([
      group("a", 1, 2, {
        toolCalls: [
          { name: "Read", count: 2 },
          { name: "Bash", count: 1 },
        ],
      }),
      group("b", 3, 4, { toolCalls: [{ name: "Read", count: 3 }] }),
    ]).items as TaskConversationToolGroup[];
    expect(only?.toolCalls).toEqual([
      { name: "Read", count: 5 },
      { name: "Bash", count: 1 },
    ]);
  });

  it("keeps the furthest end when an earlier group's results reach past a later one", () => {
    const [only] = mergeAdjacentToolGroups([group("a", 1, 30), group("b", 10, 20)])
      .items as TaskConversationToolGroup[];
    expect(only?.toSeq).toBe(30);
  });

  it("does not merge across a drawn row or a different session", () => {
    const items = [group("a", 1, 2), message("m", 3), group("b", 4, 5), group("c", 6, 7, { sessionId: "s2" })];
    expect(mergeAdjacentToolGroups(items).items.map((item) => item.id)).toEqual(["a", "m", "b", "c"]);
  });
});

describe("mergeAdjacentToolGroups parts", () => {
  it("keeps the stored groups of a merged row, each with its own range", () => {
    const a = group("a", 1, 2);
    const b = group("b", 5, 6);
    const c = group("c", 9, 10);
    const { items, partsById } = mergeAdjacentToolGroups([a, b, c]);
    expect(items).toHaveLength(1);
    expect(partsById.get("a")?.map((part) => [part.id, part.fromSeq, part.toSeq])).toEqual([
      ["a", 1, 2],
      ["b", 5, 6],
      ["c", 9, 10],
    ]);
  });

  it("gives a group that merged with nothing no parts", () => {
    expect(mergeAdjacentToolGroups([group("a", 1, 2), message("m", 3)]).partsById.size).toBe(0);
  });
});

describe("toolGroupEndTimes", () => {
  it("does not end a turn at the user's next prompt", () => {
    const prompt = { ...message("u", 9), role: "user" } as unknown as TaskConversationItem;
    expect(toolGroupEndTimes([group("a", 1, 2), prompt]).has("a")).toBe(false);
  });

  it("ends a group where the next drawn row starts, and leaves a trailing group open", () => {
    const items = [group("a", 1, 2), message("m", 3), group("b", 4, 5)];
    const ends = toolGroupEndTimes(items);
    expect(ends.get("a")).toBe(items[1]?.createdAt);
    expect(ends.has("b")).toBe(false);
  });
});

describe("foldRuntimeNotesIntoToolGroups", () => {
  it("moves the runtime note into the group right after it", () => {
    const folded = foldRuntimeNotesIntoToolGroups([message("m", 1), lifecycle("l", 2), group("a", 3, 4)]);
    expect(folded.items.map((item) => item.id)).toEqual(["m", "a"]);
    expect(folded.runtimeByGroupId.get("a")).toBe("vercel");
  });

  it("keeps a note with no group after it, and one that carries a trial stop", () => {
    const stop = lifecycle("t", 2, { trialStop: { reason: "trial_daily_used" } });
    expect(foldRuntimeNotesIntoToolGroups([message("m", 1), lifecycle("l", 2)]).items).toHaveLength(2);
    expect(foldRuntimeNotesIntoToolGroups([stop, group("a", 3, 4)]).items).toHaveLength(2);
  });
});
