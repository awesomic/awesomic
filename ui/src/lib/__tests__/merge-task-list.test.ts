import { describe, expect, test } from "bun:test";
import type { Task } from "../../stores/task-store";
import {
  mergeScopedTaskPage,
  mergeTaskListPage,
  mergeTaskListWithLocalState,
  reconcileTaskListWithLocalMutations,
  rowsBeyondTaskPage,
  sameTask,
  type TaskListMutation,
} from "../merge-task-list";

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    title: null,
    brief: "Build a landing page",
    runId: null,
    artifactRunId: null,
    status: "draft",
    createdAt: new Date("2026-04-21T00:00:00Z").toISOString(),
    artifactPhase: null,
    commentRunId: null,
    creatorName: null,
    createdBy: null,
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId: null,
    ...overrides,
  };
}

describe("mergeTaskListWithLocalState", () => {
  test("adds a new server task that has no local counterpart", () => {
    const server = [makeTask({ id: "task-1" }), makeTask({ id: "task-2", brief: "Deck" })];
    const local: Task[] = [makeTask({ id: "task-1" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged).toHaveLength(2);
    expect(merged[1]?.id).toBe("task-2");
  });

  test("removes tasks absent from the server list", () => {
    const server: Task[] = [makeTask({ id: "task-1" })];
    const local: Task[] = [makeTask({ id: "task-1" }), makeTask({ id: "task-2" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged).toHaveLength(1);
    expect(merged[0]?.id).toBe("task-1");
  });

  test("preserves local artifactRunId when server value is null", () => {
    const server = [makeTask({ id: "task-1", artifactRunId: null, artifactPhase: null })];
    const local = [makeTask({ id: "task-1", artifactRunId: "run-sse-xyz", artifactPhase: "ui_design" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged[0]?.artifactRunId).toBe("run-sse-xyz");
    expect(merged[0]?.artifactPhase).toBe("ui_design");
  });

  test("server wins for updated title / brief / createdAt", () => {
    const server = [makeTask({ id: "task-1", title: "Updated", brief: "New brief" })];
    const local = [makeTask({ id: "task-1", title: "Old", brief: "Old brief" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged[0]?.title).toBe("Updated");
    expect(merged[0]?.brief).toBe("New brief");
  });

  test("preserves local 'accepted' + runId when server downgrades to draft (optimistic-flip defense)", () => {
    const server = [makeTask({ id: "task-1", status: "draft", runId: null })];
    const local = [makeTask({ id: "task-1", status: "accepted", runId: "run-xyz" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged[0]?.status).toBe("accepted");
    expect(merged[0]?.runId).toBe("run-xyz");
  });

  test("preserves local status when only the in-flight flag is set (no runId yet)", () => {
    const server = [makeTask({ id: "task-1", status: "draft", runId: null })];
    const local = [makeTask({ id: "task-1", status: "accepted", runId: null })];

    const merged = mergeTaskListWithLocalState(server, local, { "task-1": true });

    expect(merged[0]?.status).toBe("accepted");
  });

  test("accepts server status upgrade once the run is visible (guard is a no-op)", () => {
    const server = [makeTask({ id: "task-1", status: "running", runId: "run-xyz" })];
    const local = [makeTask({ id: "task-1", status: "accepted", runId: "run-xyz" })];

    const merged = mergeTaskListWithLocalState(server, local, { "task-1": true });

    expect(merged[0]?.status).toBe("running");
  });

  test("does NOT protect a truly-draft local task (no runId, no in-flight flag)", () => {
    const server = [makeTask({ id: "task-1", status: "draft" })];
    const local = [makeTask({ id: "task-1", status: "draft" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged[0]?.status).toBe("draft");
  });

  test("preserves server ordering", () => {
    const server = [makeTask({ id: "task-3" }), makeTask({ id: "task-1" }), makeTask({ id: "task-2" })];
    const local = [makeTask({ id: "task-1" }), makeTask({ id: "task-2" }), makeTask({ id: "task-3" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged.map((t) => t.id)).toEqual(["task-3", "task-1", "task-2"]);
  });

  test("identity merge when inputs match", () => {
    const server = [makeTask({ id: "task-1", status: "completed", runId: "run-1" })];
    const local = [makeTask({ id: "task-1", status: "completed", runId: "run-1" })];

    const merged = mergeTaskListWithLocalState(server, local);

    expect(merged[0]?.status).toBe("completed");
    expect(merged[0]?.runId).toBe("run-1");
  });
});

describe("reconcileTaskListWithLocalMutations", () => {
  for (const [ordering, requestSnapshot] of [
    ["GET before mutation", {}],
    ["mutation before GET", { created: 1, updated: 2, deleted: 3 }],
  ] as const) {
    test(`preserves create, update, and delete for ${ordering}`, () => {
      const created = makeTask({ id: "created", title: "Created" });
      const updated = makeTask({ id: "updated", title: "New name" });
      const staleUpdated = makeTask({ id: "updated", title: "Old name" });
      const staleDeleted = makeTask({ id: "deleted" });
      const mutations: Record<string, TaskListMutation> = {
        created: { generation: 1, kind: "upsert", task: created, patch: created },
        updated: { generation: 2, kind: "upsert", task: updated, patch: { title: "New name" } },
        deleted: { generation: 3, kind: "delete", phase: "committed" },
      };

      const result = reconcileTaskListWithLocalMutations(
        [staleUpdated, staleDeleted],
        [created, updated],
        {},
        mutations,
        requestSnapshot,
      );

      expect(result.tasks.map(({ id, title }) => ({ id, title }))).toEqual([
        { id: "updated", title: "New name" },
        { id: "created", title: "Created" },
      ]);
      expect(result.acknowledgedMutationIds).toEqual([]);
    });
  }

  test("acknowledges matching upserts and committed authoritative absence", () => {
    const created = makeTask({ id: "created", title: "Created" });
    const updated = makeTask({ id: "updated", title: "New name" });
    const mutations: Record<string, TaskListMutation> = {
      created: { generation: 1, kind: "upsert", task: created, patch: created },
      updated: { generation: 2, kind: "upsert", task: updated, patch: { title: "New name" } },
      deleted: { generation: 3, kind: "delete", phase: "committed" },
    };

    const result = reconcileTaskListWithLocalMutations([created, updated], [created, updated], {}, mutations, {
      created: 1,
      updated: 2,
      deleted: 3,
    });

    expect(result.acknowledgedMutationIds.sort()).toEqual(["created", "deleted", "updated"]);
  });

  test("keeps server-authoritative absence when no local mutation protects the id", () => {
    const local = makeTask({ id: "server-deleted" });
    const result = reconcileTaskListWithLocalMutations([], [local], {}, {}, {});
    expect(result.tasks).toEqual([]);
  });
});

describe("mergeTaskListPage", () => {
  test("keeps the chats a 24-row page never mentioned, including other projects'", () => {
    const cached = [
      makeTask({ id: "old-project-chat", projectId: "project-a" }),
      makeTask({ id: "other-project-chat", projectId: "project-b" }),
      makeTask({ id: "on-page", brief: "stale" }),
    ];
    const { tasks } = mergeTaskListPage([makeTask({ id: "on-page", brief: "fresh" })], cached, {}, {});

    expect(tasks.map((t) => t.id)).toEqual(["old-project-chat", "other-project-chat", "on-page"]);
    expect(tasks.find((t) => t.id === "on-page")?.brief).toBe("fresh");
  });

  test("leaves an untouched cached row as the very same object, so unrelated rows do not re-render", () => {
    const untouched = makeTask({ id: "untouched" });
    const { tasks } = mergeTaskListPage(
      [makeTask({ id: "on-page" })],
      [untouched, makeTask({ id: "on-page" })],
      {},
      {},
    );

    expect(tasks[0]).toBe(untouched);
  });

  test("does not forget a chat archived elsewhere while the page was in flight", () => {
    const mutations: Record<string, TaskListMutation> = {
      "archived-elsewhere": { generation: 1, kind: "delete", phase: "committed" },
    };
    const { tasks } = mergeTaskListPage(
      [makeTask({ id: "on-page" })],
      [makeTask({ id: "archived-elsewhere" }), makeTask({ id: "on-page" })],
      {},
      mutations,
    );

    // The tombstone still hides it, and the page had no authority to retire it.
    expect(tasks.map((t) => t.id)).toEqual(["archived-elsewhere", "on-page"]);
  });

  test("hides a chat the page returned but the user has just archived", () => {
    const mutations: Record<string, TaskListMutation> = {
      "on-page": { generation: 1, kind: "delete", phase: "committed" },
    };
    const { tasks } = mergeTaskListPage([makeTask({ id: "on-page" })], [makeTask({ id: "on-page" })], {}, mutations);

    expect(tasks).toEqual([]);
  });

  test("keeps a rename the user just made, even when the page still carries the old title", () => {
    const mutations: Record<string, TaskListMutation> = {
      "on-page": {
        generation: 1,
        kind: "upsert",
        task: makeTask({ id: "on-page", title: "Renamed" }),
        patch: { title: "Renamed" },
      },
    };
    const { tasks } = mergeTaskListPage(
      [makeTask({ id: "on-page", title: "Server title" })],
      [makeTask({ id: "on-page", title: "Renamed" })],
      {},
      mutations,
    );

    expect(tasks[0]?.title).toBe("Renamed");
  });

  test("shows a chat created after the list was loaded", () => {
    const { tasks } = mergeTaskListPage(
      [makeTask({ id: "brand-new" }), makeTask({ id: "on-page" })],
      [makeTask({ id: "on-page" })],
      {},
      {},
    );

    expect(tasks.map((t) => t.id)).toEqual(["on-page", "brand-new"]);
  });

  test("does not undo an optimistic generate while the request is still in flight", () => {
    const { tasks } = mergeTaskListPage(
      [makeTask({ id: "on-page", status: "draft", runId: null })],
      [makeTask({ id: "on-page", status: "accepted", runId: "run-1" })],
      { "on-page": true },
      {},
    );

    expect(tasks[0]?.status).toBe("accepted");
    expect(tasks[0]?.runId).toBe("run-1");
  });

  test("keeps a live artifact phase the page response does not carry yet", () => {
    const { tasks } = mergeTaskListPage(
      [makeTask({ id: "on-page", artifactRunId: null, artifactPhase: null })],
      [makeTask({ id: "on-page", artifactRunId: "run-9", artifactPhase: "building" })],
      {},
      {},
    );

    expect(tasks[0]?.artifactRunId).toBe("run-9");
    expect(tasks[0]?.artifactPhase).toBe("building");
  });

  test("reports nothing acknowledged: a partial page cannot retire a mutation record", () => {
    const mutations: Record<string, TaskListMutation> = {
      "on-page": {
        generation: 1,
        kind: "upsert",
        task: makeTask({ id: "on-page", title: "Renamed" }),
        patch: { title: "Renamed" },
      },
    };
    const merged = mergeTaskListPage(
      [makeTask({ id: "on-page", title: "Renamed" })],
      [makeTask({ id: "on-page", title: "Renamed" })],
      {},
      mutations,
    );

    expect(Object.keys(merged)).toEqual(["tasks"]);
  });
});

describe("rowsBeyondTaskPage", () => {
  const row = (id: string, lastActivityAt: string) => makeTask({ id, lastActivityAt, createdAt: lastActivityAt });

  test("keeps cached rows older than the page's oldest row, by reference", () => {
    const older = row("older", "2026-10-01T00:00:00.000Z");
    const cached = [row("gone", "2026-10-08T00:00:00.000Z"), older];

    const kept = rowsBeyondTaskPage(cached, [row("newest", "2026-10-07T00:00:00.000Z")]);

    expect(kept).toEqual([older]);
    expect(kept[0]).toBe(older);
  });

  test("keeps a tie at the cutoff and never repeats a row the page returned", () => {
    const tie = row("tie", "2026-10-05T00:00:00.000Z");
    const listed = row("listed", "2026-10-05T00:00:00.000Z");

    expect(rowsBeyondTaskPage([tie, listed], [row("newest", "2026-10-07T00:00:00.000Z"), listed])).toEqual([tie]);
  });

  test("an empty page keeps everything", () => {
    const cached = [row("a", "2026-10-08T00:00:00.000Z")];

    expect(rowsBeyondTaskPage(cached, [])).toEqual(cached);
  });
});

describe("unchanged rows keep their identity", () => {
  test("sameTask compares flat fields and small arrays by value", () => {
    const a = makeTask({ participants: [{ userId: "u", name: null, email: "u@x", avatarUrl: null }] });
    expect(sameTask(a, { ...a, participants: [{ userId: "u", name: null, email: "u@x", avatarUrl: null }] })).toBe(
      true,
    );
    expect(sameTask(a, { ...a, title: "Other" })).toBe(false);
    expect(sameTask(a, { ...a, participants: [] })).toBe(false);
  });

  test("a page row equal to the cached one returns the cached object", () => {
    const cached = makeTask({ id: "same" });
    const merged = mergeTaskListPage([{ ...cached }], [cached], {}, {});
    expect(merged.tasks[0]).toBe(cached);
  });

  test("a changed page row is a new object", () => {
    const cached = makeTask({ id: "changed" });
    const merged = mergeTaskListPage([{ ...cached, title: "New" }], [cached], {}, {});
    expect(merged.tasks[0]).not.toBe(cached);
    expect(merged.tasks[0]?.title).toBe("New");
  });
});

describe("mergeScopedTaskPage", () => {
  const inP1 = (task: Task) => task.projectId === "p1";
  const row = (id: string, projectId: string, lastActivityAt: string) =>
    makeTask({ id, projectId, lastActivityAt, createdAt: lastActivityAt });
  const cache = (tasks: Task[], mutations: Record<string, TaskListMutation> = {}) => ({
    tasks,
    generatingTasks: {},
    taskListMutations: mutations,
  });

  test("leaves other projects alone and drops this project's newer rows the page no longer lists", () => {
    const other = row("other", "p2", "2026-10-08T00:00:00.000Z");
    const gone = row("gone", "p1", "2026-10-08T00:00:00.000Z");
    const older = row("older", "p1", "2026-10-01T00:00:00.000Z");
    const page = [row("listed", "p1", "2026-10-05T00:00:00.000Z")];

    const merged = mergeScopedTaskPage(inP1, page, true, cache([other, gone, older]));

    expect(merged.map((task) => task.id)).toEqual(["other", "older", "listed"]);
  });

  test("a page with nothing behind it is the whole project", () => {
    const older = row("older", "p1", "2026-10-01T00:00:00.000Z");

    expect(mergeScopedTaskPage(inP1, [], false, cache([older]))).toEqual([]);
  });

  test("keeps a local create the server has not answered yet", () => {
    const created = row("created", "p1", "2026-10-09T00:00:00.000Z");
    const mutations: Record<string, TaskListMutation> = {
      created: { generation: 1, kind: "upsert", task: created, patch: {} },
    };

    const merged = mergeScopedTaskPage(inP1, [], false, cache([created], mutations));

    expect(merged.map((task) => task.id)).toEqual(["created"]);
  });
});
