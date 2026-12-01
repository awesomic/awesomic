import { describe, expect, test } from "bun:test";
import {
  TaskNotificationFollowMutationCoordinator,
  type TaskNotificationFollowSave,
} from "../use-task-notification-following";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flushQueueStart(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function fixture(following: boolean, save: TaskNotificationFollowSave) {
  const mirrors: boolean[] = [];
  const busy: boolean[] = [];
  const coordinator = new TaskNotificationFollowMutationCoordinator({
    taskId: "task-a",
    following,
    save,
    view: {
      mirror: (next) => mirrors.push(next),
      setBusy: (next) => busy.push(next),
    },
  });
  return { coordinator, mirrors, busy };
}

describe("TaskNotificationFollowMutationCoordinator", () => {
  test("serializes cross-writer saves and prevents an older response from replacing newer intent", async () => {
    const first = deferred<{ following: boolean }>();
    const calls: boolean[] = [];
    const f = fixture(false, async (_taskId, following) => {
      calls.push(following);
      return following ? first.promise : { following: false };
    });

    const older = f.coordinator.mutate(true);
    await flushQueueStart();
    const newer = f.coordinator.mutate(false);
    first.resolve({ following: true });

    expect(await older).toEqual({ applied: false, following: true });
    expect(await newer).toEqual({ applied: true, following: false });
    expect(calls).toEqual([true, false]);
    expect(f.mirrors).toEqual([true, false, false]);
  });

  test("rolls the latest failure back to confirmed server state", async () => {
    const f = fixture(false, async () => {
      throw new Error("save rejected");
    });

    await expect(f.coordinator.mutate(true)).rejects.toThrow("save rejected");
    expect(f.mirrors).toEqual([true, false]);
    expect(f.busy).toEqual([true, false]);
  });

  test("reconciles an authoritative false response after an optimistic follow", async () => {
    const f = fixture(false, async () => ({ following: false }));

    expect(await f.coordinator.mutate(true)).toEqual({ applied: true, following: false });
    expect(f.mirrors).toEqual([true, false]);
  });

  test("rolls a newer failure back to an older serialized server success", async () => {
    const first = deferred<{ following: boolean }>();
    const calls: boolean[] = [];
    const f = fixture(false, async (_taskId, following) => {
      calls.push(following);
      if (following) return first.promise;
      throw new Error("newer rejected");
    });

    const older = f.coordinator.mutate(true);
    await flushQueueStart();
    const newer = f.coordinator.mutate(false);
    first.resolve({ following: true });

    expect(await older).toEqual({ applied: false, following: true });
    await expect(newer).rejects.toThrow("newer rejected");
    expect(calls).toEqual([true, false]);
    expect(f.mirrors).toEqual([true, false, true]);
  });

  test("does not poison the task queue after a rejected save", async () => {
    let attempt = 0;
    const f = fixture(false, async (_taskId, following) => {
      attempt += 1;
      if (attempt === 1) throw new Error("first rejected");
      return { following };
    });

    await expect(f.coordinator.mutate(true)).rejects.toThrow("first rejected");
    expect(await f.coordinator.mutate(false)).toEqual({ applied: true, following: false });
    expect(attempt).toBe(2);
  });

  test("aborts preparation when another writer supersedes the revision", async () => {
    const prepared = deferred<void>();
    let firstSignal: AbortSignal | null = null;
    const f = fixture(false, async (_taskId, following) => ({ following }));
    const older = f.coordinator.mutate(true, {
      prepare: async (signal) => {
        firstSignal = signal;
        await prepared.promise;
      },
    });
    await flushQueueStart();

    const newer = f.coordinator.mutate(false);
    expect(firstSignal?.aborted).toBe(true);
    prepared.resolve();
    expect(await older).toEqual({ applied: false, following: false });
    expect(await newer).toEqual({ applied: true, following: false });
  });

  test("does not let a never-resolving preparation block a newer writer", async () => {
    const started = deferred<void>();
    let firstSignal: AbortSignal | null = null;
    const calls: boolean[] = [];
    const f = fixture(false, async (_taskId, following) => {
      calls.push(following);
      return { following };
    });
    const older = f.coordinator.mutate(true, {
      prepare: async (signal) => {
        firstSignal = signal;
        started.resolve();
        await new Promise<void>(() => {});
      },
    });
    await started.promise;

    const newer = f.coordinator.mutate(false);
    expect(firstSignal?.aborted).toBe(true);
    expect(await older).toEqual({ applied: false, following: false });
    expect(await newer).toEqual({ applied: true, following: false });
    expect(calls).toEqual([false]);
  });

  test("finishes and rolls back when the current-owner predicate turns false", async () => {
    const prepared = deferred<void>();
    let current = true;
    const f = fixture(false, async (_taskId, following) => ({ following }));
    const mutation = f.coordinator.mutate(true, {
      isCurrent: () => current,
      prepare: async () => prepared.promise,
    });
    await Promise.resolve();
    current = false;
    prepared.resolve();

    expect(await mutation).toEqual({ applied: false, following: false });
    expect(f.mirrors).toEqual([true, false]);
    expect(f.busy).toEqual([true, false]);
  });

  test("treats the optimistic prop echo as owned but external state as superseding", async () => {
    const save = deferred<{ following: boolean }>();
    const f = fixture(false, async () => save.promise);
    const mutation = f.coordinator.mutate(true);
    await flushQueueStart();
    f.coordinator.syncExternal(true);
    f.coordinator.syncExternal(false);
    save.resolve({ following: true });

    expect(await mutation).toEqual({ applied: false, following: true });
    expect(f.mirrors).toEqual([true, false]);
  });

  test("rejects task or identity results after disposal", async () => {
    const saved = deferred<{ following: boolean }>();
    const f = fixture(false, async () => saved.promise);
    const mutation = f.coordinator.mutate(true);
    await flushQueueStart();

    f.coordinator.dispose();
    saved.resolve({ following: true });

    expect(await mutation).toEqual({ applied: false, following: true });
    expect(f.mirrors).toEqual([true]);
    expect(f.busy).toEqual([true, false]);
  });
});
