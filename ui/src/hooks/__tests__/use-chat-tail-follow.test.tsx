import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement, useLayoutEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Collapsible, CollapsibleTrigger } from "../../components/ui";
import {
  CHAT_READING_ANCHOR_DATA_ATTRIBUTE,
  CHAT_TAIL_SETTLE_MAX_ATTEMPTS,
  dispatchChatWorkPreviewLayoutWillChange,
} from "../../lib/chat-tail-follow";
import { useChatTailFollow } from "../use-chat-tail-follow";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type TailFollowResult = ReturnType<typeof useChatTailFollow>;

interface LayoutState {
  readerDocumentTop: number;
}

interface Harness {
  container: HTMLElement;
  root: Root;
  frames: FrameController;
  resize: ControlledResizeObserver;
  viewport: ControlledVisualViewport;
  layout: LayoutState;
  scroller: HTMLDivElement;
  content: HTMLDivElement;
  preview: HTMLElement;
  trigger: HTMLButtonElement;
  nested: HTMLButtonElement;
  reader: HTMLElement;
  result: () => TailFollowResult;
  render: (sessionKey: string, disabled?: boolean) => void;
}

let mountedRoot: Root | null = null;

afterEach(() => {
  if (!mountedRoot) return;
  act(() => mountedRoot?.unmount());
  mountedRoot = null;
});

describe("useChatTailFollow Work Preview layout transaction", () => {
  test("captures a visible downstream row before layout, blocks scroll overwrite, and corrects before paint", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    const before = relativeTop(harness.reader, harness.scroller);

    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop += 425;
    act(() => {
      harness.result().handleScroll(harness.scroller);
    });
    harness.resize.trigger();

    // Corrected inside the observer callback: no animation frame has run.
    expect(Math.abs(relativeTop(harness.reader, harness.scroller) - before)).toBeLessThanOrEqual(2);
    expect(harness.result()).toMatchObject({ followsTail: false, pendingSemanticUpdates: 0 });

    // A later automatic close reuses the promoted ordinary anchor.
    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop -= 80;
    harness.resize.trigger();
    expect(Math.abs(relativeTop(harness.reader, harness.scroller) - before)).toBeLessThanOrEqual(2);
    expect(harness.scroller.scrollTop).toBe(345);

    const scheduledBeforeNestedClick = harness.frames.scheduledCount;
    act(() => harness.nested.click());
    expect(harness.frames.scheduledCount).toBe(scheduledBeforeNestedClick);
  });

  test("keeps the pre-model target when automatic close begins before the first correction", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    const before = relativeTop(harness.reader, harness.scroller);

    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop += 425;
    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop -= 80;
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(Math.abs(relativeTop(harness.reader, harness.scroller) - before)).toBeLessThanOrEqual(2);
    expect(harness.scroller.scrollTop).toBe(345);
  });

  test("preserves the current visible reader when continuity renders the preview after durable history", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    harness.content.insertBefore(harness.reader, harness.preview);
    Object.assign(window.document, {
      elementFromPoint: () => harness.reader,
    });
    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    const before = relativeTop(harness.reader, harness.scroller);

    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop += 425;
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(Math.abs(relativeTop(harness.reader, harness.scroller) - before)).toBeLessThanOrEqual(2);
    expect(harness.scroller.scrollTop).toBe(425);
  });

  test("content growing above the reader keeps the top row still in the same observer callback", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    Object.assign(window.document, { elementFromPoint: () => harness.reader });
    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    const before = relativeTop(harness.reader, harness.scroller);
    const scheduledBefore = harness.frames.scheduledCount;

    // An older page prepended, an image loading or a markdown block settling above the reader adds 240px.
    harness.layout.readerDocumentTop += 240;
    harness.resize.trigger();

    expect(harness.scroller.scrollTop).toBe(240);
    expect(Math.abs(relativeTop(harness.reader, harness.scroller) - before)).toBeLessThanOrEqual(2);
    expect(harness.frames.scheduledCount).toBe(scheduledBefore);
  });

  test("a content resize re-pins the tail in the same observer callback", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    harness.scroller.scrollTop = BOTTOM;
    Object.defineProperty(harness.scroller, "scrollHeight", { configurable: true, value: 3_400 });

    harness.resize.trigger();

    expect(harness.scroller.scrollTop).toBe(3_400);
    expect(harness.result().followsTail).toBe(true);
  });

  test("a chat the page already opened on the bottom gets no second scroll write", () => {
    // The page's restore put the view on the bottom before paint; the hook's
    // first-open tail pin and the observer's first callback must not move it again.
    const harness = createHarness();
    const writes: number[] = [];
    harness.scroller.scrollTo = (options: ScrollToOptions | number) => {
      const top = typeof options === "number" ? options : (options.top ?? harness.scroller.scrollTop);
      writes.push(top);
      harness.scroller.scrollTop = Math.min(top, BOTTOM);
    };
    harness.scroller.scrollTop = BOTTOM;

    harness.resize.trigger();
    harness.frames.flushAll();

    expect(writes).toEqual([]);
    expect(harness.scroller.scrollTop).toBe(BOTTOM);
  });

  test("keeps tail priority and clears pending work across disable, session change, and unmount", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    expect(harness.scroller.scrollTop).toBe(harness.scroller.scrollHeight);

    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop += 100;
    harness.resize.trigger();
    harness.frames.flushAll();
    expect(harness.scroller.scrollTop).toBe(harness.scroller.scrollHeight);

    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.render("session-2");
    harness.frames.flushAll();
    expect(harness.result()).toMatchObject({ followsTail: true, pendingSemanticUpdates: 0 });

    harness.render("session-2", true);
    const scheduledBeforeDisabledEvent = harness.frames.scheduledCount;
    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.resize.trigger();
    expect(harness.frames.scheduledCount).toBe(scheduledBeforeDisabledEvent);

    harness.render("session-2", false);
    act(() => harness.root.unmount());
    mountedRoot = null;
    expect(harness.resize.disconnected).toBe(true);
    expect(harness.frames.pendingCount).toBe(0);
  });
});

