import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { type Location, MemoryRouter, type Navigator, Router, useLocation, useNavigate } from "react-router-dom";
import { useProjectStore } from "../../stores/project-store";
import { useTabsStore } from "../../stores/tabs-store";
import { useTaskStore } from "../../stores/task-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import { useTabRouteSync } from "../use-tab-route-sync";

installStoragePolyfills();
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

const BROWSER_PENDING = "/projects/11111111-1111-4111-8111-111111111111/browser/22222222-2222-4222-8222-222222222222";
const BROWSER_REAL = "/projects/11111111-1111-4111-8111-111111111111/browser/33333333-3333-4333-8333-333333333333";

/** Like the browser page: once its tab exists it names it after the site. */
function SiteNamer() {
  const location = useLocation();
  const localTab = useTabsStore((state) => state.tabs.find((tab) => tab.path === location.pathname) ?? null);
  const retitleTab = useTabsStore((state) => state.retitleTab);
  useEffect(() => {
    if (localTab && location.pathname.includes("/browser/")) retitleTab(localTab.id, "GitHub");
  }, [localTab, location.pathname, retitleTab]);
  return null;
}

function Harness() {
  useTabRouteSync();
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <SiteNamer />
      <output data-testid="location">{`${location.pathname}${location.search}`}</output>
      <button type="button" onClick={() => navigate("/projects/project-1/files")}>
        Files route
      </button>
      <button type="button" data-testid="real" onClick={() => navigate(BROWSER_REAL, { replace: true })}>
        Real tab
      </button>
    </>
  );
}

async function renderAt(path: string): Promise<Document> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={[path]}>
        <Harness />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  return document as unknown as Document;
}

describe("useTabRouteSync mounted behavior", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
    useTaskStore.setState({ tasks: [] });
    useProjectStore.setState({ projects: [{ id: "project-1", name: "Brand refresh" }] });
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    root = null;
  });

  test("makes the initial location authoritative over a different persisted active tab", async () => {
    useTabsStore.setState({
      tabs: [{ id: "old", kind: "chat", path: "/tasks/old", title: "Old chat" }],
      activeTabId: "old",
    });

    await renderAt("/recents");

    expect(useTabsStore.getState().tabs[0]).toMatchObject({
      id: "old",
      kind: "preview",
      path: "/recents",
      title: "Recents",
    });
  });

  test("lets explicit open-tab activation navigate without retargeting the destination to the source", async () => {
    const document = await renderAt("/recents");

    await act(async () => {
      useTabsStore.getState().openTab({ kind: "chat", path: "/tasks/new", title: "New task" });
      await Promise.resolve();
    });

    expect(document.querySelector("[data-testid='location']")?.textContent).toBe("/tasks/new");
    expect(useTabsStore.getState().tabs.find((tab) => tab.path === "/tasks/new")).toMatchObject({
      kind: "chat",
      title: "New task",
    });
  });

  test("retargets kind and title after ordinary route navigation", async () => {
    const document = await renderAt("/recents");
    const button = document.querySelector("button");
    if (!(button instanceof HTMLElement)) throw new Error("missing navigation button");

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({
        kind: "file",
        path: "/projects/project-1/files",
        title: "Brand refresh Files",
      }),
    ]);
  });

  test("a browser tab renamed by its page while it moves to its real address keeps the name", async () => {
    const document = await renderAt(BROWSER_PENDING);
    expect(useTabsStore.getState().tabs[0]?.title).toBe("GitHub");
    const button = document.querySelector("[data-testid='real']");
    if (!(button instanceof HTMLElement)) throw new Error("missing navigation button");

    await act(async () => {
      button.click();
      await Promise.resolve();
    });

    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({ kind: "browser", path: BROWSER_REAL, title: "GitHub" }),
    ]);
  });

  test("does not admit a fresh external-link deep link", async () => {
    await renderAt("/link?url=https%3A%2F%2Fexample.com%2Fdocs");

    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({
        kind: "preview",
        path: "/link?url=https%3A%2F%2Fexample.com%2Fdocs",
        title: "Link unavailable",
      }),
    ]);
  });

  describe("while a tab activation is on its way to the router", () => {
    /** What the hook said on each render: is the window's address current for the focused pane? */
    let current: boolean[] = [];
    let setLocation: (location: Location) => void = () => {};
    const asked: string[] = [];

    function Reporter({ tick }: { tick: number }) {
      current.push(useTabRouteSync());
      return <output data-tick={tick} />;
    }

    /** A router whose navigations wait until the test lands them, as a view transition does. */
    function HeldRouter({ tick }: { tick: number }) {
      const [location, set] = useState<Location>({
        pathname: "/tasks/a",
        search: "",
        hash: "",
        state: null,
        key: "k0",
      });
      setLocation = set;
      const navigator: Navigator = {
        createHref: (to) => (typeof to === "string" ? to : (to.pathname ?? "")),
        go: () => {},
        push: (to) => void asked.push(typeof to === "string" ? to : `${to.pathname ?? ""}${to.search ?? ""}`),
        replace: (to) => void asked.push(typeof to === "string" ? to : `${to.pathname ?? ""}${to.search ?? ""}`),
      };
      return (
        <Router location={location} navigator={navigator}>
          <Reporter tick={tick} />
        </Router>
      );
    }

    const at = (path: string, key: string): Location => {
      const [pathname, search = ""] = path.split("?");
      return { pathname: pathname ?? "/", search: search ? `?${search}` : "", hash: "", state: null, key };
    };

    async function mount(): Promise<(tick: number) => Promise<void>> {
      const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
      Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
      root = createRoot(document.getElementById("root") as unknown as HTMLElement);
      const render = async (tick: number) => act(async () => root?.render(<HeldRouter tick={tick} />));
      await render(0);
      return render;
    }

    beforeEach(() => {
      current = [];
      asked.length = 0;
      useTabsStore.setState({
        tabs: [
          { id: "a", kind: "chat", path: "/tasks/a", title: "A" },
          { id: "b", kind: "chat", path: "/tasks/b", title: "B" },
        ],
        activeTabId: "a",
        activationSeq: 0,
        layout: null,
        focusedPaneId: null,
      });
    });

    test("the address is not current until the navigation lands", async () => {
      const rerender = await mount();
      expect(current.at(-1)).toBe(true);

      await act(async () => useTabsStore.getState().activateTab("b"));
      expect(asked).toEqual(["/tasks/b"]);
      // A render before the router commits still sees tab A's address.
      await rerender(1);
      expect(current.at(-1)).toBe(false);

      await act(async () => setLocation(at("/tasks/b", "k1")));
      expect(current.at(-1)).toBe(true);
    });

    test("a move to some other address ends the wait, so a cancelled navigation cannot strand the pane", async () => {
      const rerender = await mount();
      await act(async () => useTabsStore.getState().activateTab("b"));
      await rerender(1);
      expect(current.at(-1)).toBe(false);

      await act(async () => setLocation(at("/recents", "k2")));
      expect(current.at(-1)).toBe(true);
    });
  });
});
