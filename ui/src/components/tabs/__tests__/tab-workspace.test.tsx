import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import { useTabsStore } from "../../../stores/tabs-store";
import { installFakeTimers } from "../../../test-utils/fake-timers";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { HIDDEN_FRAME_RELEASE_MS } from "../hidden-tab-frames";
import { useIsFocusedPane } from "../pane-router";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
/** Every time a page is created — not re-rendered, not re-shown: created. */
let mounts: string[] = [];
const focusedByPath = new Map<string, boolean>();
/** The page path of every media element paused, in order. */
let pausedMedia: string[] = [];

/** Records `pause()` on a page's media element; the DOM shim has no media playback. */
function trackPause(pathname: string) {
  return (media: HTMLMediaElement | null) => {
    if (media) media.pause = () => void pausedMedia.push(pathname);
  };
}

/** A page with state of its own, to tell a kept page from a rebuilt one. */
function Page() {
  const { pathname } = useLocation();
  const focused = useIsFocusedPane();
  const [bornAt] = useState(() => {
    mounts.push(pathname);
    return pathname;
  });
  focusedByPath.set(pathname, focused);
  return (
    <div data-page={pathname} data-born={bornAt}>
      <audio ref={trackPause(pathname)}>
        <track kind="captions" />
      </audio>
      <iframe title="preview" src={`https://preview.example${pathname}`} />
    </div>
  );
}

const ROUTES = [{ path: "*", element: <Page /> }];

function seedTabs() {
  useTabsStore.setState({
    tabs: [
      { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
      { id: "b", kind: "chat", path: "/tasks/b", title: "B" },
    ],
    activeTabId: null,
    activationSeq: 0,
    layout: null,
    focusedPaneId: null,
  });
}

async function render(): Promise<void> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, navigator: window.navigator });
  if (!window.matchMedia) {
    Object.assign(window, {
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      innerWidth: 1440,
    });
  }
  const { TabWorkspace } = await import("../TabWorkspace");
  container = document.getElementById("root") as unknown as HTMLElement;
  root = createRoot(container);
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={["/tasks/a"]}>
        <TabWorkspace routes={ROUTES} windowOwnsFocus={false} />
      </MemoryRouter>,
    ),
  );
}

const visiblePages = () =>
  [...(container?.querySelectorAll("section[data-pane-id] [data-page]") ?? [])].map((node) =>
    node.getAttribute("data-page"),
  );

