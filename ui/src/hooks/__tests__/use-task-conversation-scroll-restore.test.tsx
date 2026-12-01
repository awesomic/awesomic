import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const { useTaskConversationScrollRestore } = await import("../use-task-conversation");
const { useTaskConversationStore } = await import("../../stores/task-conversation-store");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ACCESS = { principalKey: "user-a:team-a", generation: 1 };
const SCOPE_A = "task-a:user-a:team-a:1";

interface ProbeProps {
  taskId: string;
  scopeKey: string | null;
}

let root: Root | null = null;
const scrollTo = mock((_options: ScrollToOptions) => {});
const scroller = { offsetParent: {}, scrollHeight: 4_000, scrollTop: 0, scrollTo };
const pauseFollowing = mock(() => {});
const refs = {
  scrollerRef: { current: scroller as unknown as HTMLDivElement },
  followChatTailRef: { current: true },
  autoScrolledTaskRef: { current: null as string | null },
};

function Probe({ taskId, scopeKey }: ProbeProps) {
  useTaskConversationScrollRestore({ taskId, scopeKey, ready: true, hidden: false, pauseFollowing, ...refs });
  return null;
}

async function render(props: ProbeProps): Promise<void> {
  await act(async () => {
    root?.render(<Probe {...props} />);
  });
}

function rememberScroll(taskId: string, scroll: { scrollTop: number; followsTail: boolean }): void {
  useTaskConversationStore.getState().activateTask(taskId, ACCESS);
  useTaskConversationStore.getState().setScrollState(taskId, ACCESS, scroll);
}

beforeEach(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container);
  useTaskConversationStore.getState().resetAll();
  scrollTo.mockClear();
  pauseFollowing.mockClear();
  refs.followChatTailRef.current = true;
  refs.autoScrolledTaskRef.current = null;
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
});

describe("useTaskConversationScrollRestore", () => {
  test("after a restore, a new store generation and new rows do not move a reader who scrolled up", async () => {
    rememberScroll("task-a", { scrollTop: 1_200, followsTail: false });
    await render({ taskId: "task-a", scopeKey: SCOPE_A });
    expect(scrollTo.mock.calls).toEqual([[{ top: 1_200, behavior: "auto" }]]);
    expect(pauseFollowing).toHaveBeenCalledTimes(1);

    // History rows swapped for live rows, a page loaded, the reader moved on.
    await act(async () => {
      useTaskConversationStore.setState((state) => {
        const task = state.tasks["task-a"];
        if (!task) throw new Error("missing task");
        return {
          tasks: {
            ...state.tasks,
            "task-a": { ...task, stateGeneration: task.stateGeneration + 7, scrollTop: 300, loadState: "ready" },
          },
        };
      });
    });
    await render({ taskId: "task-a", scopeKey: SCOPE_A });

    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  test("navigating back to the chat restores its remembered position once", async () => {
    rememberScroll("task-a", { scrollTop: 900, followsTail: false });
    rememberScroll("task-b", { scrollTop: 0, followsTail: true });
    await render({ taskId: "task-a", scopeKey: SCOPE_A });
    // Leaving resets the page's scroll authority, as the page does on a scope change.
    refs.autoScrolledTaskRef.current = null;
    await render({ taskId: "task-b", scopeKey: "task-b:user-a:team-a:1" });
    refs.autoScrolledTaskRef.current = null;
    await render({ taskId: "task-a", scopeKey: SCOPE_A });
    await render({ taskId: "task-a", scopeKey: SCOPE_A });

    expect(scrollTo.mock.calls).toEqual([
      [{ top: 900, behavior: "auto" }],
      [{ top: 4_000, behavior: "auto" }],
      [{ top: 900, behavior: "auto" }],
    ]);
  });

  test("first open of a chat that follows the tail lands at the bottom once", async () => {
    useTaskConversationStore.getState().activateTask("task-a", ACCESS);
    await render({ taskId: "task-a", scopeKey: SCOPE_A });
    scroller.scrollHeight = 9_000;
    await render({ taskId: "task-a", scopeKey: SCOPE_A });

    expect(scrollTo.mock.calls).toEqual([[{ top: 4_000, behavior: "auto" }]]);
    expect(refs.followChatTailRef.current).toBe(true);
    expect(pauseFollowing).not.toHaveBeenCalled();
    scroller.scrollHeight = 4_000;
  });
});
