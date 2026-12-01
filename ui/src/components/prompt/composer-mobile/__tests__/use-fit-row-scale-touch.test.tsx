import { afterAll, beforeAll, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useFitRowScale } from "@/components/prompt/composer-mobile/use-fit-row-scale";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** A box as a browser reports it; linkedom has no layout. */
const box = (x: number, y: number, width: number, height: number) =>
  ({ x, y, left: x, top: y, width, height, right: x + width, bottom: y + height }) as DOMRect;

/**
 * Where each element of the row sits on screen, by id. The row is three 44px buttons laid out
 * 144px wide in a 100px room, so it is drawn at 0.69; the boxes below are that row on screen.
 */
let layout: Record<string, DOMRect> = {};
let container: HTMLElement;
let root: Root;
const saved: Record<string, unknown> = {};

beforeAll(() => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const proto = window.HTMLElement.prototype as unknown as Record<string, unknown>;
  Object.defineProperty(proto, "clientWidth", { configurable: true, get: () => 100 });
  Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 44 });
  Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 44 });
  proto.getBoundingClientRect = function (this: HTMLElement) {
    return layout[this.id] ?? box(0, 0, 0, 0);
  };
  const getComputedStyle = () => ({ display: "flex", columnGap: "6px" }) as CSSStyleDeclaration;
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

/** One component type for every render, so turning the fit off re-renders the same buttons. */
function Row({ enabled }: { enabled: boolean }): ReactElement {
  const frameRef = useRef<HTMLDivElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  useFitRowScale(frameRef, rowRef, enabled, 0.6);
  return (
    <div ref={frameRef}>
      <div ref={rowRef} id="row">
        <button type="button" id="add" />
        <button type="button" id="mic" />
        <button type="button" id="send" />
      </div>
    </div>
  );
}

/** Starts a test from an empty root, so the fit measures the test's own layout. */
async function unmount(): Promise<void> {
  await act(async () => root.render(null));
}

async function mount(enabled: boolean): Promise<HTMLButtonElement[]> {
  await act(async () => root.render(<Row enabled={enabled} />));
  return Array.from(container.querySelectorAll("button"));
}

const SIDES = ["--touch-top", "--touch-right", "--touch-bottom", "--touch-left"] as const;

function expectReleased(buttons: readonly HTMLElement[]): void {
  for (const button of buttons) {
    expect(button.hasAttribute("data-fit-touch-target")).toBe(false);
    for (const side of SIDES) expect(button.style.getPropertyValue(side) || "").toBe("");
  }
}

const reach = (button: HTMLElement) => SIDES.map((side) => Number.parseFloat(button.style.getPropertyValue(side)));

test("a shrunken one-line row grows each button's touch target, in the row's own px, without overlap", async () => {
  await unmount();
  layout = {
    row: box(20, 500, 100, 29),
    add: box(20, 500, 29, 29),
    mic: box(53, 500, 29, 29),
    send: box(86, 500, 29, 29),
  };
  const [add, mic, send] = (await mount(true)) as [HTMLElement, HTMLElement, HTMLElement];
  for (const button of [add, mic, send]) expect(button.hasAttribute("data-fit-touch-target")).toBe(true);
  const scale = Number.parseFloat(
    /scale\(([\d.]+)\)/.exec(container.querySelector("#row")?.getAttribute("style") ?? "")?.[1] ?? "1",
  );
  expect(scale).toBeLessThan(1);
  // On screen: each reaches 44px tall (8px room above, 10px below a 29px row).
  for (const button of [add, mic, send]) {
    const [top = 0, , bottom = 0] = reach(button);
    expect((top + bottom) * scale + 29).toBeCloseTo(44, 0);
    expect(top * scale).toBeLessThanOrEqual(8 + 1e-6);
  }
  // Across: the mic, between two small buttons, takes half of each 4px gap; neighbours never meet.
  const [, micRight, , micLeft] = reach(mic);
  expect(micLeft * scale).toBeCloseTo(2);
  expect(micRight * scale).toBeCloseTo(2);
  const [, addRight] = reach(add);
  const [, , , sendLeft] = reach(send);
  expect((addRight + (micLeft as number)) * scale).toBeLessThanOrEqual(4 + 1e-6);
  expect(((micRight as number) + (sendLeft as number)) * scale).toBeLessThanOrEqual(4 + 1e-6);
});

test("a row that wrapped onto two lines keeps the stylesheet's hit areas", async () => {
  await unmount();
  layout = {
    row: box(20, 500, 100, 62),
    add: box(20, 500, 29, 29),
    mic: box(53, 500, 29, 29),
    send: box(20, 533, 29, 29),
  };
  expectReleased(await mount(true));
});

test("turning the fit off, or unmounting, releases the targets it grew on the same buttons", async () => {
  await unmount();
  layout = {
    row: box(20, 500, 100, 29),
    add: box(20, 500, 29, 29),
    mic: box(53, 500, 29, 29),
    send: box(86, 500, 29, 29),
  };
  const grown = await mount(true);
  expect(grown.every((button) => button.hasAttribute("data-fit-touch-target"))).toBe(true);
  const off = await mount(false);
  expect(off).toEqual(grown);
  for (const [i, button] of off.entries()) expect(button).toBe(grown[i] as HTMLButtonElement);
  expectReleased(grown);

  const regrown = await mount(true);
  expect(regrown.every((button) => button.hasAttribute("data-fit-touch-target"))).toBe(true);
  await unmount();
  expectReleased(regrown);
});