describe("useChatTailFollow disclosure toggles", () => {
  test("opening a disclosure from its chevron while following the latest message unfolds it downward", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    // "Behind the scenes" sits on screen in the last reply while the chat follows the latest message.
    harness.scroller.scrollTop = 0;
    expect(harness.result().followsTail).toBe(true);
    const before = relativeTop(harness.trigger, harness.scroller);

    // The tap lands on the chevron's SVG path, then the Work Preview sends its own layout signal.
    clickChevron(harness);
    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    harness.layout.readerDocumentTop += 400;
    Object.defineProperty(harness.scroller, "scrollHeight", { configurable: true, value: 3_400 });
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(0);
    expect(relativeTop(harness.trigger, harness.scroller)).toBe(before);
    expect(harness.result().followsTail).toBe(false);
  });

  test("opening a disclosure while reading history holds the trigger, not the reply below it", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    Object.assign(window.document, { elementFromPoint: () => harness.reader });
    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    const before = relativeTop(harness.trigger, harness.scroller);

    clickChevron(harness);
    act(() => dispatchChatWorkPreviewLayoutWillChange(harness.trigger));
    // The opened details push the reply below them down by 425px.
    harness.layout.readerDocumentTop += 425;
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(0);
    expect(relativeTop(harness.trigger, harness.scroller)).toBe(before);
  });

  test("a click on anything that is not a disclosure keeps following the latest message", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    harness.scroller.scrollTop = 0;

    act(() => harness.nested.click());
    Object.defineProperty(harness.scroller, "scrollHeight", { configurable: true, value: 3_400 });
    harness.resize.trigger();

    expect(harness.scroller.scrollTop).toBe(3_400);
    expect(harness.result().followsTail).toBe(true);
  });
});

