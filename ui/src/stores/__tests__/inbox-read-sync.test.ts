import { beforeEach, describe, expect, mock, test } from "bun:test";

const markCalls: Array<{ taskId: string; activityAt: string }> = [];
const batchCalls: Array<ReadonlyArray<{ taskId: string; activityAt: string }>> = [];
const clearCalls: string[] = [];
let markFails = false;
let batchFails = false;
let batchFailsFromCall = 0;
let clearFails = false;
let holdMark: Promise<void> | null = null;
let releaseMark: (() => void) | null = null;
let holdBatch: Promise<void> | null = null;
let releaseBatch: (() => void) | null = null;

mock.module("../../api/task-read-receipts", () => ({
  markTaskReadReceipt: async (taskId: string, activityAt: string) => {
    markCalls.push({ taskId, activityAt });
    if (holdMark) await holdMark;
    if (markFails) throw new Error("network");
  },
  markTaskReadReceipts: async (entries: ReadonlyArray<{ taskId: string; activityAt: string }>) => {
    batchCalls.push(entries);
    if (holdBatch) await holdBatch;
    if (batchFails || batchFailsFromCall === batchCalls.length) throw new Error("network");
  },
  clearTaskReadReceipt: async (taskId: string) => {
    clearCalls.push(taskId);
    if (clearFails) throw new Error("network");
  },
}));

// The store persists through `globalThis.localStorage`, which this runtime does
// not provide; a minimal shim makes what gets written observable.
const persistedEntries = new Map<string, string>();
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: {
    getItem: (key: string) => persistedEntries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      persistedEntries.set(key, value);
    },
    removeItem: (key: string) => {
      persistedEntries.delete(key);
    },
  },
});

const { useInboxReadStore } = await import("../inbox-read-store");

