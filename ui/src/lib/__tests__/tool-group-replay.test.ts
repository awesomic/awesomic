import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { withoutReplayedToolGroups } from "../tool-group-replay";

function group(sessionId: string, fromSeq: number, toSeq: number): TaskConversationItem {
  return {
    id: `tool_group:${sessionId}:${fromSeq}`,
    epochIndex: 1,
    seq: fromSeq,
    createdAt: "2026-10-19T00:00:00.000Z",
    type: "tool_group",
    sessionId,
    fromSeq,
    toSeq,
    toolNames: ["Read"],
    callCount: 1,
    thinkingCount: 0,
    subagentCount: 0,
    previews: [],
    contentTruncated: true,
  };
}

function envelope(sessionId: string, seq: number): AgentEventEnvelope {
  return {
    id: `envelope-${seq}`,
    sessionId,
    seq,
    role: "assistant",
    parentId: null,
    subagentId: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    messageType: "thinking",
    content: { type: "thinking", text: "hmm" },
  } as AgentEventEnvelope;
}

describe("withoutReplayedToolGroups", () => {
  it("drops a group that overlaps the live replay of its session", () => {
    const items = [group("session-1", 10, 20)];
    expect(withoutReplayedToolGroups(items, [envelope("session-1", 18), envelope("session-1", 30)])).toEqual([]);
  });

  it("keeps an older disjoint group and groups from other sessions", () => {
    const older = group("session-1", 1, 5);
    const otherSession = group("session-2", 10, 20);
    const covered = group("session-1", 10, 12);
    const result = withoutReplayedToolGroups(
      [older, otherSession, covered],
      [envelope("session-1", 9), envelope("session-1", 15)],
    );
    expect(result).toEqual([older, otherSession]);
  });

  it("returns the same array when nothing is dropped", () => {
    const items = [group("session-1", 1, 5)];
    expect(withoutReplayedToolGroups(items, [envelope("session-1", 6)])).toBe(items);
    expect(withoutReplayedToolGroups(items, [])).toBe(items);
  });
});
