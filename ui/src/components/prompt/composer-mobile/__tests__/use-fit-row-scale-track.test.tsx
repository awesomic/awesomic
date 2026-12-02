import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { newChatRowTrackRem, useFitRowScale } from "@/components/prompt/composer-mobile/use-fit-row-scale";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * A room (300px unless a test narrows it) holding three 44px buttons with 6px gaps: 144px laid out, so
 * the row fits as it is. linkedom has no layout, so the boxes are fixed here; the root font size is the
 * browser's 16px.
 */
let room = 300;
let container: HTMLElement;
let root: Root;
const saved: Record<string, unknown> = {};

beforeAll(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => room });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 44 });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 44 });
  proto.getBoundingClientRect = () => ({ x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 });
  const getComputedStyle = () => ({ display: "flex", columnGap: "6px", fontSize: "16px" }) as CSSStyleDeclaration;
  for (const key of ["document", "window", "HTMLElement", "MutationObserver", "ResizeObserver", "getComputedStyle"]) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
  }
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    MutationObserver: window.MutationObserver,
    getComputedStyle,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  });
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
});

afterAll(() => {
  act(() => root.unmount());
  Object.assign(globalThis, saved);
});

function Row({ trackRem }: { trackRem?: number }): ReactElement {
  const frameRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  useFitRowScale(frameRef, rowRef, true, 0.6, false, trackRem);
  return (
    <div ref={frameRef}>
      <div ref={rowRef} id="row">
        <button type="button" />
        <button type="button" />
        <button type="button" />
      </div>
    </div>
  );
}

async function rowTransform(trackRem?: number): Promise<string> {
  await act(async () => root.render(null));
  await act(async () => root.render(<Row {...(trackRem === undefined ? {} : { trackRem })} />));
  return (container.querySelector("#row") as HTMLElement).style.transform;
}

test("a row that fits keeps its size when it is measured by its own width (the new-chat row)", async () => {
  expect(await rowTransform()).toBe("");
});

test("a row fitted on the new-chat track scales as that wider row would (the chat's row)", async () => {
  // 300px of room for the new-chat row with its Agent/Human chip, 26.125rem (418px): 300 / 418 floors to 0.71.
  expect(await rowTransform(newChatRowTrackRem(true))).toBe("scale(0.71)");
});

test("where the new-chat row shows no Agent/Human chip, the chat's row follows that narrower row", async () => {
  // The new-chat row without the chip is 18.75rem (300px): it fits a 300px room, so the chat's row does too.
  expect(await rowTransform(newChatRowTrackRem(false))).toBe("");
  // In 280px both shrink to 280 / 300, floored to 0.93; the chat's own 144px would not have shrunk at all.
  room = 280;
  try {
    expect(await rowTransform(newChatRowTrackRem(false))).toBe("scale(0.93)");
    expect(await rowTransform()).toBe("");
  } finally {
    room = 300;
  }
});
