import { describe, expect, test } from "bun:test";
import { isProjectChatDeliveryInput, mergeProjectChats, orderPinnedFirst, selectProjectChats } from "../project-chats";

type Row = { id: string; projectId: string | null; lastActivityAt: string | null; createdAt: string };

const rows: Row[] = [
  { id: "old", projectId: "p1", lastActivityAt: "2026-08-01T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
  { id: "newest", projectId: "p1", lastActivityAt: "2026-08-20T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
  { id: "other-project", projectId: "p2", lastActivityAt: "2026-08-30T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
  { id: "no-project", projectId: null, lastActivityAt: "2026-08-31T00:00:00Z", createdAt: "2026-07-01T00:00:00Z" },
  { id: "never-active", projectId: "p1", lastActivityAt: null, createdAt: "2026-08-10T00:00:00Z" },
];

describe("selectProjectChats", () => {
  test("keeps only the project's chats, newest activity first", () => {
    expect(selectProjectChats(rows, "p1").map((row) => row.id)).toEqual(["newest", "never-active", "old"]);
  });

  test("falls back to createdAt when a chat has never been active", () => {
    const ordered = selectProjectChats(rows, "p1");
    expect(ordered[1]?.id).toBe("never-active");
  });

  test("returns nothing for a task with no project", () => {
    expect(selectProjectChats(rows, null)).toEqual([]);
    expect(selectProjectChats(rows, undefined)).toEqual([]);
  });

  test("does not mutate the source array", () => {
    const source = [...rows];
    selectProjectChats(source, "p1");
    expect(source.map((row) => row.id)).toEqual(rows.map((row) => row.id));
  });
});

describe("mergeProjectChats", () => {
  test("adds the project's chats the viewer's team list does not carry", () => {
    const fromOtherTeam: Row = {
      id: "talent-chat",
      projectId: "p1",
      lastActivityAt: "2026-08-25T00:00:00Z",
      createdAt: "2026-08-25T00:00:00Z",
    };
    expect(mergeProjectChats(rows, [fromOtherTeam], "p1").map((row) => row.id)).toEqual([
      "talent-chat",
      "newest",
      "never-active",
      "old",
    ]);
  });

  test("keeps the store's live copy when both lists hold the same chat", () => {
    const stale: Row = { id: "old", projectId: "p1", lastActivityAt: "2026-07-02T00:00:00Z", createdAt: "x" };
    const merged = mergeProjectChats(rows, [stale], "p1");
    expect(merged.filter((row) => row.id === "old")).toEqual([rows[0]]);
  });

  test("ignores project rows for another project", () => {
    const elsewhere: Row = {
      id: "elsewhere",
      projectId: "p2",
      lastActivityAt: null,
      createdAt: "2026-08-01T00:00:00Z",
    };
    expect(mergeProjectChats([], [elsewhere], "p1")).toEqual([]);
  });
});

describe("isProjectChatDeliveryInput", () => {
  test("is only the user row that starts a cross-chat delivery turn", () => {
    expect(isProjectChatDeliveryInput({ role: "user", projectChatDeliveryDepth: 1 })).toBe(true);
    expect(isProjectChatDeliveryInput({ role: "user" })).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "user", projectChatDeliveryDepth: 0 })).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "user", projectChatDeliveryDepth: 1.5 })).toBe(false);
    expect(isProjectChatDeliveryInput({ role: "assistant", projectChatDeliveryDepth: 1 })).toBe(false);
  });
});

describe("orderPinnedFirst", () => {
  const ordered = [{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }];

  test("lifts starred chats above the rest and keeps each group's order", () => {
    const pinned = new Set(["c", "a"]);
    const result = orderPinnedFirst(ordered, (task) => pinned.has(task.id));
    expect(result.map((task) => task.id)).toEqual(["a", "c", "b", "d"]);
    expect(result.map((task) => task.pinned)).toEqual([true, true, false, false]);
  });

  test("leaves the order alone when nothing is starred", () => {
    expect(orderPinnedFirst(ordered, () => false).map((task) => task.id)).toEqual(["a", "b", "c", "d"]);
  });

  test("does not mutate the source rows", () => {
    const source = ordered.map((task) => ({ ...task }));
    orderPinnedFirst(source, () => true);
    expect(source).toEqual(ordered);
  });
});
