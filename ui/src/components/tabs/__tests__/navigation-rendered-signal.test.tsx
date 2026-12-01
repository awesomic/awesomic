/**
 * A row in the phone sheet that opens a page waits for that page to render before the sheet closes: through the
 * real pane, a cold (still loading) destination keeps the sheet up until it commits, and an already loaded one
 * closes it at once. Removing the pane's signal would leave every tap waiting for the four-second fallback.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, Suspense } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { useTabsStore } from "../../../stores/tabs-store";
import { installStoragePolyfills } from "../../../test-utils/storage-polyfill";
import { SidebarProvider, useCloseSidebarForNavigation, useSidebar } from "../../ui";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let sidebar: ReturnType<typeof useSidebar> | null = null;
let go: (to: string) => void = () => {};
let askToClose: () => void = () => {};
/** Paths whose page is still loading; a page throws its promise until the path is released. */
const loading = new Map<string, { promise: Promise<void>; release: () => void; done: boolean }>();

function hold(path: string) {
  let release: () => void = () => {};
  const entry = {
    promise: new Promise<void>((resolve) => {
      release = () => {
        entry.done = true;
        resolve();
      };
    }),
    release: () => release(),
    done: false,
  };
  loading.set(path, entry);
  return entry;
}

function Page() {
  const { pathname } = useLocation();
  const held = loading.get(pathname);
  if (held && !held.done) throw held.promise;
  return <div data-page={pathname} />;
}

function Probe() {
  sidebar = useSidebar();
  go = useNavigate();
  askToClose = useCloseSidebarForNavigation();
  return null;
}

async function render(): Promise<void> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  // A phone: every media query matches.
  Object.assign(window, {
    matchMedia: (query: string) => ({
      matches: true,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }),
    innerWidth: 390,
  });
  Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const { TabWorkspace } = await import("../TabWorkspace");
  root = createRoot(document.getElementById("root") as unknown as HTMLElement);
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={["/start"]}>
        <SidebarProvider>
          <Probe />
          <Suspense fallback={null}>
            <TabWorkspace routes={[{ path: "*", element: <Page /> }]} windowOwnsFocus />
          </Suspense>
        </SidebarProvider>
      </MemoryRouter>,
    ),
  );
}

describe("the Menu sheet waits for the page it opens", () => {
  beforeEach(() => {
    loading.clear();
    useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
  });
  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("a destination still loading keeps the sheet up until it commits", async () => {
    await render();
    const cold = hold("/cold");
    await act(async () => sidebar?.setOpenMobile(true));
    await act(async () => {
      askToClose();
      go("/cold");
    });
    // The router has moved, but nothing of the destination exists yet.
    expect(sidebar?.openMobile).toBe(true);
    await act(async () => {
      cold.release();
      await cold.promise;
    });
    expect(sidebar?.openMobile).toBe(false);
    expect(document.querySelector('[data-page="/cold"]')).not.toBeNull();
  });

  test("a destination that is already loaded closes the sheet as soon as it renders", async () => {
    await render();
    await act(async () => sidebar?.setOpenMobile(true));
    await act(async () => {
      askToClose();
      go("/ready");
    });
    expect(document.querySelector('[data-page="/ready"]')).not.toBeNull();
    expect(sidebar?.openMobile).toBe(false);
  });
});
