import { afterEach, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useChatTailFollow } from "../use-chat-tail-follow";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
});

/** A page whose chat column is not mounted while a full-view panel covers it, as AgentV2Page does. */
function Page({ chatMounted }: { chatMounted: boolean }): ReactElement {
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  useChatTailFollow({ scrollerRef, contentRef, sessionKey: "task-1", semanticRevision: null, disabled: !chatMounted });
  return chatMounted ? (
    <div ref={scrollerRef} id="scroller">
      <div ref={contentRef} id="content" />
    </div>
  ) : (
    <div />
  );
}

test("a chat that mounts after the page opened in a full view gets its scroll listeners and resize observer", () => {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const observed: string[] = [];
  const listened: string[] = [];
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    ResizeObserver: class {
      observe(target: Element) {
        observed.push(target.id);
      }
      disconnect() {}
    },
  });
  Object.assign(window, {
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => undefined,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  const realAdd = window.HTMLElement.prototype.addEventListener;
  window.HTMLElement.prototype.addEventListener = function (this: HTMLElement, type: string, ...rest: unknown[]) {
    if (this.id === "scroller") listened.push(type);
    return (realAdd as (...args: unknown[]) => void).call(this, type, ...rest);
  } as typeof realAdd;

  try {
    root = createRoot(window.document.getElementById("root") as unknown as HTMLElement);
    act(() => root?.render(<Page chatMounted={false} />));
    expect(observed).toEqual([]);

    act(() => root?.render(<Page chatMounted />));
    expect(observed).toEqual(["content", "scroller"]);
    // The reader's own wheel and touch still take the chat off the latest message.
    expect(listened).toContain("wheel");
    expect(listened).toContain("touchstart");
  } finally {
    window.HTMLElement.prototype.addEventListener = realAdd;
  }
});
