/**
 * Recents loads older chats as the bottom of the list comes into reach. An
 * IntersectionObserver only reports a change in intersection, so a page that
 * landed without pushing the bottom out of reach used to leave the user parked
 * on the "load more" button. These drive the real hook against a stub observer
 * and cover what the user gets: one request per approach, none while a page is
 * in flight or after a failure, and another page as soon as one settles with
 * the bottom still in reach.
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";

const dom = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
const g = globalThis as unknown as Record<string, unknown>;
g.window = dom.window;
g.document = dom.document;
g.navigator = dom.window.navigator;
g.IS_REACT_ACT_ENVIRONMENT = true;

import { type RecentsLoadMoreOptions, useRecentsLoadMore } from "../use-recents-load-more";

/** One observer the hook created; the test decides what it reports. */
class StubObserver {
  static all: StubObserver[] = [];
  observed: Element[] = [];
  disconnected = false;
  constructor(
    readonly callback: IntersectionObserverCallback,
    readonly options: IntersectionObserverInit | undefined,
  ) {
    StubObserver.all.push(this);
  }
  observe(node: Element) {
    this.observed.push(node);
  }
  disconnect() {
    this.disconnected = true;
  }
  /** Reports the sentinel's intersection right now, as a fresh observer does on `observe`. */
  report(isIntersecting: boolean) {
    this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

const live = () => StubObserver.all.filter((observer) => !observer.disconnected);

const realObserver = g.IntersectionObserver;
let root: Root | null = null;

type Props = Omit<RecentsLoadMoreOptions, "root" | "loadMore">;
let setProps: (next: Partial<Props>) => Promise<void> = async () => {};

async function render(initial: Partial<Props> = {}) {
  const loadMore = mock(() => {});
  let props: Props = { hasMore: true, loadingMore: false, error: null, rowCount: 24, ...initial };
  function List(current: Props) {
    const scroller = useRef<HTMLDivElement | null>(null);
    const sentinelRef = useRecentsLoadMore({ root: scroller, loadMore, ...current });
    return (
      <div ref={scroller}>
        <div ref={sentinelRef} />
      </div>
    );
  }
  await act(async () => {
    root = createRoot(dom.document.getElementById("root") as unknown as Element);
    root.render(<List {...props} />);
  });
  setProps = async (next) => {
    props = { ...props, ...next };
    await act(async () => {
      root?.render(<List {...props} />);
    });
  };
  return loadMore;
}

beforeEach(() => {
  StubObserver.all = [];
  g.IntersectionObserver = StubObserver;
});

afterEach(async () => {
  const local = root;
  await act(async () => {
    local?.unmount();
  });
  root = null;
  g.IntersectionObserver = realObserver;
});

describe("Recents infinite scroll — older chats arrive as the bottom comes into reach", () => {
  test("the bottom coming into reach asks for the next page once", async () => {
    const loadMore = await render();

    expect(live()).toHaveLength(1);
    expect(live()[0]?.observed).toHaveLength(1);
    expect(live()[0]?.options?.rootMargin).toBe("320px 0px");

    live()[0]?.report(false);
    expect(loadMore).not.toHaveBeenCalled();
    live()[0]?.report(true);
    expect(loadMore).toHaveBeenCalledTimes(1);
  });

  test("nothing watches the bottom while a page is in flight", async () => {
    await render();
    await setProps({ loadingMore: true });

    expect(live()).toHaveLength(0);
  });

  test("a page that settles with the bottom still in reach asks for the next one", async () => {
    const loadMore = await render();
    const first = live()[0];
    first?.report(true);
    await setProps({ loadingMore: true });

    await setProps({ loadingMore: false, rowCount: 48 });

    // A fresh observer reports where the bottom is right now, not only a change.
    expect(live()).toHaveLength(1);
    expect(live()[0]).not.toBe(first);
    live()[0]?.report(true);
    expect(loadMore).toHaveBeenCalledTimes(2);
  });

  test("rows changing under a live refresh re-checks the bottom too", async () => {
    await render();
    const first = live()[0];

    await setProps({ rowCount: 25 });

    expect(first?.disconnected).toBeTrue();
    expect(live()).toHaveLength(1);
    expect(live()[0]).not.toBe(first);
  });

  test("after a failed page nothing asks again until the user retries", async () => {
    await render({ error: "network down" });

    expect(live()).toHaveLength(0);
  });

  test("with no older page left nothing watches the bottom", async () => {
    await render({ hasMore: false });

    expect(live()).toHaveLength(0);
  });

  test("under a filtered list paging stays on the button, even as pages settle", async () => {
    const loadMore = await render();
    await setProps({ manual: true });

    expect(live()).toHaveLength(0);
    await setProps({ rowCount: 48 });
    expect(live()).toHaveLength(0);
    expect(loadMore).not.toHaveBeenCalled();

    await setProps({ manual: false });
    expect(live()).toHaveLength(1);
  });
});
