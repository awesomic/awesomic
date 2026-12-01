import { describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot } from "react-dom/client";

// Runs in its own process in the per-file UI sweep: it installs a DOM on globalThis before
// importing the drawer, because Radix picks its layout-effect hook at module load and renders
// nothing when no document exists yet.
async function dragHandleDown(swipeToClose: boolean): Promise<string> {
  const { Drawer, DrawerContent } = await import("../drawer");
  const root = createRoot(document.getElementById("root") as HTMLElement);
  await act(async () => {
    root.render(
      <Drawer open onOpenChange={() => undefined}>
        <DrawerContent swipeToClose={swipeToClose}>
          <div>content</div>
        </DrawerContent>
      </Drawer>,
    );
  });
  const handle = document.querySelector<HTMLElement>('[data-slot="drawer-handle"]');
  const panel = document.querySelector<HTMLElement>('[data-slot="drawer-content"]');
  expect(handle).not.toBeNull();
  const pointer = (type: string, y: number, timeStamp: number) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      clientX: { value: 100 },
      clientY: { value: y },
      pointerType: { value: "mouse" },
      button: { value: 0 },
      timeStamp: { value: timeStamp },
    });
    handle?.dispatchEvent(event);
  };
  await act(async () => {
    pointer("pointerdown", 100, 0);
    pointer("pointermove", 300, 60);
  });
  const transform = panel?.style.transform ?? "";
  await act(async () => root.unmount());
  return transform;
}

describe("DrawerContent swipeToClose", () => {
  const { window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const getComputedStyle = () =>
    ({
      marginLeft: "0",
      marginRight: "0",
      marginTop: "0",
      paddingLeft: "0",
      paddingRight: "0",
      paddingTop: "0",
    }) as CSSStyleDeclaration;
  const matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} });
  Object.assign(window, { getComputedStyle, matchMedia });
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    SVGElement: window.SVGElement,
    HTMLInputElement: window.HTMLInputElement,
    HTMLButtonElement: window.HTMLButtonElement,
    MouseEvent: window.MouseEvent,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    KeyboardEvent: window.KeyboardEvent ?? window.Event,
    MutationObserver: window.MutationObserver,
    NodeFilter: { SHOW_ELEMENT: 1 },
    getComputedStyle,
    navigator: window.navigator,
    requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(() => callback(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });

  test("a drag on the handle moves the panel when swipe-to-close is on", async () => {
    expect(await dragHandleDown(true)).toContain("translate3d");
  });

  test("the same drag leaves the panel in place when swipe-to-close is off", async () => {
    expect(await dragHandleDown(false)).toBe("");
  });
});
