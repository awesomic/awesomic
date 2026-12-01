import { describe, expect, test } from "bun:test";
import type { Task } from "../../../stores/task-store";
import {
  canViewMoreRecent,
  pagedRecentRows,
  type RecentPage,
  type RecentPages,
  walkRecentPages,
} from "../use-launcher-recent-chats";

const row = (id: string) => ({ id, title: id }) as unknown as Task;
const page = (ids: string[], nextCursor: string | null): RecentPage => ({ ids, nextCursor });

describe("launcher recent chats paging", () => {
  test("reads the first page when nothing has been read yet", async () => {
    const asked: Array<string | null> = [];
    const committed: RecentPages[] = [];
    await walkRecentPages({
      target: 5,
      from: null,
      pull: async (cursor) => {
        asked.push(cursor);
        return page(["a", "b", "c", "d", "e", "f"], "c1");
      },
      commit: (next) => committed.push(next),
    });
    expect(asked).toEqual([null]);
    expect(committed).toEqual([{ ids: ["a", "b", "c", "d", "e", "f"], cursor: "c1" }]);
  });

  test("reads further pages only until the target is covered, committing each as it lands", async () => {
    const asked: Array<string | null> = [];
    const committed: RecentPages[] = [];
    const answers = [page(["c", "d"], "c2"), page(["e", "f"], "c3")];
    await walkRecentPages({
      target: 6,
      from: { ids: ["a", "b"], cursor: "c1" },
      pull: async (cursor) => {
        asked.push(cursor);
        return answers.shift() ?? null;
      },
      commit: (next) => committed.push(next),
    });
    expect(asked).toEqual(["c1", "c2"]);
    expect(committed.map((pages) => pages.ids.length)).toEqual([4, 6]);
    expect(committed.at(-1)?.cursor).toBe("c3");
  });

  test("makes no request when the pages read already cover the target", async () => {
    let calls = 0;
    await walkRecentPages({
      target: 4,
      from: { ids: ["a", "b", "c", "d"], cursor: "c1" },
      pull: async () => {
        calls += 1;
        return null;
      },
      commit: () => {},
    });
    expect(calls).toBe(0);
  });

  test("counts only chats that still render, so removed chats do not end the walk short", async () => {
    const asked: Array<string | null> = [];
    const ids = Array.from({ length: 15 }, (_, index) => `t${index}`);
    const gone = new Set(["t0", "t1", "t2"]);
    await walkRecentPages({
      target: 15,
      from: { ids, cursor: "c1" },
      covered: (list) => list.filter((id) => !gone.has(id)).length,
      pull: async (cursor) => {
        asked.push(cursor);
        return page(["x1", "x2", "x3"], null);
      },
      commit: () => {},
    });
    // Fifteen ids were read but only twelve still render: the walk asks for the next page.
    expect(asked).toEqual(["c1"]);
  });

  test("ends at the history's end, never loops on a stuck cursor, and never repeats a chat", async () => {
    const ended: RecentPages[] = [];
    await walkRecentPages({
      target: 99,
      from: { ids: ["a"], cursor: "c1" },
      pull: async () => page(["a", "b"], null),
      commit: (next) => ended.push(next),
    });
    expect(ended).toEqual([{ ids: ["a", "b"], cursor: null }]);

    const stuck: RecentPages[] = [];
    await walkRecentPages({
      target: 99,
      from: { ids: ["a"], cursor: "c1" },
      pull: async () => page(["b"], "c1"),
      commit: (next) => stuck.push(next),
    });
    expect(stuck).toEqual([{ ids: ["a", "b"], cursor: null }]);
  });

  test("a read answered after the caller left commits nothing", async () => {
    const committed: RecentPages[] = [];
    await walkRecentPages({ target: 5, from: null, pull: async () => null, commit: (next) => committed.push(next) });
    expect(committed).toEqual([]);
  });

  test("a failed read rejects so the caller can offer Retry", async () => {
    await expect(
      walkRecentPages({
        target: 5,
        from: null,
        pull: async () => {
          throw new Error("offline");
        },
        commit: () => {},
      }),
    ).rejects.toThrow("offline");
  });

  test("lists the server's order, not the store's, and skips chats the store no longer holds", () => {
    // The store also holds a much older chat from a project list; it must not jump the queue.
    const tasks = [row("old"), row("c"), row("a"), row("b")];
    const pages: RecentPages = { ids: ["a", "gone", "b", "c"], cursor: "c1" };
    const listed = pagedRecentRows(tasks, pages, 3);
    expect(listed.rows.map((task) => task.id)).toEqual(["a", "b", "c"]);
    expect(listed.available).toBe(3);
    expect(pagedRecentRows(tasks, pages, 2).rows.map((task) => task.id)).toEqual(["a", "b"]);
  });

  test("View more shows once a read landed and older chats are covered or on the server; a failed read keeps it", () => {
    const more: RecentPages = { ids: ["a"], cursor: "c1" };
    const ended: RecentPages = { ids: ["a"], cursor: null };
    expect(canViewMoreRecent(null, 3, 5, false)).toBe(false);
    expect(canViewMoreRecent(ended, 5, 5, false)).toBe(false);
    expect(canViewMoreRecent(ended, 6, 5, false)).toBe(true);
    expect(canViewMoreRecent(more, 5, 5, false)).toBe(true);
    expect(canViewMoreRecent(null, 3, 5, true)).toBe(true);
  });
});