describe("useChatTailFollow viewport resize", () => {
  test("re-pins the latest message when the chat viewport shrinks while following", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    expect(harness.resize.targets).toContain(harness.scroller);

    // A keyboard, the returning tab-bar reserve, or the running-status strip
    // shrinks the viewport; scrollTop stays put and no scroll event fires.
    harness.scroller.scrollTop = harness.scroller.scrollHeight - 600;
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(harness.scroller.scrollHeight);
    expect(harness.result()).toMatchObject({ followsTail: true, pendingSemanticUpdates: 0 });
  });

  test("a tail scroll still in flight when the transcript grows does not leave live", () => {
    const harness = createHarness();
    harness.frames.flushAll();

    // A smooth tail scroll is mid-flight when the sent message lands: the
    // content grows, and the next animation frame is still short of the bottom.
    harness.scroller.scrollTop = 2_300;
    act(() => {
      harness.result().handleScroll(harness.scroller);
    });
    harness.resize.trigger();
    harness.scroller.scrollTop = 2_380;
    act(() => {
      harness.result().handleScroll(harness.scroller);
    });
    expect(harness.result().followsTail).toBe(true);

    harness.frames.flushAll();
    expect(harness.scroller.scrollTop).toBe(harness.scroller.scrollHeight);

    // Scrolling back up is still the reader leaving live.
    readerGesture(harness.scroller, "wheel");
    harness.scroller.scrollTop = 2_000;
    act(() => {
      harness.result().handleScroll(harness.scroller);
    });
    expect(harness.result().followsTail).toBe(false);
  });

  test("keeps the reader's place when the viewport resizes while reading history", () => {
    const harness = createHarness();
    harness.frames.flushAll();
    harness.scroller.scrollTop = 0;
    act(() => harness.result().pauseFollowing());
    const before = relativeTop(harness.reader, harness.scroller);

    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(0);
    expect(relativeTop(harness.reader, harness.scroller)).toBe(before);
    expect(harness.result().followsTail).toBe(false);
  });
});

describe("useChatTailFollow settles on the real bottom", () => {
  test("opening a chat re-pins a tail scroll the browser landed short of the bottom", () => {
    const harness = createHarness();
    landShort(harness.scroller, 60, 1);
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM);
    expect(harness.result().followsTail).toBe(true);
  });

  test("a short landing the engine reports late, by scroll event, is pinned again", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.resize.trigger();
    harness.frames.flushAll();

    // The pin asked for the bottom; the first scroll event WebKit delivers
    // reports where it really stopped, 40px short.
    scrollTo(harness, BOTTOM - 40);
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM);
    expect(harness.result().followsTail).toBe(true);
  });

  test("a viewport shrink reported as a scroll event right after a send does not leave live", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.frames.flushAll();
    act(() => harness.result().backToLive());
    harness.frames.flushAll();
    readerGesture(harness.scroller, "touchstart");
    readerGesture(harness.scroller, "touchend");
    act(() => harness.result().backToLive());
    harness.frames.flushAll();
    scrollTo(harness, BOTTOM);

    // The keyboard or the "Generating" strip takes 300px of the chat box. The
    // view stays where it was, now 300px above the new bottom, and WebKit
    // reports it as a scroll event with no finger involved.
    Object.defineProperty(harness.scroller, "clientHeight", { configurable: true, value: 200 });
    scrollTo(harness, BOTTOM);
    expect(harness.result().followsTail).toBe(true);
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM + 300);
  });

  test("the reader's own finger still takes the chat off the latest message while it settles", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.resize.trigger();
    harness.frames.flushAll();
    scrollTo(harness, BOTTOM);
    harness.resize.trigger();

    readerGesture(harness.scroller, "touchstart");
    scrollTo(harness, 1_000);
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.result().followsTail).toBe(false);
    expect(harness.scroller.scrollTop).toBe(1_000);
  });

  test("a sent message's smooth scroll that ends short is pinned when the scroll ends", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.frames.flushAll();
    scrollTo(harness, 1_000);
    landShort(harness.scroller, 120, 1);

    act(() => harness.result().backToLive());
    harness.frames.flushAll();
    expect(harness.scroller.scrollTop).toBe(BOTTOM - 120);

    const EventConstructor = (harness.scroller.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event;
    act(() => {
      harness.scroller.dispatchEvent(new EventConstructor("scrollend"));
    });
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM);
    expect(harness.result().followsTail).toBe(true);
  });

  test("the keyboard or toolbar resizing the visual viewport re-pins the latest message", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.frames.flushAll();
    harness.scroller.scrollTop = BOTTOM - 200;

    harness.viewport.resize();
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM);
  });

  test("a window resize that moves the view up on its own does not leave live", () => {
    // Folding or unfolding an iPhone Duo (or a rotation) re-wraps every row, and
    // the virtualized transcript corrects its offsets for rows above the view:
    // the view moves up with nobody touching it.
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.frames.flushAll();
    scrollTo(harness, BOTTOM);

    harness.viewport.resize();
    scrollTo(harness, BOTTOM - 212);
    expect(harness.result().followsTail).toBe(true);
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM);
    expect(harness.result().followsTail).toBe(true);
  });

  test("the reader's own scroll during a window resize still leaves live", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.frames.flushAll();
    scrollTo(harness, BOTTOM);

    harness.viewport.resize();
    readerGesture(harness.scroller, "wheel");
    scrollTo(harness, 1_000);
    harness.frames.flushAll();

    expect(harness.result().followsTail).toBe(false);
    expect(harness.scroller.scrollTop).toBe(1_000);
  });

  test("a scroll up with no gesture we can see still leaves live while a reply streams", () => {
    // A status-bar tap, a held scrollbar, keyboard paging with focus on the
    // page, or a screen reader scrolls up without touch, wheel, pointer or key
    // events on the chat. Streaming keeps reopening the settle window.
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.resize.trigger();
    harness.frames.flushAll();
    scrollTo(harness, BOTTOM);
    harness.resize.trigger();

    scrollTo(harness, 1_000);
    harness.frames.flushAll();
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(harness.result().followsTail).toBe(false);
    expect(harness.scroller.scrollTop).toBe(1_000);
  });

  test("a small scroll up with no gesture inside the window is not pulled back by the settle check", () => {
    const harness = createHarness();
    landShort(harness.scroller, 0, 0);
    harness.resize.trigger();
    harness.frames.flushAll();
    scrollTo(harness, BOTTOM);

    scrollTo(harness, BOTTOM - 30);
    harness.frames.flushAll();

    expect(harness.scroller.scrollTop).toBe(BOTTOM - 30);
  });

  test("stops re-pinning after a bounded number of attempts instead of fighting the browser", () => {
    const harness = createHarness();
    const browser = landShort(harness.scroller, 30, Number.POSITIVE_INFINITY);
    harness.resize.trigger();
    harness.frames.flushAll();

    expect(browser.calls()).toBe(1 + CHAT_TAIL_SETTLE_MAX_ATTEMPTS);
    expect(harness.frames.pendingCount).toBe(0);
    expect(harness.result().followsTail).toBe(true);
  });
});

