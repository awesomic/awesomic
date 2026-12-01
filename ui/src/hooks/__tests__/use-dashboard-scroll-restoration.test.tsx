import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { useDashboardScrollRestoration } from "../use-dashboard-scroll-restoration";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const scrolled: number[] = [];
const scroller = {
  scrollTo: ({ top }: { top: number }) => void scrolled.push(top),
  scrollTop: 0,
  addEventListener() {},
  removeEventListener() {},
};
const scrollRef = { current: scroller } as unknown as RefObject<HTMLElement | null>;
let root: Root | null = null;

function Harness({ ready, skip }: { ready: boolean; skip: boolean }) {
  useDashboardScrollRestoration({ storageKey: "/recents", scrollRef, ready, skip });
  return null;
}

async function render(props: { ready: boolean; skip: boolean }) {
  await act(async () => {
    root?.render(<Harness {...props} />);
  });
  // The restore waits one animation frame after the effect runs.
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe("useDashboardScrollRestoration", () => {
  beforeEach(() => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, {
      document,
      window,
      requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
      cancelAnimationFrame: clearTimeout,
    });
    root = createRoot(document.getElementById("root") as unknown as HTMLElement);
    scrolled.length = 0;
    sessionStorage.setItem("somic.dashboard.scroll./recents", JSON.stringify({ scrollTop: 1800, cardId: null }));
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
    sessionStorage.clear();
  });

  test("brings the saved position back once the list is ready", async () => {
    await render({ ready: false, skip: false });
    expect(scrolled).toEqual([]);
    await render({ ready: true, skip: false });
    expect(scrolled).toEqual([1800]);
  });

  test("a skipped mount stays at the top, and a later change of address cannot bring the old position back", async () => {
    await render({ ready: false, skip: true });
    await render({ ready: true, skip: true });
    await render({ ready: true, skip: false });
    expect(scrolled).toEqual([]);
  });
});
