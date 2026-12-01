import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, createRef } from "react";
import type { BrowserViewerMessage } from "../../../lib/browser-contract";
import { BrowserKeyRow } from "../BrowserPhoneControls";
import { BrowserViewport, type BrowserViewportHandle } from "../BrowserViewport";
import { type MountedDom, mountDom } from "./browser-test-kit";

class NoopObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

describe("the page viewport and the phone key row", () => {
  let dom: MountedDom;
  const savedResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    dom = mountDom();
    globalThis.ResizeObserver = NoopObserver as unknown as typeof ResizeObserver;
  });

  afterEach(async () => {
    await dom.unmount();
    globalThis.ResizeObserver = savedResizeObserver;
  });

  test("Done puts the row away and sends nothing to the page", async () => {
    const sent: BrowserViewerMessage[] = [];
    let done = 0;
    await dom.render(
      <BrowserKeyRow
        send={(message) => sent.push(message)}
        sticky={{ shift: false, ctrl: false }}
        onStickyChange={() => undefined}
        onKey={() => undefined}
        onDone={() => {
          done += 1;
        }}
      />,
    );
    const button = [...dom.document.querySelectorAll("button")].find((element) => element.textContent === "Done");
    await act(async () => (button as HTMLElement | undefined)?.click());
    expect(done).toBe(1);
    expect(sent).toEqual([]);
  });

  test("the page losing the keyboard reports it, so the row and keyboard button swap back", async () => {
    let closed = 0;
    const handle = createRef<BrowserViewportHandle>();
    await dom.render(
      <BrowserViewport
        canvasRef={createRef<HTMLCanvasElement>()}
        send={() => undefined}
        connected={false}
        dimmed={false}
        phone
        sticky={{ shift: false, ctrl: false }}
        onStickyUsed={() => undefined}
        onUserInput={() => undefined}
        onKeyboardClose={() => {
          closed += 1;
        }}
        handleRef={handle}
      />,
    );
    const field = dom.document.querySelector("textarea");
    if (!field) throw new Error("no hidden text field");
    await act(async () => {
      field.dispatchEvent(new (globalThis.window as unknown as typeof globalThis).Event("focusout", { bubbles: true }));
    });
    expect(closed).toBe(1);
    // Done's blur reaches that same hidden field, so the phone's keyboard really goes down.
    let blurred = 0;
    field.blur = () => {
      blurred += 1;
    };
    handle.current?.blur();
    expect(blurred).toBe(1);
  });

  test("the page tells assistive tech that keys go to it, and how to leave", async () => {
    await dom.render(
      <BrowserViewport
        canvasRef={createRef<HTMLCanvasElement>()}
        send={() => undefined}
        connected={false}
        dimmed={false}
        phone={false}
        sticky={{ shift: false, ctrl: false }}
        onStickyUsed={() => undefined}
        onUserInput={() => undefined}
        onKeyboardClose={() => undefined}
        handleRef={createRef<BrowserViewportHandle>()}
      />,
    );
    for (const selector of ["[data-browser-viewport]", "textarea"]) {
      const element = dom.document.querySelector(selector);
      expect(element?.getAttribute("aria-keyshortcuts")).toBe("Meta+L Control+L");
      const hint = dom.document.getElementById(element?.getAttribute("aria-describedby") ?? "");
      expect(hint?.textContent).toBe("Keys go to the page. Press ⌘L (Ctrl+L) to leave.");
    }
  });
});