function createHarness(): Harness {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const frames = new FrameController();
  const resize = new ControlledResizeObserver();
  const viewport = new ControlledVisualViewport();
  const globals = globalThis as unknown as {
    window: Window;
    document: Document;
    HTMLElement: typeof HTMLElement;
    HTMLDivElement: typeof HTMLDivElement;
    HTMLButtonElement: typeof HTMLButtonElement;
    Element: typeof Element;
    Node: typeof Node;
    navigator: Navigator;
    ResizeObserver: typeof ResizeObserver;
  };
  globals.window = window as unknown as Window;
  globals.document = window.document as unknown as Document;
  globals.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globals.HTMLDivElement = window.HTMLDivElement as unknown as typeof HTMLDivElement;
  globals.HTMLButtonElement = window.HTMLButtonElement as unknown as typeof HTMLButtonElement;
  globals.Element = window.Element as unknown as typeof Element;
  globals.Node = window.Node as unknown as typeof Node;
  Object.defineProperty(globals.Node, "DOCUMENT_POSITION_FOLLOWING", { configurable: true, value: 4 });
  globals.navigator = window.navigator as unknown as Navigator;
  globals.ResizeObserver = class {
    constructor(callback: ResizeObserverCallback) {
      resize.connect(callback);
    }
    observe(target: Element): void {
      resize.observe(target);
    }
    unobserve(): void {
      resize.unobserve();
    }
    disconnect(): void {
      resize.disconnect();
    }
  } as unknown as typeof ResizeObserver;
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => frames.request(callback),
    cancelAnimationFrame: (frameId: number) => frames.cancel(frameId),
    matchMedia: () => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }),
  });

  const container = window.document.getElementById("root") as unknown as HTMLElement;
  const layout: LayoutState = { readerDocumentTop: 200 };
  let latestResult: TailFollowResult | null = null;
  let currentSessionKey = "session-1";
  let currentDisabled = false;

  function TestHarness({ sessionKey, disabled }: { sessionKey: string; disabled: boolean }): ReactElement {
    const scrollerRef = useRef<HTMLDivElement | null>(null);
    const contentRef = useRef<HTMLDivElement | null>(null);

    useLayoutEffect(() => {
      const scroller = scrollerRef.current;
      const content = contentRef.current;
      const preview = content?.querySelector<HTMLElement>("[data-work-preview-id]");
      const trigger = content?.querySelector<HTMLButtonElement>("#whole-card-trigger");
      const nested = content?.querySelector<HTMLButtonElement>("#nested-evidence-trigger");
      const reader = content?.querySelector<HTMLElement>("#downstream-reader");
      if (!scroller || !content || !preview || !trigger || !nested || !reader) return;
      installScrollerGeometry(scroller);
      content.getBoundingClientRect = () => rect(0, 0, 500, 3_000);
      preview.getBoundingClientRect = () => rect(0, 100 - scroller.scrollTop, 500, 50);
      trigger.getBoundingClientRect = () => rect(0, 110 - scroller.scrollTop, 500, 44);
      nested.getBoundingClientRect = () => rect(0, 130 - scroller.scrollTop, 200, 44);
      reader.getBoundingClientRect = () => rect(0, layout.readerDocumentTop - scroller.scrollTop, 500, 60);
      Object.assign(window.document, {
        elementFromPoint: () => trigger,
      });
    }, []);

    latestResult = useChatTailFollow({
      scrollerRef,
      contentRef,
      sessionKey,
      semanticRevision: "revision-1",
      disabled,
    });

    return (
      <div ref={scrollerRef}>
        <div ref={contentRef}>
          <section data-work-preview-id="work-preview:target">
            <Collapsible>
              <CollapsibleTrigger
                id="whole-card-trigger"
                {...{ [CHAT_READING_ANCHOR_DATA_ATTRIBUTE]: "work-preview:target:details-trigger" }}
              >
                <svg aria-hidden="true">
                  <path d="M0 0" />
                </svg>
                Behind the scenes
              </CollapsibleTrigger>
            </Collapsible>
            <button id="nested-evidence-trigger" type="button">
              Result
            </button>
          </section>
          <div id="hidden-downstream-reader" {...{ [CHAT_READING_ANCHOR_DATA_ATTRIBUTE]: "message:hidden" }} />
          <div id="downstream-reader" {...{ [CHAT_READING_ANCHOR_DATA_ATTRIBUTE]: "message:assistant-1" }}>
            Stable assistant paragraph
          </div>
        </div>
      </div>
    );
  }

  mountedRoot = createRoot(container);
  const render = (sessionKey: string, disabled = false) => {
    currentSessionKey = sessionKey;
    currentDisabled = disabled;
    act(() => {
      mountedRoot?.render(<TestHarness sessionKey={sessionKey} disabled={disabled} />);
    });
  };
  render(currentSessionKey, currentDisabled);

  const scroller = container.firstElementChild as HTMLDivElement;
  const content = scroller.firstElementChild as HTMLDivElement;
  const preview = content.querySelector<HTMLElement>("[data-work-preview-id]") as HTMLElement;
  const trigger = content.querySelector<HTMLButtonElement>("#whole-card-trigger") as HTMLButtonElement;
  const nested = content.querySelector<HTMLButtonElement>("#nested-evidence-trigger") as HTMLButtonElement;
  const reader = content.querySelector<HTMLElement>("#downstream-reader") as HTMLElement;
  const hiddenReader = content.querySelector<HTMLElement>("#hidden-downstream-reader") as HTMLElement;
  hiddenReader.getBoundingClientRect = () => rect(0, 180, 0, 0);

  return {
    container,
    root: mountedRoot,
    frames,
    resize,
    viewport,
    layout,
    scroller,
    content,
    preview,
    trigger,
    nested,
    reader,
    result: () => {
      if (!latestResult) throw new Error("hook result unavailable");
      return latestResult;
    },
    render,
  };
}

