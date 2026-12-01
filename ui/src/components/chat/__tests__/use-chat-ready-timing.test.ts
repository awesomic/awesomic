import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TaskConversationTaskState } from "../../../stores/task-conversation-store";

const recorded: Array<{ op: string; startMs: number; attributes: Record<string, unknown> }> = [];
let navigationStartMs: number | null = null;
mock.module("../../../lib/sentry", () => ({
  lastNavigationStartMs: () => navigationStartMs,
  recordClientSpan: (op: string, startMs: number, _endMs: number, attributes: Record<string, unknown>) =>
    recorded.push({ op, startMs, attributes }),
}));

const { chatReadyStart, messageCountBucket, useChatReadyTiming } = await import("../use-chat-ready-timing");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("messageCountBucket", () => {
  test("groups loaded rows into coarse size buckets", () => {
    expect(messageCountBucket(0)).toBe("0");
    expect(messageCountBucket(1)).toBe("1-49");
    expect(messageCountBucket(49)).toBe("1-49");
    expect(messageCountBucket(50)).toBe("50-199");
    expect(messageCountBucket(199)).toBe("50-199");
    expect(messageCountBucket(200)).toBe("200-999");
    expect(messageCountBucket(999)).toBe("200-999");
    expect(messageCountBucket(1000)).toBe("1000+");
    expect(messageCountBucket(13_000)).toBe("1000+");
  });
});

describe("chatReadyStart", () => {
  test("counts from the navigation that brought the chat", () => {
    expect(chatReadyStart(0, 900)).toEqual({ startMs: 0, startedAt: "navigation" });
    expect(chatReadyStart(4_000, 4_350)).toEqual({ startMs: 4_000, startedAt: "navigation" });
  });

  test("counts from the first render when no navigation is in flight", () => {
    expect(chatReadyStart(null, 4_350)).toEqual({ startMs: 4_350, startedAt: "render" });
    expect(chatReadyStart(5_000, 4_350)).toEqual({ startMs: 4_350, startedAt: "render" });
  });
});

describe("useChatReadyTiming", () => {
  let root: Root | null = null;
  let visibility: "visible" | "hidden" = "visible";
  let shown = true;
  const scroller = { current: { getClientRects: () => (shown ? [{}] : []) } } as unknown as RefObject<HTMLElement>;
  // Frames run only when a test paints one: a timer-driven frame raced the paint wait on a loaded runner.
  const frames = new Map<number, FrameRequestCallback>();
  let lastFrameId = 0;
  const GLOBAL_KEYS = ["window", "document", "requestAnimationFrame", "cancelAnimationFrame"] as const;
  const globals = globalThis as unknown as Record<string, unknown>;
  let previousGlobals: Record<string, unknown> = {};

  function chat(loadState: TaskConversationTaskState["loadState"], rows = 3): TaskConversationTaskState {
    return { loadState, items: Array.from({ length: rows }) } as unknown as TaskConversationTaskState;
  }

  function Probe(props: { taskId: string; state: TaskConversationTaskState; running: boolean }) {
    useChatReadyTiming(props.taskId, props.state, props.running, scroller);
    return null;
  }

  function render(taskId: string, state: TaskConversationTaskState, running = false) {
    act(() => root?.render(createElement(Probe, { taskId, state, running })));
  }

  /** Paints one frame: runs every queued frame callback, then the task after that frame. */
  async function paint() {
    await act(async () => {
      const due = [...frames.values()];
      frames.clear();
      for (const callback of due) callback(performance.now());
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  function setVisibility(next: "visible" | "hidden") {
    visibility = next;
    document.dispatchEvent(new (window as unknown as { Event: typeof Event }).Event("visibilitychange"));
  }

  beforeEach(() => {
    const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    Object.defineProperty(window.document, "visibilityState", { configurable: true, get: () => visibility });
    previousGlobals = Object.fromEntries(GLOBAL_KEYS.map((key) => [key, globals[key]]));
    globals.window = window;
    globals.document = window.document;
    frames.clear();
    globals.requestAnimationFrame = (callback: FrameRequestCallback) => {
      lastFrameId += 1;
      frames.set(lastFrameId, callback);
      return lastFrameId;
    };
    globals.cancelAnimationFrame = (id: number) => {
      frames.delete(id);
    };
    recorded.length = 0;
    navigationStartMs = null;
    visibility = "visible";
    shown = true;
    root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    frames.clear();
    for (const [key, value] of Object.entries(previousGlobals)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
  });

  test("records one open once the loaded chat paints, from the navigation start", async () => {
    navigationStartMs = 12;
    render("a", chat("initial_loading", 0));
    await paint();
    expect(recorded).toEqual([]);

    render("a", chat("ready", 60), true);
    await paint();
    render("a", chat("ready", 61), true);
    await paint();

    expect(recorded).toEqual([
      {
        op: "chat.ready",
        startMs: 12,
        attributes: { message_count_bucket: "50-199", turn_running: true, from_cache: false, started_at: "navigation" },
      },
    ]);
  });

  test("a navigation times only the first chat it brought, however long the route took", async () => {
    navigationStartMs = 7;
    render("a", chat("ready"));
    await paint();
    render("b", chat("ready"));
    await paint();
    expect(recorded.map((entry) => [entry.startMs === 7, entry.attributes.started_at])).toEqual([
      [true, "navigation"],
      [false, "render"],
    ]);
  });

  test("a chat already in memory still counts once, as from the cache", async () => {
    render("a", chat("ready"));
    await paint();
    expect(recorded.map((entry) => entry.attributes.from_cache)).toEqual([true]);

    render("b", chat("ready"));
    await paint();
    expect(recorded).toHaveLength(2);
  });

  test("drops an open that went to the background before it painted", async () => {
    render("a", chat("initial_loading", 0));
    setVisibility("hidden");
    render("a", chat("ready"));
    setVisibility("visible");
    await paint();
    expect(recorded).toEqual([]);
  });

  test("drops an open whose frame is held while the tab goes to the background", async () => {
    render("a", chat("ready"));
    setVisibility("hidden");
    setVisibility("visible");
    await paint();
    expect(recorded).toEqual([]);
  });

  test("drops an open whose Studio tab was switched away before the chat was ready", async () => {
    const tab = (mode: "visible" | "hidden", state: TaskConversationTaskState) =>
      act(() =>
        root?.render(createElement(Activity, { mode }, createElement(Probe, { taskId: "a", state, running: false }))),
      );
    tab("visible", chat("initial_loading", 0));
    tab("hidden", chat("initial_loading", 0));
    tab("hidden", chat("ready"));
    tab("visible", chat("ready"));
    await paint();
    expect(recorded).toEqual([]);
  });

  test("drops an open painted behind a preview or comment mode", async () => {
    shown = false;
    render("a", chat("ready"));
    await paint();
    expect(recorded).toEqual([]);
  });
});
