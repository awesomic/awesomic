import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { refreshBrowserSession, startBrowserSession } from "../browser-session";
import { useBrowserStore } from "../browser-store";
import { START_POLL_MS, START_TIMEOUT_MS } from "../browser-view-state";
import { type FetchStub, stubFetch, wireTab } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";

const session = (state: string, extra: Record<string, unknown> = {}) => ({
  state,
  stage: null,
  reason: null,
  tabs: [],
  ...extra,
});

/** Lets the loop's fetch → schema → store chain run between fake-clock steps. */
async function flush(): Promise<void> {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

/** Advances the fake clock one poll at a time until `done` settles (or `maxMs` passes). */
async function runUntil(done: Promise<void>, maxMs: number): Promise<void> {
  let finished = false;
  void done.then(() => {
    finished = true;
  });
  for (let elapsed = 0; elapsed <= maxMs && !finished; elapsed += START_POLL_MS) {
    await flush();
    jest.advanceTimersByTime(START_POLL_MS);
  }
  await flush();
  await done;
}

describe("starting the person's browser", () => {
  let api: FetchStub | null = null;

  beforeEach(() => {
    jest.useFakeTimers();
    useBrowserStore.setState({ tabs: {}, projectTabs: {}, sessions: {}, pending: {}, gone: {} });
  });

  afterEach(() => {
    jest.useRealTimers();
    api?.restore();
    api = null;
  });

  test("asleep (another worker answered) asks to start again; starting is then only read", async () => {
    const answers = [
      session("asleep"),
      session("starting", { stage: "starting_browser" }),
      session("ready", { tabs: [wireTab(T)] }),
    ];
    api = stubFetch(() => answers.shift());
    await runUntil(startBrowserSession(P), 10 * START_POLL_MS);
    expect(api.calls.map((call) => call.method)).toEqual(["POST", "POST", "GET"]);
    expect(useBrowserStore.getState().sessions[P]).toEqual({ status: "ready" });
    expect(useBrowserStore.getState().projectTabs[P]).toEqual([T]);
  });

  test("every tab of the project shares one start", async () => {
    api = stubFetch(() => session("ready"));
    const first = startBrowserSession(P);
    expect(startBrowserSession(P)).toBe(first);
    await runUntil(first, START_POLL_MS);
    expect(api.calls).toHaveLength(1);
  });

  test("a start still going after five minutes gives up as timed out", async () => {
    api = stubFetch(() => session("starting", { stage: "waking_computer" }));
    await runUntil(startBrowserSession(P), START_TIMEOUT_MS + 4 * START_POLL_MS);
    expect(useBrowserStore.getState().sessions[P]).toEqual({ status: "unavailable", reason: "timed_out" });
    const polls = api.calls.length;
    expect(polls).toBeGreaterThan(START_TIMEOUT_MS / START_POLL_MS - 2);
    expect(polls).toBeLessThan(START_TIMEOUT_MS / START_POLL_MS + 3);
  });

  test("a failed start shows start_failed, with Try again", async () => {
    api = stubFetch(() => ({ status: 500, body: { message: "no" } }));
    await runUntil(startBrowserSession(P), START_POLL_MS);
    expect(useBrowserStore.getState().sessions[P]).toEqual({ status: "unavailable", reason: "start_failed" });
  });

  test("an unavailable answer keeps the server's reason", async () => {
    api = stubFetch(() => session("unavailable", { reason: "capacity" }));
    await runUntil(startBrowserSession(P), START_POLL_MS);
    expect(useBrowserStore.getState().sessions[P]).toEqual({ status: "unavailable", reason: "capacity" });
  });

  test("a refresh only reads, and a start in progress keeps its clock", async () => {
    useBrowserStore.setState({ sessions: { [P]: { status: "starting", stage: "waking_computer", startedAt: 42 } } });
    api = stubFetch(() => session("starting", { stage: "restoring" }));
    await refreshBrowserSession(P);
    expect(api.calls.map((call) => call.method)).toEqual(["GET"]);
    expect(useBrowserStore.getState().sessions[P]).toEqual({ status: "starting", stage: "restoring", startedAt: 42 });
  });
});
