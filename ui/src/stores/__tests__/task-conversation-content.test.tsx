import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { TaskConversationItem } from "../../api/task-conversation";
import {
  createTaskConversationStore,
  differsOnlyInScrollPosition,
  type TaskConversationAccess,
  type TaskConversationTaskState,
  useTaskConversationContent,
  useTaskConversationStore,
} from "../task-conversation-store";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACCESS: TaskConversationAccess = { principalKey: "user-a:team-a", generation: 1 };

function message(id: string, seq: number): TaskConversationItem {
  return {
    id,
    epochIndex: 1,
    seq,
    createdAt: `2026-07-27T00:00:${String(seq).padStart(2, "0")}.000Z`,
    type: "message",
    sourceSessionId: "session-1",
    role: "user",
    text: id,
    model: null,
  } as TaskConversationItem;
}

/** A loaded task, then the same task after the reader scrolled it. */
async function loadedThenScrolled(): Promise<[TaskConversationTaskState, TaskConversationTaskState]> {
  const store = createTaskConversationStore({
    fetchPage: async () => ({ items: [message("first", 1), message("second", 2)], nextCursor: null, hasMore: false }),
  });
  await store.getState().loadLatest("task-a", ACCESS);
  const loaded = store.getState().tasks["task-a"];
  store.getState().setScrollState("task-a", ACCESS, { scrollTop: 480, followsTail: false });
  const scrolled = store.getState().tasks["task-a"];
  if (!loaded || !scrolled) throw new Error("task not loaded");
  return [loaded, scrolled];
}

let root: Root | null = null;
const DOM_GLOBALS = ["window", "document"] as const;
const savedGlobals = new Map(DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));

function mountRoot(): Root {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document });
  return createRoot(window.document.getElementById("root") as unknown as HTMLElement);
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  // Bun runs every test file in one process: put back what the mount replaced.
  for (const key of DOM_GLOBALS) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  useTaskConversationStore.getState().resetAll();
});

describe("task conversation content", () => {
  it("tells a scroll-only change apart from a change to what the chat shows", async () => {
    const [loaded, scrolled] = await loadedThenScrolled();
    expect(scrolled).not.toBe(loaded);
    expect(differsOnlyInScrollPosition(loaded, scrolled)).toBe(true);
    expect(differsOnlyInScrollPosition(loaded, { ...scrolled, hasMore: true })).toBe(false);
    expect(differsOnlyInScrollPosition(loaded, { ...loaded, items: [...loaded.items] })).toBe(false);
  });

  it("counts a field the next snapshot dropped as a change", async () => {
    const [loaded] = await loadedThenScrolled();
    const withError = { ...loaded, pageError: "network interrupted" };
    const { pageError: _dropped, ...withoutError } = withError;
    expect(differsOnlyInScrollPosition(withError, withoutError as TaskConversationTaskState)).toBe(false);
  });

  it("does not re-render its reader when the chat only scrolls", async () => {
    const [loaded, scrolled] = await loadedThenScrolled();
    const seen: Array<TaskConversationTaskState | null> = [];
    function Reader() {
      seen.push(useTaskConversationContent("task-a"));
      return null;
    }
    useTaskConversationStore.setState({ tasks: { "task-a": loaded } });
    root = mountRoot();
    act(() => root?.render(<Reader />));
    expect(seen).toEqual([loaded]);

    act(() => useTaskConversationStore.setState({ tasks: { "task-a": scrolled } }));
    expect(seen).toHaveLength(1);

    const grown = { ...scrolled, items: [...scrolled.items, message("third", 3)] };
    act(() => useTaskConversationStore.setState({ tasks: { "task-a": grown } }));
    expect(seen).toHaveLength(2);
    expect(seen[1]).toBe(grown);
  });
});
