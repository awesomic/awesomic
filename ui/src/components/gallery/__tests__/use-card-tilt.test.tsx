import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useCardTilt } from "../use-card-tilt";

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

function Harness() {
  const tilt = useCardTilt();
  return (
    <div ref={tilt.ref} data-card onPointerMove={tilt.onPointerMove} onPointerLeave={tilt.onPointerLeave}>
      card
    </div>
  );
}

async function mount(): Promise<{
  card: HTMLElement;
  frames: Array<() => void>;
}> {
  const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const frames: Array<() => void> = [];
  Object.assign(globalThis, {
    document: dom.document,
    window: dom.window,
    navigator: {},
    HTMLElement: dom.window.HTMLElement,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: (callback: () => void) => {
      frames.push(callback);
      return frames.length;
    },
    cancelAnimationFrame: mock(() => {}),
  });
  const container = dom.document.getElementById("root") as HTMLElement;
  root = createRoot(container);
  await act(async () => root?.render(<Harness />));
  const card = container.querySelector("[data-card]") as HTMLElement;
  card.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 200 }) as DOMRect;
  return { card, frames };
}

function move(card: HTMLElement, clientX: number, clientY: number): void {
  const event = new (globalThis.window as unknown as Window).Event("pointermove", { bubbles: true });
  Object.assign(event, { clientX, clientY, pointerType: "mouse" });
  card.dispatchEvent(event);
}

describe("useCardTilt", () => {
  test("leans the card toward the pointer and drops every variable when the pointer leaves", async () => {
    const { card, frames } = await mount();

    await act(async () => move(card, 400, 200));
    await act(async () => {
      for (const frame of frames.splice(0)) frame();
    });

    expect(card.style.getPropertyValue("--tilt-x")).toBe("2.50deg");
    expect(card.style.getPropertyValue("--tilt-y")).toBe("-2.50deg");
    expect(card.style.getPropertyValue("--pointer-x")).toBe("400px");

    await act(async () => {
      const event = new (globalThis.window as unknown as Window).Event("pointerout", { bubbles: true });
      Object.assign(event, { relatedTarget: globalThis.document.body, pointerType: "mouse" });
      card.dispatchEvent(event);
    });

    for (const property of ["--tilt-x", "--tilt-y", "--tilt-z", "--pointer-x", "--pointer-y"]) {
      expect(card.style.getPropertyValue(property)).toBeFalsy();
    }
  });
});