// Receipt writes are chained per task, so a single macrotask is not enough to
// drain a queued pair — flush a few turns.
const settle = async () => {
  for (let turn = 0; turn < 6; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
};

beforeEach(() => {
  markCalls.length = 0;
  batchCalls.length = 0;
  clearCalls.length = 0;
  markFails = false;
  batchFails = false;
  batchFailsFromCall = 0;
  clearFails = false;
  holdMark = null;
  releaseMark = null;
  holdBatch = null;
  releaseBatch = null;
  useInboxReadStore.setState({ readAt: {}, pending: {} });
});

describe("read state syncs with the server", () => {
  test("hydration adopts a receipt written on another device", () => {
    useInboxReadStore.getState().hydrateFromServer([{ id: "t1", readActivityAt: "2026-08-18T10:00:00.000Z" }]);
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T10:00:00.000Z");
  });

  test("hydration drops a receipt another device cleared", () => {
    useInboxReadStore.setState({ readAt: { t1: "2026-08-18T10:00:00.000Z" } });
    useInboxReadStore.getState().hydrateFromServer([{ id: "t1", readActivityAt: null }]);
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
  });

  test("hydration leaves an in-flight optimistic write alone", () => {
    useInboxReadStore.setState({ readAt: { t1: "2026-08-18T12:00:00.000Z" }, pending: { t1: true } });
    useInboxReadStore.getState().hydrateFromServer([{ id: "t1", readActivityAt: null }]);
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T12:00:00.000Z");
  });

  test("opening a chat marks it read locally and leaves posting to the heartbeat", async () => {
    useInboxReadStore.getState().markRead("t1", "2026-08-18T10:00:00.000Z");
    await settle();
    expect(markCalls).toEqual([]);
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T10:00:00.000Z");
  });

  test("marking read from a gesture posts the acknowledged activity and settles pending", async () => {
    useInboxReadStore.getState().markReadEverywhere("t1", "2026-08-18T10:00:00.000Z");
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T10:00:00.000Z");
    await settle();
    expect(markCalls).toEqual([{ taskId: "t1", activityAt: "2026-08-18T10:00:00.000Z" }]);
    expect(useInboxReadStore.getState().pending.t1).toBeUndefined();
  });

  test("marking unread clears the receipt on the server", async () => {
    useInboxReadStore.setState({ readAt: { t1: "2026-08-18T10:00:00.000Z" }, pending: {} });
    useInboxReadStore.getState().markUnread("t1");
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
    await settle();
    expect(clearCalls).toEqual(["t1"]);
  });

  test("a failed clear restores the receipt", async () => {
    clearFails = true;
    useInboxReadStore.setState({ readAt: { t1: "2026-08-18T10:00:00.000Z" }, pending: {} });
    useInboxReadStore.getState().markUnread("t1");
    await settle();
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T10:00:00.000Z");
    expect(useInboxReadStore.getState().pending.t1).toBeUndefined();
  });

  test("a failed gesture mark-read rolls back to unread", async () => {
    markFails = true;
    useInboxReadStore.getState().markReadEverywhere("t1", "2026-08-18T10:00:00.000Z");
    await settle();
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
  });
  test("marking the whole list read sends the changed chats as one request", async () => {
    useInboxReadStore.setState({ readAt: { t2: "2026-08-18T10:00:00.000Z" }, pending: {} });
    useInboxReadStore.getState().markAllRead([
      { id: "t1", activityAt: "2026-08-18T10:00:00.000Z" },
      { id: "t2", activityAt: "2026-08-18T09:00:00.000Z" },
      { id: "t3", activityAt: "2026-08-18T11:00:00.000Z" },
    ]);
    await settle();
    // One request, not one per chat: the per-user receipt budget is 20/min.
    expect(batchCalls).toHaveLength(1);
    expect(markCalls).toHaveLength(0);
    expect(batchCalls[0]?.map((entry) => entry.taskId).sort()).toEqual(["t1", "t3"]);
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T10:00:00.000Z");
    expect(useInboxReadStore.getState().readAt.t3).toBe("2026-08-18T11:00:00.000Z");
    expect(useInboxReadStore.getState().pending.t1).toBeUndefined();
  });

  test("a read/unread double tap reaches the server in the order it was tapped", async () => {
    // The read POST is held open, so both mutations are outstanding at once.
    holdMark = new Promise<void>((resolve) => {
      releaseMark = resolve;
    });
    useInboxReadStore.getState().markReadEverywhere("t1", "2026-08-18T10:00:00.000Z");
    useInboxReadStore.getState().markUnread("t1");
    await settle();
    // The DELETE must not overtake the POST it was tapped after.
    expect(clearCalls).toHaveLength(0);
    releaseMark?.();
    await settle();
    expect(clearCalls).toEqual(["t1"]);
    expect(useInboxReadStore.getState().pending.t1).toBeUndefined();
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
  });

  test("a chat toggled during a mark-all lands after the batch, not before it", async () => {
    holdBatch = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    useInboxReadStore.getState().markAllRead([{ id: "t1", activityAt: "2026-08-18T10:00:00.000Z" }]);
    await settle();
    useInboxReadStore.getState().markUnread("t1");
    await settle();
    // The batch reserved t1's queue for its whole flight.
    expect(clearCalls).toHaveLength(0);
    releaseBatch?.();
    await settle();
    expect(clearCalls).toEqual(["t1"]);
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
  });

  test("a chat in a later chunk is reserved before the first chunk goes out", async () => {
    const entries = Array.from({ length: 150 }, (_, index) => ({
      id: `task-${index}`,
      activityAt: "2026-08-18T10:00:00.000Z",
    }));
    holdBatch = new Promise<void>((resolve) => {
      releaseBatch = resolve;
    });
    useInboxReadStore.getState().markAllRead(entries);
    await settle();
    // task-120 lives in the second chunk, which has not been sent yet.
    useInboxReadStore.getState().markUnread("task-120");
    await settle();
    expect(clearCalls).toHaveLength(0);
    releaseBatch?.();
    await settle();
    expect(clearCalls).toEqual(["task-120"]);
    expect(useInboxReadStore.getState().readAt["task-120"]).toBeUndefined();
  });

  test("a mark-all above the server limit travels as several requests", async () => {
    const entries = Array.from({ length: 150 }, (_, index) => ({
      id: `task-${index}`,
      activityAt: "2026-08-18T10:00:00.000Z",
    }));
    useInboxReadStore.getState().markAllRead(entries);
    await settle();
    expect(batchCalls.map((call) => call.length)).toEqual([100, 50]);
    expect(useInboxReadStore.getState().readAt["task-149"]).toBe("2026-08-18T10:00:00.000Z");
  });

  test("a just-opened chat survives a poll that has not seen its receipt yet", () => {
    useInboxReadStore.getState().markRead("t1", "2026-08-18T10:00:00.000Z");
    useInboxReadStore.getState().hydrateFromServer([{ id: "t1", readActivityAt: null }]);
    expect(useInboxReadStore.getState().readAt.t1).toBe("2026-08-18T10:00:00.000Z");
  });

  test("a failed mark-all-read rolls its chat back to unread", async () => {
    batchFails = true;
    useInboxReadStore.getState().markAllRead([{ id: "t1", activityAt: "2026-08-18T10:00:00.000Z" }]);
    await settle();
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
  });

  test("an open-chat heartbeat cannot restore a receipt the user just cleared", async () => {
    // The heartbeat's POST is held open while the row is marked unread, the way
    // an in-flight request overlaps a gesture in the sidebar.
    holdMark = new Promise<void>((resolve) => {
      releaseMark = resolve;
    });
    useInboxReadStore.getState().markReadEverywhere("t1", "2026-08-18T10:00:00.000Z");
    useInboxReadStore.getState().markUnread("t1");
    releaseMark?.();
    await settle();
    expect(markCalls).toHaveLength(1);
    expect(clearCalls).toEqual(["t1"]);
    expect(useInboxReadStore.getState().readAt.t1).toBeUndefined();
  });

  test("a reload never restores an in-flight write marker", () => {
    // `pending` belongs to this tab's promises. If it survived a reload, every
    // later poll would skip that chat and the device would stop mirroring.
    holdMark = new Promise<void>(() => {});
    useInboxReadStore.getState().markReadEverywhere("t1", "2026-08-18T10:00:00.000Z");
    expect(useInboxReadStore.getState().pending.t1).toBeGreaterThan(0);

    const persisted = JSON.parse(persistedEntries.get("somic.inbox_read_state") ?? "{}");
    expect(persisted.state?.readAt?.t1).toBe("2026-08-18T10:00:00.000Z");
    expect(persisted.state?.pending).toBeUndefined();
  });

  test("a later chunk failing keeps the chats an earlier chunk already saved read", async () => {
    const entries = Array.from({ length: 150 }, (_, index) => ({
      id: `task-${index}`,
      activityAt: "2026-08-18T10:00:00.000Z",
    }));
    batchFailsFromCall = 2;
    useInboxReadStore.getState().markAllRead(entries);
    await settle();
    expect(useInboxReadStore.getState().readAt["task-0"]).toBe("2026-08-18T10:00:00.000Z");
    expect(useInboxReadStore.getState().readAt["task-149"]).toBeUndefined();
  });
});

test("explicit receipt actions reject after rollback while ignored legacy actions stay handled", async () => {
  markFails = true;
  await expect(
    useInboxReadStore.getState().markReadEverywhere("failed-read", "2026-08-18T10:00:00.000Z"),
  ).rejects.toThrow("network");
  expect(useInboxReadStore.getState().readAt["failed-read"]).toBeUndefined();
  useInboxReadStore.setState({ readAt: { "failed-clear": "2026-08-18T10:00:00.000Z" } });
  clearFails = true;
  await expect(useInboxReadStore.getState().markUnread("failed-clear")).rejects.toThrow("network");
  expect(useInboxReadStore.getState().readAt["failed-clear"]).toBe("2026-08-18T10:00:00.000Z");
  useInboxReadStore.getState().markUnread("ignored-failure");
  await settle();
  expect(useInboxReadStore.getState().pending["ignored-failure"]).toBeUndefined();
});
