import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { SidebarProvider } from "../../ui";

const storage = new Map<string, string>();
(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
  clear: () => storage.clear(),
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;
(globalThis as unknown as { sessionStorage: Storage }).sessionStorage = globalThis.localStorage;

const { useBillingStore } = await import("../../../stores/billing-store");
const { useProjectFavoritesStore } = await import("../../../stores/project-favorites-store");
const { useSidebarNavigationStore } = await import("../../../stores/sidebar-navigation-store");
const { MiraSidebar } = await import("../MiraSidebar");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const originalLoad = useSidebarNavigationStore.getState().load;
const originalReconcileVisibleProjects = useProjectFavoritesStore.getState().reconcileVisibleProjects;
let root: Root | null = null;

function installDom(): HTMLElement {
  const { window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    Element: window.Element,
    Node: window.Node,
    SVGElement: window.SVGElement,
    Event: window.Event,
    navigator: window.navigator,
    getComputedStyle: (() => ({ animationName: "none" })) as unknown as typeof getComputedStyle,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(callback, 0) as unknown as number,
    cancelAnimationFrame: (id: number) => clearTimeout(id),
  });
  window.matchMedia = (() => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  const element = window.document.getElementById("root");
  if (!element) throw new Error("missing root");
  return element as unknown as HTMLElement;
}

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  storage.clear();
  useSidebarNavigationStore.getState().reset();
  useSidebarNavigationStore.setState({ load: originalLoad });
  useProjectFavoritesStore.setState({ reconcileVisibleProjects: originalReconcileVisibleProjects });
});

