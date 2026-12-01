/**
 * The chat's Scheduled list is only as good as its request handling: a slow older answer must not overwrite a
 * newer one, a chat the person has left must not write into the next one, and one failed run list must not
 * blank the rest. These drive the real hook with answers the test releases one by one.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Wire = { id: string; taskId: string | null; status: string };
const schedule = (id: string, taskId: string | null): Wire => ({ id, taskId, status: "active" });
const run = (id: string, scheduledRunId: string, scheduledFor: string) => ({ id, scheduledRunId, scheduledFor });

let listSchedulesImpl: () => Promise<{ schedules: Wire[] }>;
let listExecutionsImpl: (id: string) => Promise<{ executions: ReturnType<typeof run>[] }>;
let listSchedulesCalls = 0;
const pauseCalls: string[] = [];
let pauseImpl: (id: string) => Promise<unknown>;

mock.module("../../api/scheduled-runs", () => ({
  listSchedules: () => {
    listSchedulesCalls++;
    return listSchedulesImpl();
  },
  listExecutions: (id: string) => listExecutionsImpl(id),
  pauseSchedule: (id: string) => {
    pauseCalls.push(id);
    return pauseImpl(id);
  },
  resumeSchedule: async () => ({}),
  runScheduleNow: async () => ({ status: "queued" }),
  deleteSchedule: async () => undefined,
}));

const { useChatSchedules } = await import("../use-chat-schedules");
type Hook = ReturnType<typeof useChatSchedules>;

let root: Root | null = null;
let latest: Hook | null = null;

function Probe({ taskId }: { taskId: string | null }) {
  latest = useChatSchedules(taskId);
  return null;
}
const hook = (): Hook => {
  if (!latest) throw new Error("hook not mounted");
  return latest;
};
const flush = () => act(async () => {});

async function mount(taskId: string | null) {
  root = createRoot(dom.document.getElementById("root") as unknown as HTMLElement);
  await act(async () => root?.render(<Probe taskId={taskId} />));
}
const rerender = (taskId: string | null) => act(async () => root?.render(<Probe taskId={taskId} />));

beforeEach(() => {
  latest = null;
  listSchedulesCalls = 0;
  pauseCalls.length = 0;
  listSchedulesImpl = async () => ({ schedules: [schedule("s1", "task-1")] });
  listExecutionsImpl = async () => ({ executions: [] });
  pauseImpl = async () => ({});
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("useChatSchedules", () => {
  test("keeps only this chat's schedules", async () => {
    listSchedulesImpl = async () => ({
      schedules: [schedule("s1", "task-1"), schedule("s2", "task-2"), schedule("s3", null)],
    });
    await mount("task-1");
    expect(hook().schedules.map((s) => s.id)).toEqual(["s1"]);
  });

  test("the newest panel load wins when an older one answers last", async () => {
    listSchedulesImpl = async () => ({ schedules: [schedule("s1", "task-1")] });
    const answers: ReturnType<typeof deferred<{ executions: ReturnType<typeof run>[] }>>[] = [];
    listExecutionsImpl = () => {
      const next = deferred<{ executions: ReturnType<typeof run>[] }>();
      answers.push(next);
      return next.promise;
    };
    await mount("task-1");
    await act(async () => void hook().loadExecutions());
    await act(async () => void hook().loadExecutions());
    expect(answers).toHaveLength(2);

    await act(async () => answers[1]?.resolve({ executions: [run("new", "s1", "2026-11-02T10:00:00Z")] }));
    await act(async () => answers[0]?.resolve({ executions: [run("old", "s1", "2026-11-01T10:00:00Z")] }));
    expect(hook().executions.map((e) => e.id)).toEqual(["new"]);
    expect(hook().loading).toBe(false);
  });

  test("a schedules answer for a chat the person has left does not write into the next chat", async () => {
    const first = deferred<{ schedules: Wire[] }>();
    let call = 0;
    listSchedulesImpl = () =>
      ++call === 1 ? first.promise : Promise.resolve({ schedules: [schedule("s2", "task-2")] });
    await mount("task-1");
    await rerender("task-2");
    expect(hook().schedules.map((s) => s.id)).toEqual(["s2"]);

    await act(async () => first.resolve({ schedules: [schedule("s1", "task-1")] }));
    expect(hook().schedules.map((s) => s.id)).toEqual(["s2"]);
  });

  test("a failed first schedules request of a chat that was left does not clear the next chat's row", async () => {
    const first = deferred<{ schedules: Wire[] }>();
    let call = 0;
    listSchedulesImpl = () =>
      ++call === 1 ? first.promise : Promise.resolve({ schedules: [schedule("s2", "task-2")] });
    await mount("task-1");
    await rerender("task-2");
    await act(async () => first.reject(new Error("offline")));
    expect(hook().schedules.map((s) => s.id)).toEqual(["s2"]);
  });

  test("a failed first schedules request does not clear schedules a newer panel load already filled", async () => {
    const first = deferred<{ schedules: Wire[] }>();
    let call = 0;
    listSchedulesImpl = () =>
      ++call === 1 ? first.promise : Promise.resolve({ schedules: [schedule("s1", "task-1")] });
    await mount("task-1");
    expect(hook().schedules).toEqual([]);
    await act(async () => hook().loadExecutions());
    expect(hook().schedules.map((s) => s.id)).toEqual(["s1"]);

    await act(async () => first.reject(new Error("offline")));
    expect(hook().schedules.map((s) => s.id)).toEqual(["s1"]);
  });

  test("one failed run list still shows the runs that loaded, with a notice", async () => {
    listSchedulesImpl = async () => ({ schedules: [schedule("s1", "task-1"), schedule("s2", "task-1")] });
    listExecutionsImpl = async (id) => {
      if (id === "s2") throw new Error("boom");
      return { executions: [run("r1", "s1", "2026-11-01T10:00:00Z")] };
    };
    await mount("task-1");
    await act(async () => hook().loadExecutions());
    expect(hook().executions.map((e) => e.id)).toEqual(["r1"]);
    expect(hook().error).toBe("Some recent runs could not be loaded.");
  });

  test("when every run list fails the runs already shown stay", async () => {
    await mount("task-1");
    listExecutionsImpl = async () => ({ executions: [run("r1", "s1", "2026-11-01T10:00:00Z")] });
    await act(async () => hook().loadExecutions());
    expect(hook().executions).toHaveLength(1);

    listExecutionsImpl = async () => {
      throw new Error("offline");
    };
    await act(async () => hook().loadExecutions());
    expect(hook().executions.map((e) => e.id)).toEqual(["r1"]);
    expect(hook().error).toBe("Some recent runs could not be loaded.");
  });

  test("Pause reloads the schedules and runs; a refused Pause rejects and reloads nothing", async () => {
    await mount("task-1");
    await flush();
    const before = listSchedulesCalls;
    await act(async () => hook().pause("s1"));
    expect(pauseCalls).toEqual(["s1"]);
    expect(listSchedulesCalls).toBeGreaterThan(before);

    pauseImpl = async () => {
      throw new Error("forbidden");
    };
    const afterSuccess = listSchedulesCalls;
    let refused: unknown = null;
    await act(async () => {
      await hook()
        .pause("s1")
        .catch((err: unknown) => {
          refused = err;
        });
    });
    expect((refused as Error).message).toBe("forbidden");
    expect(listSchedulesCalls).toBe(afterSuccess);
  });
});
