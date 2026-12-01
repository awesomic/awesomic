import { describe, expect, test } from "bun:test";
import { createChatPinsStore } from "../chat-pins-store";

type Answer = { resolve: (value: { pinned: boolean }) => void; reject: (error: Error) => void };

function deferredApi() {
  const answers: Answer[] = [];
  const api = {
    setTaskPinned: () =>
      new Promise<{ pinned: boolean }>((resolve, reject) => {
        answers.push({ resolve, reject });
      }),
    now: () => 1_000,
  };
  const answer = (index: number): Answer => {
    const found = answers[index];
    if (!found) throw new Error(`no request ${index}`);
    return found;
  };
  return { api, answer };
}

describe("chat pins store", () => {
  test("stars optimistically and keeps the server's answer with when it settled", async () => {
    const { api, answer } = deferredApi();
    const store = createChatPinsStore(api);
    const pending = store.getState().togglePinned("task-1", true);
    expect(store.getState().overrides).toEqual({ "task-1": { pinned: true, settledAt: Number.POSITIVE_INFINITY } });
    answer(0).resolve({ pinned: true });
    await pending;
    expect(store.getState().overrides).toEqual({ "task-1": { pinned: true, settledAt: 1_000 } });
  });

  test("puts the star back when the server refuses", async () => {
    const store = createChatPinsStore({ setTaskPinned: () => Promise.reject(new Error("offline")) });
    store.setState({ overrides: { "task-1": { pinned: true, settledAt: 5 } } });
    await expect(store.getState().togglePinned("task-1", false)).rejects.toThrow("offline");
    expect(store.getState().overrides).toEqual({ "task-1": { pinned: true, settledAt: 5 } });

    await expect(store.getState().togglePinned("task-2", true)).rejects.toThrow("offline");
    expect(store.getState().overrides).toEqual({ "task-1": { pinned: true, settledAt: 5 } });
  });

  test("a late answer to an older toggle never overrides the newer one", async () => {
    const { api, answer } = deferredApi();
    const store = createChatPinsStore(api);
    const star = store.getState().togglePinned("task-1", true);
    const unstar = store.getState().togglePinned("task-1", false);
    answer(1).resolve({ pinned: false });
    await unstar;
    answer(0).resolve({ pinned: true });
    await star;
    expect(store.getState().overrides["task-1"]?.pinned).toBe(false);
  });

  test("a failed older toggle does not undo a newer one", async () => {
    const { api, answer } = deferredApi();
    const store = createChatPinsStore(api);
    const star = store.getState().togglePinned("task-1", true);
    const unstar = store.getState().togglePinned("task-1", false);
    answer(0).reject(new Error("offline"));
    await expect(star).rejects.toThrow("offline");
    expect(store.getState().overrides["task-1"]?.pinned).toBe(false);
    answer(1).resolve({ pinned: false });
    await unstar;
    expect(store.getState().overrides["task-1"]).toEqual({ pinned: false, settledAt: 1_000 });
  });

  test("when every toggle fails, the chat goes back to what the server last confirmed", async () => {
    const { api, answer } = deferredApi();
    const store = createChatPinsStore(api);
    const star = store.getState().togglePinned("task-1", true);
    const unstar = store.getState().togglePinned("task-1", false);
    answer(0).reject(new Error("offline"));
    await expect(star).rejects.toThrow("offline");
    answer(1).reject(new Error("offline"));
    await expect(unstar).rejects.toThrow("offline");
    // Nothing was ever confirmed, so the server list decides again.
    expect(store.getState().overrides).toEqual({});
  });

  test("an older toggle the server accepted is what a refused newer one falls back to", async () => {
    const { api, answer } = deferredApi();
    const store = createChatPinsStore(api);
    const star = store.getState().togglePinned("task-1", true);
    const unstar = store.getState().togglePinned("task-1", false);
    answer(0).resolve({ pinned: true });
    await star;
    // The newer toggle still owns the row while it is in flight.
    expect(store.getState().overrides["task-1"]?.pinned).toBe(false);
    answer(1).reject(new Error("offline"));
    await expect(unstar).rejects.toThrow("offline");
    expect(store.getState().overrides["task-1"]).toEqual({ pinned: true, settledAt: 1_000 });
  });

  test("a sign-out reset drops stars and ignores answers from before it", async () => {
    const { api, answer } = deferredApi();
    const store = createChatPinsStore(api);
    const pending = store.getState().togglePinned("task-1", true);
    store.getState().reset();
    answer(0).resolve({ pinned: true });
    await pending;
    expect(store.getState().overrides).toEqual({});
  });
});
