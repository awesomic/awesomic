import { describe, expect, test } from "bun:test";
import { TASK_DISPLAY_STATUS, type TaskDisplayStatus } from "../../../lib/status";
import {
  buildInboxList,
  buildInboxTaskViews,
  filterAndSortInboxList,
  type InboxTaskLike,
  inboxTasksSignature,
  mergeInboxTaskPages,
  prioritizeUnreadInboxList,
} from "../inbox-helpers";

function task(id: string, status: TaskDisplayStatus, patch: Partial<InboxTaskLike> = {}): InboxTaskLike {
  return {
    id,
    title: `Task ${id}`,
    brief: `Brief ${id}`,
    status,
    createdAt: `2026-04-2${id}T12:00:00.000Z`,
    lastActivityAt: null,
    createdBy: null,
    creatorName: null,
    projectId: "project-a",
    hasMultiPage: false,
    hasVariations: false,
    ...patch,
  };
}

const PROJECTS = [{ id: "project-a", name: "Launch", kind: "standard" }];
const ALL = { query: "", status: "all", projectId: "all", creatorId: "all" } as const;

describe("buildInboxList", () => {
  test("returns a flat list sorted by most-recent activity first (pure recency)", () => {
    const list = buildInboxList(
      [
        task("1", TASK_DISPLAY_STATUS.COMPLETED),
        task("3", TASK_DISPLAY_STATUS.RUNNING),
        task("2", TASK_DISPLAY_STATUS.FAILED),
      ],
      PROJECTS,
      ALL,
    );
    // createdAt: 21 < 22 < 23, so newest (id 3) first regardless of status.
    expect(list.map((item) => item.id)).toEqual(["3", "2", "1"]);
  });

  test("sorts by lastActivityAt when newer than creation, falling back to createdAt", () => {
    const list = buildInboxList(
      [
        task("1", TASK_DISPLAY_STATUS.COMPLETED, {
          createdAt: "2026-04-20T12:00:00.000Z",
          lastActivityAt: "2026-04-26T12:00:00.000Z",
        }),
        task("2", TASK_DISPLAY_STATUS.COMPLETED, {
          createdAt: "2026-04-25T12:00:00.000Z",
          lastActivityAt: null,
        }),
      ],
      PROJECTS,
      ALL,
    );
    expect(list.map((item) => item.id)).toEqual(["1", "2"]);
  });

  test("a malformed/missing activity timestamp sorts last instead of breaking the comparator", () => {
    const list = buildInboxList(
      [
        task("1", TASK_DISPLAY_STATUS.COMPLETED, { createdAt: "not-a-date", lastActivityAt: null }),
        task("2", TASK_DISPLAY_STATUS.COMPLETED, { createdAt: "2026-04-25T12:00:00.000Z", lastActivityAt: null }),
      ],
      PROJECTS,
      ALL,
    );
    expect(list.map((item) => item.id)).toEqual(["2", "1"]);
  });

  test("filters by search text, status, and project", () => {
    const list = buildInboxList(
      [
        task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Homepage refresh", projectId: "project-a" }),
        task("2", TASK_DISPLAY_STATUS.COMPLETED, { brief: "Pricing page copy", projectId: "project-b" }),
        task("3", TASK_DISPLAY_STATUS.RUNNING, { title: "Homepage variant", projectId: "project-a" }),
      ],
      [
        { id: "project-a", name: "Website", kind: "standard" },
        { id: "project-b", name: "Pricing", kind: "standard" },
      ],
      { query: "home", status: TASK_DISPLAY_STATUS.COMPLETED, projectId: "project-a", creatorId: "all" },
    );
    expect(list.map((item) => item.id)).toEqual(["1"]);
  });

  test("filters by teammate creator id", () => {
    const list = buildInboxList(
      [
        task("1", TASK_DISPLAY_STATUS.COMPLETED, { createdBy: "user-a", creatorName: "Anna" }),
        task("2", TASK_DISPLAY_STATUS.COMPLETED, { createdBy: "user-b", creatorName: "Ben" }),
      ],
      PROJECTS,
      { query: "", status: "all", projectId: "all", creatorId: "user-b" },
    );
    expect(list.map((item) => item.id)).toEqual(["2"]);
  });

  test("uses Inbox as the project name for legacy tasks without a project", () => {
    const list = buildInboxList(
      [task("1", TASK_DISPLAY_STATUS.DRAFT, { projectId: null, title: null, brief: "Legacy brief" })],
      [],
      { query: "inbox", status: "all", projectId: "all", creatorId: "all" },
    );
    expect(list[0]?.projectName).toBe("Inbox");
    expect(list[0]?.displayTitle).toBe("Legacy brief");
  });
});

