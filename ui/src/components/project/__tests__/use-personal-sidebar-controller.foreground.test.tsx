import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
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

describe("personal sidebar on return to the app", () => {
  test("refreshes the chat list at once when the user comes back", async () => {
    const loads: string[] = [];
    useBillingStore.setState({ status: null, isLoading: false, error: null });
    useProjectFavoritesStore.setState({ reconcileVisibleProjects: async () => {} });
    useSidebarNavigationStore.setState({
      load: async (_args, mode) => {
        loads.push(mode ?? "initial");
      },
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
    root = createRoot(installDom());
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
    const loadsBeforeReturn = loads.length;
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });

    await act(async () => {
      visibility = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new window.Event("visibilitychange"));
    });

    expect(loads.slice(loadsBeforeReturn)).toEqual(["refresh"]);
  });
});
