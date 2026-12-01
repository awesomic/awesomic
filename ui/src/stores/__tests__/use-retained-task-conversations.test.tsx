import { afterEach, describe, expect, it } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useRetainedTaskConversations, useTaskConversationStore } from "../task-conversation-store";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
const DOM_GLOBALS = ["window", "document"] as const;
const savedGlobals = new Map(DOM_GLOBALS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
const realRetainTask = useTaskConversationStore.getState().retainTask;

function mountRoot(): Root {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document: window.document });
  return createRoot(window.document.getElementById("root") as unknown as HTMLElement);
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  for (const key of DOM_GLOBALS) {
    const descriptor = savedGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
  useTaskConversationStore.setState({ retainTask: realRetainTask });
});

function Holder({ taskIds }: { taskIds: readonly string[] }) {
  useRetainedTaskConversations(taskIds);
  return null;
}

describe("useRetainedTaskConversations", () => {
  it("holds each task once, takes new holds before letting old ones go, and lets go on unmount", () => {
    const log: string[] = [];
    useTaskConversationStore.setState({
      retainTask: (taskId) => {
        log.push(`retain ${taskId}`);
        return () => log.push(`release ${taskId}`);
      },
    });
    root = mountRoot();
    act(() => root?.render(<Holder taskIds={["a", "b", "a"]} />));
    expect(log).toEqual(["retain a", "retain b"]);

    log.length = 0;
    act(() => root?.render(<Holder taskIds={["b", "c"]} />));
    expect(log).toEqual(["retain c", "release a"]);

    log.length = 0;
    act(() => root?.render(<Holder taskIds={["c", "b"]} />));
    expect(log).toEqual([]);

    act(() => root?.unmount());
    root = null;
    expect(log.sort()).toEqual(["release b", "release c"]);
  });
});