describe("inboxTasksSignature (Fix 1 — poll dedup)", () => {
  test("same data produces the same signature", () => {
    const tasks = [task("1", TASK_DISPLAY_STATUS.COMPLETED), task("2", TASK_DISPLAY_STATUS.RUNNING)];
    expect(inboxTasksSignature(tasks)).toBe(inboxTasksSignature(tasks));
  });

  test("re-mapping identical data produces the same signature (dedup skips setTasks)", () => {
    const original = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Hello" })];
    const remapped = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Hello" })];
    // Simulates serverTaskToInboxTask returning fresh objects with identical values.
    expect(inboxTasksSignature(original)).toBe(inboxTasksSignature(remapped));
  });

  test("a title-only change produces a different signature (update is NOT skipped)", () => {
    const before = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Old title" })];
    const after = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "New title" })];
    expect(inboxTasksSignature(before)).not.toBe(inboxTasksSignature(after));
  });

  test("a status-only change produces a different signature", () => {
    const before = [task("1", TASK_DISPLAY_STATUS.RUNNING)];
    const after = [task("1", TASK_DISPLAY_STATUS.COMPLETED)];
    expect(inboxTasksSignature(before)).not.toBe(inboxTasksSignature(after));
  });

  test("a lastActivityAt change produces a different signature", () => {
    const before = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { lastActivityAt: null })];
    const after = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { lastActivityAt: "2026-05-01T00:00:00.000Z" })];
    expect(inboxTasksSignature(before)).not.toBe(inboxTasksSignature(after));
  });
});

describe("buildInboxTaskViews + filterAndSortInboxList (Fix 2 — split memo)", () => {
  test("buildInboxTaskViews output is query-independent (same result regardless of query)", () => {
    const tasks = [task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Homepage", projectId: "project-a" })];
    const viewsA = buildInboxTaskViews(tasks, PROJECTS);
    const viewsB = buildInboxTaskViews(tasks, PROJECTS);
    // Both calls return identical structure; query plays no part.
    expect(viewsA[0]?.displayTitle).toBe(viewsB[0]?.displayTitle);
    expect(viewsA[0]?.projectName).toBe("Launch");
  });

  test("filterAndSortInboxList filters by query without rebuilding displayTitle", () => {
    const tasks = [
      task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Homepage refresh" }),
      task("2", TASK_DISPLAY_STATUS.COMPLETED, { title: "Pricing page" }),
    ];
    const views = buildInboxTaskViews(tasks, PROJECTS);
    const result = filterAndSortInboxList(views, { query: "home", status: "all", projectId: "all", creatorId: "all" });
    expect(result.map((t) => t.id)).toEqual(["1"]);
  });

  test("filterAndSortInboxList with empty query returns all views sorted by recency", () => {
    const tasks = [
      task("1", TASK_DISPLAY_STATUS.COMPLETED, { createdAt: "2026-04-21T12:00:00.000Z" }),
      task("2", TASK_DISPLAY_STATUS.RUNNING, { createdAt: "2026-04-23T12:00:00.000Z" }),
    ];
    const views = buildInboxTaskViews(tasks, PROJECTS);
    const result = filterAndSortInboxList(views, { query: "", status: "all", projectId: "all", creatorId: "all" });
    expect(result.map((t) => t.id)).toEqual(["2", "1"]);
  });

  test("buildInboxList (wrapper) produces same results as split functions composed", () => {
    const tasks = [
      task("1", TASK_DISPLAY_STATUS.COMPLETED, { title: "Landing page" }),
      task("2", TASK_DISPLAY_STATUS.RUNNING, { title: "Blog redesign" }),
    ];
    const filters = { query: "landing", status: "all" as const, projectId: "all" as const, creatorId: "all" as const };
    const viaWrapper = buildInboxList(tasks, PROJECTS, filters);
    const viaSplit = filterAndSortInboxList(buildInboxTaskViews(tasks, PROJECTS), filters);
    expect(viaWrapper.map((t) => t.id)).toEqual(viaSplit.map((t) => t.id));
  });
});

describe("prioritizeUnreadInboxList", () => {
  test("keeps unread chats above read chats while preserving recency inside each group", () => {
    const views = buildInboxTaskViews(
      [
        task("1", TASK_DISPLAY_STATUS.COMPLETED, {
          createdAt: "2026-05-31T12:00:00.000Z",
          lastActivityAt: "2026-05-31T12:00:00.000Z",
        }),
        task("2", TASK_DISPLAY_STATUS.COMPLETED, {
          createdAt: "2026-05-31T13:00:00.000Z",
          lastActivityAt: "2026-05-31T13:00:00.000Z",
        }),
        task("3", TASK_DISPLAY_STATUS.COMPLETED, {
          createdAt: "2026-05-31T14:00:00.000Z",
          lastActivityAt: "2026-05-31T14:00:00.000Z",
        }),
      ],
      PROJECTS,
    );

    const prioritized = prioritizeUnreadInboxList(views, {
      "2": "2026-05-31T13:00:00.000Z",
    });

    expect(prioritized.map((item) => item.id)).toEqual(["3", "1", "2"]);
  });
});

describe("mergeInboxTaskPages", () => {
  test("replace mode discards older loaded pages", () => {
    const merged = mergeInboxTaskPages([{ id: "old" }], [{ id: "new" }], "replace");
    expect(merged.map((item) => item.id)).toEqual(["new"]);
  });

  test("append mode adds newly loaded page rows and updates duplicates in place", () => {
    const merged = mergeInboxTaskPages(
      [
        { id: "a", title: "A" },
        { id: "b", title: "old B" },
      ],
      [
        { id: "b", title: "new B" },
        { id: "c", title: "C" },
      ],
      "append",
    );

    expect(merged).toEqual([
      { id: "a", title: "A" },
      { id: "b", title: "new B" },
      { id: "c", title: "C" },
    ]);
  });
});
