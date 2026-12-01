/**
 * The actions a phone chat row performs, exercised through the hook itself.
 * The interesting parts are the failure paths: an archive that fails must lift
 * its removal guard and put the row back, and a rename that fails must not keep
 * the optimistic title.
 */

import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";

const calls: string[] = [];
let archiveImpl: () => Promise<unknown> = async () => ({});
let unarchiveImpl: () => Promise<unknown> = async () => ({});
let renameImpl: (title: string) => Promise<unknown> = async () => ({});
let fetchImpl: () => Promise<unknown> = async () => [];

mock.module("@/api/tasks", () => ({
  archiveTask: (id: string) => {
    calls.push(`archiveTask:${id}`);
    return archiveImpl();
  },
  unarchiveTask: (id: string) => {
    calls.push(`unarchiveTask:${id}`);
    return unarchiveImpl();
  },
  updateTaskApi: (id: string, patch: Record<string, unknown>) => {
    calls.push(`updateTaskApi:${id}:${JSON.stringify(patch)}`);
    return renameImpl(String(patch.title));
  },
}));

mock.module("@/lib/home-board-stale", () => ({
  HOME_BOARD_STALE_EVENT: "home-board-stale",
  announceHomeBoardStale: () => calls.push("announceHomeBoardStale"),
}));

const toasts: string[] = [];
let lastUndo: (() => void) | null = null;
mock.module("sonner", () => ({
  toast: {
    success: (message: string, options?: { action?: { onClick: () => void } }) => {
      toasts.push(`success:${message}`);
      lastUndo = options?.action?.onClick ?? null;
    },
    error: (message: string) => toasts.push(`error:${message}`),
  },
}));

let renameGeneration = 0;
let currentRenameGeneration: number | null = null;
const removedTasks = new Map<string, { task: { id: string; title: string }; index: number }>();
const taskStore = {
  tasks: [{ id: "task-3", title: "Old name" }],
  beginTaskRemoval: (id: string) => {
    calls.push(`beginTaskRemoval:${id}`);
    const index = taskStore.tasks.findIndex((task) => task.id === id);
    const task = taskStore.tasks[index];
    if (task) removedTasks.set(id, { task, index });
    taskStore.tasks = taskStore.tasks.filter((item) => item.id !== id);
  },
  endTaskRemoval: (id: string, committed = false) => {
    calls.push(`endTaskRemoval:${id}:${committed}`);
    const removed = removedTasks.get(id);
    if (!committed && removed && !taskStore.tasks.some((task) => task.id === id)) {
      taskStore.tasks = [
        ...taskStore.tasks.slice(0, removed.index),
        removed.task,
        ...taskStore.tasks.slice(removed.index),
      ];
    }
    removedTasks.delete(id);
  },
  fetchTasks: () => {
    calls.push("fetchTasks");
    return fetchImpl();
  },
  beginTaskRename: (id: string, title: string) => {
    const task = taskStore.tasks.find((item) => item.id === id);
    if (!task) return null;
    renameGeneration += 1;
    currentRenameGeneration = renameGeneration;
    const token = { taskId: id, generation: renameGeneration, previousTitle: task.title, previousMutation: null };
    task.title = title;
    calls.push(`beginTaskRename:${id}:${title}:${renameGeneration}`);
    return token;
  },
  rollbackTaskRename: (token: { taskId: string; generation: number; previousTitle: string }) => {
    calls.push(`rollbackTaskRename:${token.taskId}:${token.generation}`);
    if (currentRenameGeneration !== token.generation) return;
    const task = taskStore.tasks.find((item) => item.id === token.taskId);
    if (task) task.title = token.previousTitle;
    currentRenameGeneration = null;
  },
};
mock.module("@/stores/task-store", () => ({
  useTaskStore: { getState: () => taskStore },
  snapshotTaskForUndo: (id: string) => ({ id, row: taskStore.tasks.find((task) => task.id === id) ?? null }),
  restoreUnarchivedTask: (snapshot: { id: string; row: { id: string; title: string } | null }) => {
    calls.push(`restoreUnarchivedTask:${snapshot.id}:${snapshot.row?.title ?? "unknown row"}`);
    taskStore.endTaskRemoval(snapshot.id, false);
    if (snapshot.row && !taskStore.tasks.some((task) => task.id === snapshot.id)) taskStore.tasks.push(snapshot.row);
  },
}));

const readStore = {
  markRead: (id: string, iso: string | null) => calls.push(`markRead:${id}:${iso}`),
  markReadEverywhere: (id: string, iso: string | null) => calls.push(`markReadEverywhere:${id}:${iso}`),
  markUnread: (id: string) => calls.push(`markUnread:${id}`),
};
mock.module("@/stores/inbox-read-store", () => ({ useInboxReadStore: { getState: () => readStore } }));

const { useMobileChatRowActions } = await import("../use-mobile-chat-row-actions");

type Actions = ReturnType<typeof useMobileChatRowActions>;
let root: Root | null = null;
let restoreGlobals: (() => void) | null = null;

