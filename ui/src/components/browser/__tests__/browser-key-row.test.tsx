import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act, useRef } from "react";
import { type MountedDom, mountDom } from "./browser-test-kit";

// The phone keyboard's state, as `useMobileKeyboardTransform` reports it; each render reads it.
let keyboardOpen = false;
const realKeyboard = await import("../../../hooks/use-mobile-keyboard");
mock.module(import.meta.resolve("../../../hooks/use-mobile-keyboard"), () => ({
  ...realKeyboard,
  useMobileKeyboardTransform: () => keyboardOpen,
}));
const { BrowserKeyboardButton, BrowserKeyRow, usePhoneKeyRow } = (await import(
  "../BrowserPhoneControls.tsx?key-row"
)) as typeof import("../BrowserPhoneControls");

const sticky = { shift: false, ctrl: false };
const viewportCalls: string[] = [];
let row: ReturnType<typeof usePhoneKeyRow> | null = null;

/** The tab page's phone wiring, cut down: the keyboard button or the key row, never both. */
function PhoneKeys({ onDone }: { onDone?: () => void }) {
  const viewportRef = useRef({ focus: () => viewportCalls.push("focus"), blur: () => viewportCalls.push("blur") });
  row = usePhoneKeyRow(viewportRef);
  return row.shown ? (
    <BrowserKeyRow
      send={() => undefined}
      sticky={sticky}
      onStickyChange={() => undefined}
      onKey={() => undefined}
      onDone={() => {
        onDone?.();
        row?.done();
      }}
    />
  ) : (
    <BrowserKeyboardButton onClick={() => row?.show()} />
  );
}

function find(document: Document, name: string): HTMLElement | null {
  return ([...document.querySelectorAll("button")].find(
    (element) => element.textContent === name || element.getAttribute("aria-label") === name,
  ) ?? null) as HTMLElement | null;
}

describe("the phone key row", () => {
  let dom: MountedDom;

  beforeEach(() => {
    dom = mountDom();
    keyboardOpen = false;
    viewportCalls.length = 0;
    row = null;
  });

  afterEach(async () => {
    await dom.unmount();
  });

  test("the phone's keyboard going down calls Done once", async () => {
    let done = 0;
    const render = () =>
      dom.render(
        <BrowserKeyRow
          send={() => undefined}
          sticky={sticky}
          onStickyChange={() => undefined}
          onKey={() => undefined}
          onDone={() => {
            done += 1;
          }}
        />,
      );
    await render();
    keyboardOpen = true;
    await render();
    expect(done).toBe(0);
    keyboardOpen = false;
    await render();
    await render();
    expect(done).toBe(1);
  });

  test("the keyboard button shows the row; Done, a blur, or the keyboard closing hide it and bring the button back", async () => {
    await dom.render(<PhoneKeys />);
    const typeOnPage = () => act(async () => find(dom.document, "Type on the page")?.click());

    await typeOnPage();
    expect(find(dom.document, "Done")).not.toBeNull();
    expect(find(dom.document, "Type on the page")).toBeNull();
    expect(viewportCalls).toEqual(["focus"]);

    await act(async () => find(dom.document, "Done")?.click());
    expect(find(dom.document, "Done")).toBeNull();
    expect(find(dom.document, "Type on the page")).not.toBeNull();
    expect(viewportCalls).toEqual(["focus", "blur"]);

    // The page's hidden field lost focus (the viewport reports `onKeyboardClose`).
    await typeOnPage();
    await act(async () => row?.keyboardClosed());
    expect(find(dom.document, "Done")).toBeNull();
    expect(find(dom.document, "Type on the page")).not.toBeNull();

    // The phone's own keyboard went up, then down without a blur.
    await typeOnPage();
    keyboardOpen = true;
    await dom.render(<PhoneKeys />);
    keyboardOpen = false;
    await dom.render(<PhoneKeys />);
    expect(find(dom.document, "Done")).toBeNull();
    expect(find(dom.document, "Type on the page")).not.toBeNull();
  });

  test("the keys have names people know", async () => {
    await dom.render(
      <BrowserKeyRow
        send={() => undefined}
        sticky={sticky}
        onStickyChange={() => undefined}
        onKey={() => undefined}
        onDone={() => undefined}
      />,
    );
    const labels = [...dom.document.querySelectorAll("[role=toolbar] button")].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(labels).toEqual(["Shift", "Ctrl", "Escape", "Tab", "Delete", "Enter", "Left arrow", "Right arrow", null]);
  });
});