function installScrollerGeometry(scroller: HTMLDivElement): void {
  Object.defineProperties(scroller, {
    clientHeight: { configurable: true, value: 500 },
    scrollHeight: { configurable: true, value: 3_000 },
    offsetParent: { configurable: true, value: {} },
  });
  scroller.scrollTop = 0;
  scroller.getBoundingClientRect = () => rect(0, 0, 500, 500);
  scroller.scrollTo = (options: ScrollToOptions | number) => {
    scroller.scrollTop = typeof options === "number" ? options : (options.top ?? scroller.scrollTop);
  };
}

/** The scroller's real bottom in the harness geometry: scrollHeight 3,000 minus a 500px viewport. */
const BOTTOM = 2_500;

/**
 * A browser that lands a programmatic tail scroll `shortBy` pixels above the
 * bottom for the next `times` calls, as iOS WebKit does when it clamps against
 * the content size of its previous frame, then lands exactly afterwards.
 */
function landShort(scroller: HTMLDivElement, shortBy: number, times: number): { calls: () => number } {
  let remaining = times;
  let calls = 0;
  scroller.scrollTo = (options: ScrollToOptions | number) => {
    calls += 1;
    const requested = typeof options === "number" ? options : (options.top ?? scroller.scrollTop);
    const target = Math.min(requested, scroller.scrollHeight - scroller.clientHeight);
    scroller.scrollTop = remaining > 0 ? target - shortBy : target;
    remaining -= 1;
  };
  return { calls: () => calls };
}

