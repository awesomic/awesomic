/**
 * Logic-only tests for the transcript-field keyboard: which focus counts as a
 * transcript field, and how far the transcript scrolls so an open question's
 * reply box and Submit button sit above an iPhone keyboard.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE,
  conversationVisibleTop,
  isConversationField,
  keyboardRevealScrollDelta,
  useConversationKeyboardRoom,
} from "../use-conversation-field-keyboard";

describe("isConversationField", () => {
  const { document } = parseHTML(
    `<!doctype html><html><body>
      <section ${CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE}><div data-question-id="q"><textarea id="reply"></textarea></div></section>
      <footer><textarea id="composer"></textarea></footer>
    </body></html>`,
  );

  test("a reply box inside the transcript is a transcript field", () => {
    expect(isConversationField(document.getElementById("reply"))).toBe(true);
  });

  test("the composer is not, and neither is nothing", () => {
    expect(isConversationField(document.getElementById("composer"))).toBe(false);
    expect(isConversationField(null)).toBe(false);
  });
});

describe("keyboardRevealScrollDelta", () => {
  // An iPhone 13 Safari tab: 844 tall, keyboard + accessory bar leave 0..508 visible.
  const visible = { visibleTop: 56, visibleBottom: 508, margin: 12 };

  test("scrolls a question card's foot up to just above the keyboard", () => {
    expect(keyboardRevealScrollDelta({ ...visible, blockBottom: 760, fieldTop: 620 })).toBe(264);
  });

  test("leaves a card that already fits where it is", () => {
    expect(keyboardRevealScrollDelta({ ...visible, blockBottom: 480, fieldTop: 380 })).toBe(0);
  });

  test("a card taller than the visible band never pushes the reply box off the top", () => {
    // Revealing the foot would need 692px, but the reply box top may only rise to 68.
    expect(keyboardRevealScrollDelta({ ...visible, blockBottom: 1188, fieldTop: 600 })).toBe(532);
  });

  test("never scrolls up and ignores unreadable geometry", () => {
    expect(keyboardRevealScrollDelta({ ...visible, blockBottom: 900, fieldTop: 40 })).toBe(0);
    expect(keyboardRevealScrollDelta({ ...visible, blockBottom: Number.NaN, fieldTop: 600 })).toBe(0);
  });
});

describe("conversationVisibleTop", () => {
  test("the floating phone header's scroll padding is not visible room", () => {
    // Scroller starts at the safe-area inset; the header floats over its first 72px.
    expect(conversationVisibleTop({ scrollerTop: 47, scrollPaddingTop: 72, viewportOffsetTop: 0 })).toBe(119);
  });

  test("a tall card's reply box stops below the header, not under it", () => {
    const visibleTop = conversationVisibleTop({ scrollerTop: 47, scrollPaddingTop: 72, viewportOffsetTop: 0 });
    expect(
      keyboardRevealScrollDelta({ visibleTop, visibleBottom: 508, margin: 12, blockBottom: 1188, fieldTop: 600 }),
    ).toBe(469);
  });

  test("no scroll padding and an unreadable one both fall back to the box top", () => {
    expect(conversationVisibleTop({ scrollerTop: 0, scrollPaddingTop: 0, viewportOffsetTop: 0 })).toBe(0);
    expect(conversationVisibleTop({ scrollerTop: 10, scrollPaddingTop: Number.NaN, viewportOffsetTop: 0 })).toBe(10);
  });
});

describe("useConversationKeyboardRoom", () => {
  const SCREEN = 844;
  const KEYBOARD = 336;
  const saved = {
    document: globalThis.document,
    window: globalThis.window,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Event: globalThis.Event,
    act: (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT,
  };
  let root: Root | null = null;

  afterEach(() => {
    if (root) act(() => root?.unmount());
    root = null;
    Object.assign(globalThis, {
      document: saved.document,
      window: saved.window,
      HTMLElement: saved.HTMLElement,
      Element: saved.Element,
      Event: saved.Event,
      IS_REACT_ACT_ENVIRONMENT: saved.act,
    });
  });

  // The transcript lives outside the React root, so a focus event on the reply
  // box reaches the document without passing through React's own listeners.
  function Probe({ scrollerRef }: { scrollerRef: { current: HTMLElement | null } }) {
    useConversationKeyboardRoom(true, scrollerRef);
    return null;
  }

  /**
   * A 844px phone whose transcript ends with a question card. Geometry follows
   * the scroll offset: the card spans 300..cardBottom and the reply box starts
   * at 600, all in content coordinates, and the content is 1000px tall.
   */
  function mountQuestion({ footerHeight = 0 }: { footerHeight?: number } = {}) {
    const { document, window } = parseHTML(
      `<!doctype html><html><body><div id="root"></div>
        <section id="scroller" ${CONVERSATION_KEYBOARD_SCOPE_ATTRIBUTE}><p id="earlier">An earlier reply</p><div data-question-id="q" id="card"><textarea id="reply"></textarea></div></section>
      </body></html>`,
    );
    const viewport = new window.EventTarget() as EventTarget & { height: number; offsetTop: number; scale: number };
    Object.assign(viewport, { height: SCREEN, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: SCREEN, writable: true });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 1;
    Object.assign(window, {
      requestAnimationFrame: (callback: FrameRequestCallback) => {
        frames.set(nextFrame, callback);
        return nextFrame++;
      },
      cancelAnimationFrame: (id: number) => frames.delete(id),
      getComputedStyle: () => ({ scrollPaddingTop: "0px", overflowY: "hidden" }),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    });
    Object.assign(globalThis, {
      document,
      window,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Event: window.Event,
      IS_REACT_ACT_ENVIRONMENT: true,
    });

    const scroller = document.getElementById("scroller") as unknown as HTMLElement;
    const card = document.getElementById("card") as unknown as HTMLElement;
    const reply = document.getElementById("reply") as unknown as HTMLElement;
    const earlier = document.getElementById("earlier") as unknown as HTMLElement;
    const geometry = { cardBottom: 700, contentHeight: 1000 };
    let scrollTop = 0;
    const padding = () => Number.parseFloat(scroller.style.paddingBottom) || 0;
    // The transcript fills the layout viewport, which a PWA keyboard shrinks and a Safari tab's does not.
    // The composer footer below it is hidden while the reply box owns the keyboard.
    let focused: HTMLElement = document.body as unknown as HTMLElement;
    const clientHeight = () => window.innerHeight - (focused === reply ? 0 : footerHeight);
    const maxScroll = () => Math.max(0, geometry.contentHeight + padding() - clientHeight());
    // A browser clamps the scroll offset whenever the content or the box shrinks.
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => {
        scrollTop = Math.min(scrollTop, maxScroll());
        return scrollTop;
      },
      set: (value: number) => {
        scrollTop = Math.min(Math.max(0, value), maxScroll());
      },
    });
    Object.defineProperty(scroller, "scrollHeight", {
      configurable: true,
      get: () => geometry.contentHeight + padding(),
    });
    Object.defineProperty(scroller, "clientHeight", { configurable: true, get: clientHeight });
    scroller.getBoundingClientRect = () => ({ top: 0, bottom: clientHeight() }) as DOMRect;
    card.getBoundingClientRect = () =>
      ({ top: 300 - scroller.scrollTop, bottom: geometry.cardBottom - scroller.scrollTop }) as DOMRect;
    reply.getBoundingClientRect = () =>
      ({ top: 600 - scroller.scrollTop, bottom: 680 - scroller.scrollTop }) as DOMRect;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => focused });

    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    act(() => root?.render(createElement(Probe, { scrollerRef: { current: scroller } })));

    const flush = (rounds = 3) => {
      for (let round = 0; round < rounds; round += 1) {
        const pending = [...frames.values()];
        frames.clear();
        act(() => {
          for (const callback of pending) callback(16);
        });
      }
    };
    const settle = async (ms = 10) => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, ms));
      });
      flush();
    };
    const focusReply = async () => {
      focused = reply;
      act(() => {
        reply.dispatchEvent(new window.Event("focusin", { bubbles: true }));
      });
      await settle();
    };
    const blurReply = async () => {
      focused = document.body as unknown as HTMLElement;
      act(() => {
        reply.dispatchEvent(new window.Event("focusout", { bubbles: true }));
      });
      await settle();
    };
    const resizeViewport = (height: number, layoutHeight = SCREEN) => {
      window.innerHeight = layoutHeight;
      viewport.height = height;
      act(() => {
        viewport.dispatchEvent(new window.Event("resize"));
      });
    };
    const cardBottomOnScreen = () => geometry.cardBottom - scroller.scrollTop;
    return {
      window,
      earlier,
      viewport,
      frames,
      scroller,
      reply,
      geometry,
      flush,
      settle,
      focusReply,
      blurReply,
      resizeViewport,
      cardBottomOnScreen,
    };
  }

  test("a standalone PWA keeps revealing the reply box while the keyboard is still sliding in", async () => {
    const phone = mountQuestion();
    await phone.focusReply();
    // A PWA shrinks the layout viewport with the visual one: the overlap never leaves 0.
    for (const height of [764, 508]) {
      phone.resizeViewport(height, height);
      await phone.settle();
    }
    expect(phone.scroller.style.paddingBottom).toBe("");
    expect(phone.cardBottomOnScreen()).toBeLessThanOrEqual(508 - 12);
  });

  test("a PWA keyboard that keeps sliding with no resize event is still followed", async () => {
    const phone = mountQuestion();
    await phone.focusReply();
    phone.resizeViewport(764, 764);
    await phone.settle();
    // iOS moves the rest of the way without one more event.
    phone.window.innerHeight = 508;
    phone.viewport.height = 508;
    phone.flush(4);
    expect(phone.cardBottomOnScreen()).toBeLessThanOrEqual(508 - 12);
  });

  test("a Safari tab reserves the covered strip and keeps Submit above the keyboard as the reply grows", async () => {
    const phone = mountQuestion();
    await phone.focusReply();
    phone.resizeViewport(SCREEN - KEYBOARD);
    await phone.settle();
    expect(phone.scroller.style.paddingBottom).toBe(`${KEYBOARD}px`);
    expect(phone.cardBottomOnScreen()).toBeLessThanOrEqual(SCREEN - KEYBOARD - 12);

    // Six lines typed: the reply box and the card grow by 120px.
    phone.geometry.cardBottom += 120;
    act(() => {
      phone.reply.dispatchEvent(new phone.window.Event("input", { bubbles: true }));
    });
    phone.flush();
    expect(phone.cardBottomOnScreen()).toBeLessThanOrEqual(SCREEN - KEYBOARD - 12);
  });

  test("a frame iOS swallows does not stop the reveal for good", async () => {
    const phone = mountQuestion();
    await phone.focusReply();
    phone.resizeViewport(SCREEN - KEYBOARD);
    // Let the keyboard observer publish, which queues the reveal's frame…
    phone.flush(1);
    // …then drop that frame, as a rotation does; the timer has to bring the reveal back.
    phone.frames.clear();
    await phone.settle(300);
    expect(phone.cardBottomOnScreen()).toBeLessThanOrEqual(SCREEN - KEYBOARD - 12);
  });

  test("closing the keyboard after Submit gives the room back without leaving the latest message", async () => {
    const phone = mountQuestion();
    await phone.focusReply();
    phone.resizeViewport(SCREEN - KEYBOARD);
    await phone.settle();
    phone.scroller.scrollTop = phone.scroller.scrollHeight - phone.scroller.clientHeight;
    expect(phone.scroller.style.paddingBottom).toBe(`${KEYBOARD}px`);

    await phone.blurReply();
    phone.resizeViewport(SCREEN);
    await phone.settle();

    expect(phone.scroller.style.paddingBottom).toBe("");
    expect(phone.scroller.scrollHeight - phone.scroller.clientHeight - phone.scroller.scrollTop).toBe(0);
  });

  test("a tap on an earlier message while typing does not pull the view back to the question", async () => {
    const phone = mountQuestion();
    await phone.focusReply();
    phone.resizeViewport(SCREEN - KEYBOARD);
    // Let the keyboard's own follow window run out, then scroll up to reread.
    await phone.settle(1600);
    phone.scroller.scrollTop = 0;
    act(() => {
      phone.earlier.dispatchEvent(new phone.window.Event("pointerup", { bubbles: true }));
    });
    await phone.settle(300);
    expect(phone.scroller.scrollTop).toBe(0);

    // A tap on the reply box itself still brings it back above the keyboard.
    act(() => {
      phone.reply.dispatchEvent(new phone.window.Event("pointerup", { bubbles: true }));
    });
    await phone.settle(300);
    expect(phone.cardBottomOnScreen()).toBeLessThanOrEqual(SCREEN - KEYBOARD - 12);
  });

  test("a short keyboard and a tall composer still leave the reader on the latest message", async () => {
    // The returning composer is taller than the room the keyboard took, so the
    // removed padding alone would leave the view 100px short of the bottom.
    const phone = mountQuestion({ footerHeight: 200 });
    await phone.focusReply();
    phone.resizeViewport(SCREEN - 100);
    await phone.settle();
    phone.scroller.scrollTop = phone.scroller.scrollHeight - phone.scroller.clientHeight;
    act(() => {
      phone.scroller.dispatchEvent(new phone.window.Event("scroll"));
    });

    await phone.blurReply();
    phone.resizeViewport(SCREEN);
    await phone.settle();

    expect(phone.scroller.style.paddingBottom).toBe("");
    expect(phone.scroller.scrollHeight - phone.scroller.clientHeight - phone.scroller.scrollTop).toBe(0);
  });
});
