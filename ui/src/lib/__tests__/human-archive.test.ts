import { describe, expect, test } from "bun:test";
import type { WorkItemDetail } from "@/api/work-items";
import { humanArchiveChatId, isPersonHeldTask } from "../human-archive";

function detail(assigneeKind: WorkItemDetail["workItem"]["assigneeKind"]): WorkItemDetail {
  return {
    workItem: { id: "item-1", title: "Logo", assigneeKind } as WorkItemDetail["workItem"],
    chats: [
      { chatId: "related-1", role: "related", unlinkedAt: null },
      { chatId: "chat-1", role: "primary", unlinkedAt: null },
    ] as WorkItemDetail["chats"],
    hiddenChats: { count: 0 },
    eventsPage: { events: [], nextCursor: null },
  };
}

describe("humanArchiveChatId", () => {
  test("a person's task archives through its primary chat", () => {
    for (const kind of ["person", "talent", "match"] as const) expect(humanArchiveChatId(detail(kind))).toBe("chat-1");
  });
  test("an agent's task, or an untracked chat, has no Archive", () => {
    expect(humanArchiveChatId(detail("agent"))).toBeNull();
    expect(humanArchiveChatId(detail(null))).toBeNull();
    expect(humanArchiveChatId(null)).toBeNull();
  });
});

describe("isPersonHeldTask", () => {
  test("a teammate, a talent and a match pending are people; an agent or nobody is not", () => {
    for (const kind of ["person", "talent", "match"] as const)
      expect(isPersonHeldTask({ assigneeKind: kind })).toBe(true);
    expect(isPersonHeldTask({ assigneeKind: "agent" })).toBe(false);
    expect(isPersonHeldTask({ assigneeKind: null })).toBe(false);
  });
});
