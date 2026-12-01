/**
 * Logic-only test for the phone keyboard lift on ChatComposerFooter: an iPhone Safari tab's keyboard
 * shrinks only `visualViewport`, so a footer that opts in grows by what the keyboard covers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChatComposerFooter } from "../ChatComposerFooter";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SCREEN = 844;
const KEYBOARD = 336;
const KEYS = ["document", "window", "HTMLElement", "Element", "Event", "navigator", "matchMedia"] as const;
const saved = Object.fromEntries(KEYS.map((key) => [key, (globalThis as Record<string, unknown>)[key]]));
let root: Root | null = null;

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  Object.assign(globalThis, saved);
});

async function mountFooter(props: { mobile: boolean; finePointer: boolean; liftOnKeyboard?: boolean }) {
  const { document, window } = parseHTML(
    `<!doctype html><html><body style="overflow:hidden"><div id="root"></div><textarea id="field"></textarea></body></html>`,
  );
  const viewport = new window.EventTarget() as EventTarget & { height: number; offsetTop: number; scale: number };
  Object.assign(viewport, { height: SCREEN, offsetTop: 0, scale: 1 });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: SCREEN });
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, value: SCREEN });
  Object.assign(window, {
    // Frames run on the next tick, like a browser's.
    requestAnimationFrame: (callback: FrameRequestCallback) =>
      globalThis.setTimeout(() => callback(0), 0) as unknown as number,
    cancelAnimationFrame: (id: number) => globalThis.clearTimeout(id),
    getComputedStyle: () => ({ overflowY: "hidden" }),
    scrollTo: () => {},
    scrollY: 0,
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  });
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Event: window.Event,
    matchMedia: () => ({ matches: props.finePointer, addEventListener() {}, removeEventListener() {} }),
  });
  const host = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(host);
  await act(async () => {
    root?.render(
      <ChatComposerFooter
        mobile={props.mobile}
        showPreviewNotice={false}
        {...(props.liftOnKeyboard === undefined ? {} : { liftOnKeyboard: props.liftOnKeyboard })}
      >
        <div />
      </ChatComposerFooter>,
    );
  });
  const openKeyboard = async () => {
    viewport.height = SCREEN - KEYBOARD;
    const field = document.getElementById("field") as unknown as HTMLElement;
    (document as unknown as { activeElement: unknown }).activeElement = field;
    await act(async () => {
      field.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      viewport.dispatchEvent(new window.Event("resize"));
      await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
    });
  };
  // Safari's collapsing toolbar shrinks the visual viewport with no keyboard and no focus.
  const shrinkViewport = async (px: number) => {
    viewport.height = SCREEN - px;
    await act(async () => {
      viewport.dispatchEvent(new window.Event("resize"));
      await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
    });
  };
  // The field loses focus while the keyboard is still sliding away.
  const blurField = async () => {
    const field = document.getElementById("field") as unknown as HTMLElement;
    (document as unknown as { activeElement: unknown }).activeElement = null;
    await act(async () => {
      field.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
    });
  };
  const padding = () => (document.querySelector("footer") as unknown as HTMLElement).style?.paddingBottom || "";
  return { openKeyboard, shrinkViewport, blurField, padding };
}

describe("ChatComposerFooter keyboard lift", () => {
  test("a phone that opts in rides on top of the keyboard", async () => {
    const footer = await mountFooter({ mobile: true, finePointer: false, liftOnKeyboard: true });
    expect(footer.padding()).toBe("");
    await footer.openKeyboard();
    expect(footer.padding()).toBe(`calc(${KEYBOARD}px + var(--spacing) * 2)`);
  });

  test("a phone keeps the tab bar's reserve under Safari's toolbar overlap while the keyboard is closed", async () => {
    const footer = await mountFooter({ mobile: true, finePointer: false, liftOnKeyboard: true });
    await footer.shrinkViewport(48);
    expect(footer.padding()).toBe("calc(48px + 5rem)");
  });

  test("a phone keeps the reserve while the keyboard slides away", async () => {
    const footer = await mountFooter({ mobile: true, finePointer: false, liftOnKeyboard: true });
    await footer.openKeyboard();
    await footer.blurField();
    expect(footer.padding()).toBe(`calc(${KEYBOARD}px + 5rem)`);
  });

  test("a phone that does not opt in is unchanged (the Agent chat lifts its own prompt bar)", async () => {
    const footer = await mountFooter({ mobile: true, finePointer: false });
    await footer.openKeyboard();
    expect(footer.padding()).toBe("");
  });

  test("a tablet still lifts without the prop", async () => {
    const footer = await mountFooter({ mobile: false, finePointer: false });
    await footer.openKeyboard();
    expect(footer.padding()).toBe(`calc(${KEYBOARD}px + var(--spacing) * 2)`);
  });

  test("a desktop never lifts, prop or not", async () => {
    const footer = await mountFooter({ mobile: false, finePointer: true, liftOnKeyboard: true });
    await footer.openKeyboard();
    expect(footer.padding()).toBe("");
  });
});