async function mountActions(): Promise<Actions> {
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const installed = { document, window } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
  restoreGlobals = () => Object.assign(globalThis, saved);

  let actions: Actions | null = null;
  function Host() {
    actions = useMobileChatRowActions();
    return null;
  }
  const container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(Host));
  });
  if (!actions) throw new Error("hook did not mount");
  return actions;
}

describe("useMobileChatRowActions", () => {
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    restoreGlobals?.();
    restoreGlobals = null;
    calls.length = 0;
    toasts.length = 0;
    lastUndo = null;
    archiveImpl = async () => ({});
    unarchiveImpl = async () => ({});
    renameImpl = async () => ({});
    fetchImpl = async () => [];
    taskStore.tasks = [{ id: "task-3", title: "Old name" }];
    renameGeneration = 0;
    currentRenameGeneration = null;
    removedTasks.clear();
  });

  test("archive guards the row, commits it without re-reading the list, then offers Undo", async () => {
    const actions = await mountActions();
    taskStore.tasks = [{ id: "task-1", title: "Pricing page" }];
    await act(async () => {
      actions.archiveChat("task-1", "Pricing page");
      await Promise.resolve();
    });
    // The committed removal keeps the row out on its own; no list re-read.
    // A person's task also leaves My tasks, so an open board is told to re-read.
    expect(calls).toEqual([
      "beginTaskRemoval:task-1",
      "archiveTask:task-1",
      "endTaskRemoval:task-1:true",
      "announceHomeBoardStale",
    ]);
    expect(toasts).toEqual(["success:Archived “Pricing page”"]);
    expect(lastUndo).toBeTypeOf("function");

    calls.length = 0;
    await act(async () => {
      lastUndo?.();
      await Promise.resolve();
    });
    // Undo puts back the row seen before archiving, still without a list re-read.
    expect(calls).toEqual([
      "unarchiveTask:task-1",
      "restoreUnarchivedTask:task-1:Pricing page",
      "endTaskRemoval:task-1:false",
      "announceHomeBoardStale",
    ]);
    expect(taskStore.tasks).toEqual([{ id: "task-1", title: "Pricing page" }]);
  });

  test("a failed archive lifts the guard and puts the row back", async () => {
    const actions = await mountActions();
    taskStore.tasks = [{ id: "task-2", title: "Launch deck" }];
    archiveImpl = () => Promise.reject(new Error("offline"));
    fetchImpl = () => Promise.reject(new Error("still offline"));
    await act(async () => {
      actions.archiveChat("task-2", "Launch deck");
      await Promise.resolve();
      await Promise.resolve();
    });
    // A failure may still have committed server-side, so it settles with one refresh.
    expect(calls).toEqual([
      "beginTaskRemoval:task-2",
      "archiveTask:task-2",
      "endTaskRemoval:task-2:false",
      "fetchTasks",
    ]);
    expect(taskStore.tasks).toEqual([{ id: "task-2", title: "Launch deck" }]);
    expect(toasts).toEqual(["error:Couldn't archive this chat. Try again."]);
  });

  test("a failed Undo keeps the committed tombstone until unarchive succeeds", async () => {
    const actions = await mountActions();
    await act(async () => {
      actions.archiveChat("task-1", "Pricing page");
      await Promise.resolve();
    });
    calls.length = 0;
    toasts.length = 0;
    unarchiveImpl = () => Promise.reject(new Error("offline"));

    await act(async () => {
      lastUndo?.();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(calls).toEqual(["unarchiveTask:task-1"]);
    expect(toasts).toEqual(["error:Couldn't bring that chat back."]);
  });

  test("rename is optimistic and rolls back when the write fails", async () => {
    const actions = await mountActions();
    await act(async () => {
      actions.renameChat("task-3", "New name");
      await Promise.resolve();
    });
    expect(calls).toEqual(["beginTaskRename:task-3:New name:1", 'updateTaskApi:task-3:{"title":"New name"}']);

    calls.length = 0;
    renameImpl = () => Promise.reject(new Error("offline"));
    await act(async () => {
      actions.renameChat("task-3", "Another name");
      await Promise.resolve();
    });
    expect(calls).toEqual([
      "beginTaskRename:task-3:Another name:2",
      'updateTaskApi:task-3:{"title":"Another name"}',
      "rollbackTaskRename:task-3:2",
      "fetchTasks",
    ]);
    expect(taskStore.tasks[0]?.title).toBe("New name");
    expect(toasts).toEqual(["error:Couldn't rename this chat. Try again."]);
  });

  test("read state toggles both ways and opening a chat reads it", async () => {
    const actions = await mountActions();
    await act(async () => {
      actions.toggleRead("task-4", "2026-08-21T10:00:00Z", true);
      actions.toggleRead("task-4", "2026-08-21T10:00:00Z", false);
      actions.readOnOpen("task-5", "2026-08-21T11:00:00Z");
    });
    expect(calls).toEqual([
      "markReadEverywhere:task-4:2026-08-21T10:00:00Z",
      "markUnread:task-4",
      "markRead:task-5:2026-08-21T11:00:00Z",
    ]);
  });
});