describe("PersonalMiraSidebar QA regressions", () => {
  test("keeps disclosure persistence outside StrictMode render-phase state updaters", async () => {
    // Regression: ISSUE-001 — persisting disclosure state dispatched a same-component update inside a React state updater.
    // Found by /qa on 2026-07-27
    // Report: .gstack/qa-reports/qa-report-personal-sidebar-navigation-2026-07-27.md
    const renderPhaseErrors: string[] = [];
    const originalConsoleError = console.error;
    console.error = (...args: unknown[]) => {
      const message = args.map(String).join(" ");
      if (message.includes("Cannot update a component")) renderPhaseErrors.push(message);
    };
    try {
      useBillingStore.setState({ status: null, isLoading: false, error: null });
      useProjectFavoritesStore.setState({ reconcileVisibleProjects: async () => {} });
      useSidebarNavigationStore.setState({
        load: async () => {},
        projects: [
          {
            id: "33333333-3333-4333-8333-333333333333",
            name: "Personal project",
            isFavorite: false,
            activityAt: "2026-07-27T12:00:00.000Z",
            hasRunningActivity: false,
            chats: [],
            chatsNextCursor: null,
            chatsHasMore: false,
          },
        ],
      });
      const rootElement = installDom();
      root = createRoot(rootElement);
      await act(async () => {
        root?.render(
          <StrictMode>
            <MemoryRouter>
              <SidebarProvider>
                <MiraSidebar
                  user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
                  onOpenRecents={() => {}}
                  onOpenProjects={() => {}}
                  onCreateProject={() => {}}
                  onOpenSkills={() => {}}
                  onOpenTools={() => {}}
                  onOpenScheduled={() => {}}
                  onSelectProject={() => {}}
                  onSelectTask={() => {}}
                  onNewTask={() => {}}
                />
              </SidebarProvider>
            </MemoryRouter>
          </StrictMode>,
        );
      });
      const disclosure = rootElement.querySelector<HTMLButtonElement>('[aria-label="Show chats in Personal project"]');
      if (!disclosure) throw new Error("missing disclosure");
      await act(async () => disclosure.dispatchEvent(new window.Event("click", { bubbles: true })));
      expect(renderPhaseErrors).toEqual([]);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test("lets the disclosure effect schedule one refresh without aborting an overlapping request", async () => {
    let activeController: AbortController | null = null;
    let loadCount = 0;
    let abortedRequestCount = 0;
    let latestLoad = Promise.resolve();
    const load = () => {
      const operation = (async () => {
        activeController?.abort();
        const controller = new AbortController();
        activeController = controller;
        loadCount += 1;
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 0);
            controller.signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new DOMException("Sidebar request superseded", "AbortError"));
              },
              { once: true },
            );
          });
        } catch (error) {
          if (error instanceof DOMException && error.name === "AbortError") {
            abortedRequestCount += 1;
            return;
          }
          throw error;
        } finally {
          if (activeController === controller) activeController = null;
        }
      })();
      latestLoad = operation;
      return operation;
    };

    useBillingStore.setState({ status: null, isLoading: false, error: null });
    useProjectFavoritesStore.setState({ reconcileVisibleProjects: async () => {} });
    useSidebarNavigationStore.setState({
      load,
      projects: [
        {
          id: "33333333-3333-4333-8333-333333333333",
          name: "Personal project",
          isFavorite: false,
          canRename: true,
          activityAt: "2026-07-27T12:00:00.000Z",
          hasRunningActivity: false,
          chats: [],
          chatsNextCursor: null,
          chatsHasMore: false,
        },
      ],
    });
    const rootElement = installDom();
    root = createRoot(rootElement);
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <SidebarProvider>
            <MiraSidebar
              user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
              onOpenRecents={() => {}}
              onOpenProjects={() => {}}
              onCreateProject={() => {}}
              onOpenSkills={() => {}}
              onOpenTools={() => {}}
              onOpenScheduled={() => {}}
              onSelectProject={() => {}}
              onSelectTask={() => {}}
              onNewTask={() => {}}
            />
          </SidebarProvider>
        </MemoryRouter>,
      );
    });
    await act(async () => {
      await latestLoad;
    });

    const loadCountBeforeDisclosure = loadCount;
    const disclosure = rootElement.querySelector<HTMLButtonElement>('[aria-label="Show chats in Personal project"]');
    if (!disclosure) throw new Error("missing disclosure");
    await act(async () => {
      disclosure.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    await act(async () => latestLoad);

    expect(loadCount - loadCountBeforeDisclosure).toBe(1);
    expect(abortedRequestCount).toBe(0);
    expect(activeController).toBeNull();
  });

  test("a client project's marker sits inside the name, opens the project and opens its tooltip", async () => {
    const projectId = "44444444-4444-4444-8444-444444444444";
    const selected: string[] = [];
    useBillingStore.setState({ status: null, isLoading: false, error: null });
    useProjectFavoritesStore.setState({ reconcileVisibleProjects: async () => {} });
    useSidebarNavigationStore.setState({
      load: async () => {},
      projects: [
        {
          id: projectId,
          name: "Client project",
          isFavorite: false,
          canRename: false,
          clientName: "Acme Co",
          activityAt: "2026-07-27T12:00:00.000Z",
          hasRunningActivity: false,
          chats: [],
          chatsNextCursor: null,
          chatsHasMore: false,
        },
      ],
    });
    const rootElement = installDom();
    // Radix announces an open tooltip with a CustomEvent on the document.
    Object.assign(globalThis, { CustomEvent: (globalThis.window as unknown as typeof globalThis).CustomEvent });
    root = createRoot(rootElement);
    await act(async () => {
      root?.render(
        <MemoryRouter>
          <SidebarProvider>
            <MiraSidebar
              user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
              onOpenRecents={() => {}}
              onOpenProjects={() => {}}
              onCreateProject={() => {}}
              onOpenSkills={() => {}}
              onOpenTools={() => {}}
              onOpenScheduled={() => {}}
              onSelectProject={(id) => selected.push(id)}
              onSelectTask={() => {}}
              onNewTask={() => {}}
            />
          </SidebarProvider>
        </MemoryRouter>,
      );
    });

    // The button names the client too: its own label hides the marker's from assistive tech.
    const button = rootElement.querySelector<HTMLButtonElement>(
      '[aria-label="Open Client project, Client task · Acme Co"]',
    );
    if (!button) throw new Error("missing client project button");
    const marker = button.querySelector('[data-testid="client-task-label"]');
    if (!marker) throw new Error("missing client marker");
    // Right after the name's text, which truncates before it.
    expect(marker.previousElementSibling?.textContent).toBe("Client project");
    expect(marker.previousElementSibling?.getAttribute("class")).toContain("truncate");

    await act(async () => {
      marker.dispatchEvent(new window.Event("pointermove", { bubbles: true }));
      // The provider opens a first tooltip after its delay, on a timer.
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // Hovering opens it. The portalled content does not mount in this DOM; its text is
    // ClientTaskLabel's own test.
    expect(marker.getAttribute("data-state")).toMatch(/open/);
    expect(marker.getAttribute("aria-describedby")).toBeTruthy();

    await act(async () => {
      marker.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    expect(selected).toEqual([projectId]);
  });
});
