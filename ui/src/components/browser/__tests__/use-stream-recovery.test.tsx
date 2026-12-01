import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act } from "react";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { useBrowserStore } from "../browser-store";
import { RECONNECT_BACKOFF_MS } from "../browser-view-state";
import type { BrowserStreamStatus } from "../use-browser-stream";
import { useStreamRecovery } from "../use-stream-recovery";
import { type FetchStub, type MountedDom, mountDom, settle, stubFetch } from "./browser-test-kit";

installStoragePolyfills();

const P = "11111111-1111-4111-8111-111111111111";
const T = "22222222-2222-4222-8222-222222222222";

let recovery: ReturnType<typeof useStreamRecovery> | null = null;
const events: string[] = [];
let finishStart: () => void = () => undefined;

const start = () => {
  events.push("start");
  return new Promise<void>((resolve) => {
    finishStart = resolve;
  });
};
const reconnect = () => events.push("reconnect");

/** Puts the page on or off screen, as a browser tab switch does. */
function setVisibility(document: Document, state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  const { Event } = document.defaultView as unknown as { Event: typeof globalThis.Event };
  document.dispatchEvent(new Event("visibilitychange"));
}

function Harness({ status }: { status: BrowserStreamStatus }) {
  recovery = useStreamRecovery({ projectId: P, tabId: T, status, start, reconnect });
  return null;
}

describe("recovering the stream", () => {
  let dom: MountedDom;
  let api: FetchStub;

  beforeEach(() => {
    events.length = 0;
    useBrowserStore.setState({ sessions: { [P]: { status: "ready" } }, tabs: {}, projectTabs: {}, gone: {} });
    api = stubFetch(() => ({ state: "ready", tabs: [] }));
    dom = mountDom();
    setVisibility(dom.document, "visible");
  });

  afterEach(async () => {
    jest.useRealTimers();
    await dom.unmount();
    api.restore();
  });

  test("a lost browser host is started again, then the stream reconnects — even when the session was ready all along", async () => {
    await dom.render(<Harness status={{ kind: "open" }} />);
    await dom.render(<Harness status={{ kind: "host_gone" }} />);
    expect(events).toEqual(["start"]);
    await act(async () => finishStart());
    await settle();
    expect(events).toEqual(["start", "reconnect"]);
  });

  test("a stream that came back on its own while the start ran is not reconnected again", async () => {
    await dom.render(<Harness status={{ kind: "host_gone" }} />);
    await dom.render(<Harness status={{ kind: "connecting" }} />);
    await act(async () => finishStart());
    await settle();
    expect(events).toEqual(["start"]);
  });

  test("lost hosts in a row back off, then wait for the person's Reconnect", async () => {
    jest.useFakeTimers();
    const reconnects = () => events.filter((event) => event === "reconnect").length;
    // Every reconnect lands on a lost host again: a crash loop. The first try is at once, then 0.5 s, 1 s, …
    const delays = [0, ...RECONNECT_BACKOFF_MS];
    for (const [round, delay] of delays.entries()) {
      await dom.render(<Harness status={{ kind: "host_gone" }} />);
      expect(events.filter((event) => event === "start")).toHaveLength(round + 1);
      await act(async () => {
        finishStart();
        await Promise.resolve();
      });
      if (delay > 0) {
        act(() => jest.advanceTimersByTime(delay - 1));
        expect(reconnects()).toBe(round);
      }
      act(() => jest.advanceTimersByTime(delay === 0 ? 0 : 1));
      expect(reconnects()).toBe(round + 1);
      await dom.render(<Harness status={{ kind: "connecting" }} />);
    }

    // The automatic tries are spent: nothing starts until the person asks.
    await dom.render(<Harness status={{ kind: "host_gone" }} />);
    expect(events.filter((event) => event === "start")).toHaveLength(delays.length);
    expect(recovery?.hostGoneSpent).toBe(true);
    act(() => jest.advanceTimersByTime(60_000));
    expect(events.filter((event) => event === "start")).toHaveLength(delays.length);

    events.length = 0;
    await act(async () => recovery?.reconnectByHand());
    expect(recovery?.hostGoneSpent).toBe(false);
    await act(async () => {
      finishStart();
      await Promise.resolve();
    });
    expect(events).toEqual(["start", "reconnect"]);
  });

  test("a lost host on a hidden page waits for the person to come back before starting the browser", async () => {
    setVisibility(dom.document, "hidden");
    await dom.render(<Harness status={{ kind: "open" }} />);
    await dom.render(<Harness status={{ kind: "host_gone" }} />);
    await settle();
    expect(events).toEqual([]);
    await act(async () => setVisibility(dom.document, "visible"));
    expect(events).toEqual(["start"]);
    await act(async () => finishStart());
    await settle();
    expect(events).toEqual(["start", "reconnect"]);
  });

  test("a closed tab is marked gone, and a full computer says so", async () => {
    await dom.render(<Harness status={{ kind: "closed" }} />);
    expect(useBrowserStore.getState().gone[T]).toBe(true);
    await dom.render(<Harness status={{ kind: "capacity" }} />);
    expect(useBrowserStore.getState().sessions[P]).toEqual({ status: "unavailable", reason: "capacity" });
    expect(recovery?.hostGoneSpent).toBe(false);
  });
});