function scrollTo(harness: Harness, top: number): void {
  harness.scroller.scrollTop = top;
  act(() => {
    harness.result().handleScroll(harness.scroller);
  });
}

function readerGesture(scroller: HTMLElement, type: "touchstart" | "touchend" | "wheel"): void {
  const EventConstructor = (scroller.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event;
  act(() => {
    scroller.dispatchEvent(new EventConstructor(type));
  });
}

function clickChevron(harness: Harness): void {
  const chevron = harness.trigger.querySelector("path");
  if (!chevron) throw new Error("trigger chevron missing");
  const EventConstructor = (harness.trigger.ownerDocument.defaultView as unknown as { Event: typeof Event }).Event;
  act(() => {
    chevron.dispatchEvent(new EventConstructor("click", { bubbles: true }));
  });
}

function relativeTop(element: HTMLElement, scroller: HTMLElement): number {
  return element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
}

function rect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON: () => ({}),
  } as DOMRect;
}

class FrameController {
  private nextId = 1;
  private readonly callbacks = new Map<number, FrameRequestCallback>();
  readonly cancelledIds: number[] = [];
  scheduledCount = 0;
  lastScheduledId = 0;

  get pendingCount(): number {
    return this.callbacks.size;
  }

  request(callback: FrameRequestCallback): number {
    const id = this.nextId++;
    this.callbacks.set(id, callback);
    this.scheduledCount += 1;
    this.lastScheduledId = id;
    return id;
  }

  cancel(id: number): void {
    this.callbacks.delete(id);
    this.cancelledIds.push(id);
  }

  flushAll(): void {
    while (this.callbacks.size > 0) {
      const entries = Array.from(this.callbacks);
      this.callbacks.clear();
      for (const [id, callback] of entries) {
        if (!this.cancelledIds.includes(id)) act(() => callback(16));
      }
    }
  }
}

class ControlledVisualViewport {
  private readonly listeners = new Set<() => void>();

  addEventListener(type: string, listener: () => void): void {
    if (type === "resize") this.listeners.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    if (type === "resize") this.listeners.delete(listener);
  }

  resize(): void {
    act(() => {
      for (const listener of this.listeners) listener();
    });
  }
}

class ControlledResizeObserver {
  private callback: ResizeObserverCallback | null = null;
  readonly targets: Element[] = [];
  disconnected = false;

  constructor(callback?: ResizeObserverCallback) {
    if (callback) this.callback = callback;
  }

  connect(callback: ResizeObserverCallback): void {
    this.callback = callback;
  }

  observe(target: Element): void {
    this.targets.push(target);
    this.disconnected = false;
  }

  unobserve(): void {}

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    act(() => this.callback?.([], this as unknown as ResizeObserver));
  }
}