describe("TabWorkspace keep-alive", () => {
  beforeEach(() => {
    mounts = [];
    pausedMedia = [];
    focusedByPath.clear();
    seedTabs();
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("the first tab takes over the page shown before it existed", async () => {
    await render();
    expect(mounts).toEqual(["/tasks/a"]);
    await act(async () => useTabsStore.getState().activateTab("a"));
    expect(mounts).toEqual(["/tasks/a"]);
    expect(visiblePages()).toEqual(["/tasks/a"]);
  });

  test("switching tabs keeps each tab's own page instead of re-pointing one page", async () => {
    await render();
    await act(async () => useTabsStore.getState().activateTab("a"));
    await act(async () => useTabsStore.getState().activateTab("b"));
    expect(mounts).toEqual(["/tasks/a", "/tasks/b"]);
    expect(visiblePages()).toEqual(["/tasks/b"]);
    expect(focusedByPath.get("/tasks/a")).toBe(false);

    await act(async () => useTabsStore.getState().activateTab("a"));
    // Tab A comes back as it was left: same page, nothing rebuilt.
    expect(mounts).toEqual(["/tasks/a", "/tasks/b"]);
    expect(visiblePages()).toEqual(["/tasks/a"]);
    expect(container?.querySelector('[data-page="/tasks/a"]')?.getAttribute("data-born")).toBe("/tasks/a");
  });

  test("moving a tab into a split moves its box, not its page", async () => {
    await render();
    await act(async () => useTabsStore.getState().activateTab("a"));
    await act(async () => useTabsStore.getState().activateTab("b"));
    const focused = useTabsStore.getState().focusedPaneId as string;
    await act(async () => useTabsStore.getState().dropTab("a", focused, "right"));
    expect(mounts).toEqual(["/tasks/a", "/tasks/b"]);
    expect(visiblePages().sort()).toEqual(["/tasks/a", "/tasks/b"]);
  });

  test("a lower pane's grip stacks above the divider lying over its top edge", async () => {
    await render();
    await act(async () => useTabsStore.getState().activateTab("a"));
    const top = useTabsStore.getState().focusedPaneId as string;
    await act(async () => useTabsStore.getState().dropTab("b", top, "bottom"));
    // A second pass clears the entering animation, a transient stacking context.
    await act(async () => useTabsStore.getState().focusPane(top));
    const zOf = (node: Element | null | undefined) =>
      Number(/(?:^|\s)z-(\d+)(?:\s|$)/.exec(node?.className ?? "")?.[1] ?? 0);
    const divider = container?.querySelector('[data-testid="pane-divider"]');
    const lower = [...(container?.querySelectorAll("section[data-pane-id]") ?? [])].find(
      (section) => section.querySelector('[data-page="/tasks/b"]') !== null,
    );
    const grip = lower?.querySelector('[data-testid="pane-handle"]');
    expect(divider?.getAttribute("aria-orientation")).toBe("horizontal");
    expect(grip).not.toBeNull();
    // The section opens no stacking context of its own (no z-index, transform,
    // opacity or filter), so the grip's z-index competes with the divider's
    // directly: the grip wins on the seam and the rest of the seam resizes.
    expect(lower?.className ?? "").not.toMatch(/(?:^|\s)(?:z-|transform|translate-|scale-|opacity-|blur|animate-in)/);
    // The grip's row along the seam carries its layer.
    expect(zOf(grip?.parentElement)).toBeGreaterThan(zOf(divider));
    // The row spans the seam, so it lets the pointer through to the divider and only the grip keeps it.
    expect(grip?.parentElement?.className ?? "").toMatch(/(?:^|\s)pointer-events-none(?:\s|$)/);
    expect(grip?.className ?? "").toMatch(/(?:^|\s)pointer-events-auto(?:\s|$)/);
  });

  test("a press on an unfocused pane's handle does not focus that pane first", async () => {
    await render();
    await act(async () => useTabsStore.getState().activateTab("a"));
    const left = useTabsStore.getState().focusedPaneId as string;
    await act(async () => useTabsStore.getState().dropTab("b", left, "right"));
    await act(async () => useTabsStore.getState().focusPane(left));
    const seq = useTabsStore.getState().activationSeq;
    const right = [...(container?.querySelectorAll("section[data-pane-id]") ?? [])].find(
      (section) => section.getAttribute("data-pane-id") !== left,
    );
    const grip = right?.querySelector("[data-pane-handle] button");
    expect(grip).not.toBeNull();
    // Closing a pane from its handle used to focus it on press, sending the
    // window to that pane's address just before the close took it away.
    await act(async () => {
      grip?.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    });
    expect(useTabsStore.getState().focusedPaneId).toBe(left);
    expect(useTabsStore.getState().activationSeq).toBe(seq);
    // A press anywhere else in that pane still focuses it.
    await act(async () => {
      right?.querySelector("[data-page]")?.dispatchEvent(new window.Event("pointerdown", { bubbles: true }));
    });
    expect(useTabsStore.getState().focusedPaneId).toBe(right?.getAttribute("data-pane-id"));
  });

  test("hiding a tab pauses its media, and showing it again does not resume", async () => {
    await render();
    await act(async () => useTabsStore.getState().activateTab("a"));
    expect(pausedMedia).toEqual([]);

    await act(async () => useTabsStore.getState().activateTab("b"));
    // Tab A is kept alive behind B, so its audio must stop rather than play on unseen.
    expect(pausedMedia).toEqual(["/tasks/a"]);

    await act(async () => useTabsStore.getState().activateTab("a"));
    expect(pausedMedia).toEqual(["/tasks/a", "/tasks/b"]);
  });

  test("a tab hidden for a while unloads its preview frame, and showing it loads the frame again", async () => {
    await render();
    await act(async () => useTabsStore.getState().activateTab("a"));
    const timers = installFakeTimers();
    try {
      await act(async () => useTabsStore.getState().activateTab("b"));
      const frameA = container?.querySelector('[data-page="/tasks/a"] iframe');
      expect(frameA?.getAttribute("src")).toBe("https://preview.example/tasks/a");

      timers.advanceBy(HIDDEN_FRAME_RELEASE_MS);
      // Nothing of tab A's document is left running behind tab B.
      expect(frameA?.getAttribute("src")).toBe("about:blank");

      await act(async () => useTabsStore.getState().activateTab("a"));
      expect(frameA?.getAttribute("src")).toBe("https://preview.example/tasks/a");
    } finally {
      timers.restore();
    }
  });
});
