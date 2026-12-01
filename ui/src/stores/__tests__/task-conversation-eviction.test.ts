import { describe, expect, it } from "bun:test";
import type { TaskConversationItem, TaskConversationPage } from "../../api/task-conversation";
import { createTaskConversationRetention } from "../task-conversation-retention";
import { createTaskConversationStore, type TaskConversationAccess } from "../task-conversation-store";

const ACCESS: TaskConversationAccess = { principalKey: "user-a:team-a", generation: 1 };

describe("task conversation retention", () => {
  it("lists unheld tasks past the limit, least recently used first", () => {
    const retention = createTaskConversationRetention(2);
    for (const id of ["a", "b", "c", "d"]) retention.touch(id);
    expect(retention.evictable(["a", "b", "c", "d"])).toEqual(["a", "b"]);
    retention.touch("a");
    expect(retention.evictable(["a", "b", "c", "d"])).toEqual(["b", "c"]);
  });

  it("never lists a held task, and a release counts as a fresh use", () => {
    const retention = createTaskConversationRetention(1);
    retention.retain("a");
    retention.retain("a");
    for (const id of ["b", "c"]) retention.touch(id);
    expect(retention.evictable(["a", "b", "c"])).toEqual(["b"]);
    retention.release("a");
    expect(retention.evictable(["a", "b", "c"])).toEqual(["b"]);
    retention.release("a");
    expect(retention.evictable(["a", "b", "c"])).toEqual(["b", "c"]);
  });

  it("treats a loaded task with no recency mark as the oldest", () => {
    const retention = createTaskConversationRetention(1);
    retention.touch("b");
    expect(retention.evictable(["a", "b"])).toEqual(["a"]);
  });
});

describe("task conversation store eviction", () => {
  it("drops the least recently used unheld chats past the limit", async () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]), recentReleasedLimit: 2 });
    for (const id of ["a", "b", "c", "d"]) await store.getState().loadLatest(id, ACCESS);
    expect(Object.keys(store.getState().tasks).sort()).toEqual(["c", "d"]);
  });

  it("never drops a chat a mounted page holds, however old", async () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]), recentReleasedLimit: 1 });
    const release = store.getState().retainTask("held");
    await store.getState().loadLatest("held", ACCESS);
    for (const id of ["b", "c", "d"]) await store.getState().loadLatest(id, ACCESS);
    expect(Object.keys(store.getState().tasks).sort()).toEqual(["d", "held"]);

    // Let go, it is the most recent release and stays; the next chat opened pushes it out.
    release();
    expect(Object.keys(store.getState().tasks).sort()).toEqual(["held"]);
    await store.getState().loadLatest("e", ACCESS);
    expect(Object.keys(store.getState().tasks)).toEqual(["e"]);
  });

  it("keeps a released chat's history and reading position while it is recent", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () => page([message("m1", 1)]),
      recentReleasedLimit: 2,
    });
    const release = store.getState().retainTask("a");
    await store.getState().loadLatest("a", ACCESS);
    store.getState().setScrollState("a", ACCESS, { scrollTop: 420, followsTail: false });
    release();
    await store.getState().loadLatest("b", ACCESS);

    expect(store.getState().tasks.a).toMatchObject({ scrollTop: 420, followsTail: false });
    expect(store.getState().tasks.a?.items.map((item) => item.id)).toEqual(["m1"]);
  });

  it("ignores a page that lands after its chat was dropped, and reopens it cleanly", async () => {
    const pending = deferred<TaskConversationPage>();
    let calls = 0;
    const store = createTaskConversationStore({
      fetchPage: (taskId) => {
        calls += 1;
        return taskId === "slow" && calls === 1 ? pending.promise : Promise.resolve(page([message(`${taskId}-1`, 1)]));
      },
      recentReleasedLimit: 0,
    });
    const release = store.getState().retainTask("slow");
    const slowLoad = store.getState().loadLatest("slow", ACCESS);
    release();
    expect(store.getState().tasks.slow).toBeUndefined();

    pending.resolve(page([message("stale", 1)]));
    await slowLoad;
    expect(store.getState().tasks.slow).toBeUndefined();

    const releaseAgain = store.getState().retainTask("slow");
    await store.getState().loadLatest("slow", ACCESS);
    expect(store.getState().tasks.slow?.items.map((item) => item.id)).toEqual(["slow-1"]);
    expect(store.getState().tasks.slow?.loadState).toBe("ready");
    releaseAgain();
  });

  it("a release runs once, however often it is called", async () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]), recentReleasedLimit: 0 });
    const first = store.getState().retainTask("a");
    const second = store.getState().retainTask("a");
    await store.getState().loadLatest("a", ACCESS);
    first();
    first();
    expect(store.getState().tasks.a).toBeDefined();
    second();
    expect(store.getState().tasks.a).toBeUndefined();
  });
});

function page(items: TaskConversationItem[]): TaskConversationPage {
  return { items, nextCursor: null, hasMore: false };
}

function message(id: string, seq: number): TaskConversationItem {
  return {
    id,
    epochIndex: 1,
    seq,
    createdAt: "2026-10-28T00:00:00.000Z",
    type: "message",
    sourceSessionId: "session-1",
    role: "user",
    text: id,
    model: null,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
