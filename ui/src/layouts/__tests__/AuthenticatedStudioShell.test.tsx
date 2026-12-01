import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const shellUser = {
  id: "desktop-user",
  email: "desktop@example.test",
  name: "Desktop User",
  role: "user" as const,
  avatarUrl: null,
  teamId: null,
  teamName: null,
  teamRole: null,
};
let shellFetchTasks = mock(async () => {});
let shellProjectsEnabled = false;
let shellIsMobile = false;
let shellTasks: Array<{ id: string; title: string; brief: string }> = [];

mock.module("@/hooks/use-breakpoint", () => ({ useBreakpoint: () => ({ isMobile: shellIsMobile }) }));
mock.module("@/lib/use-projects-enabled", () => ({ useProjectsEnabled: () => shellProjectsEnabled }));
mock.module("@/lib/active-project", () => ({ useActiveProjectId: () => null }));
// The own-chat read and the New chat destination have their own tests (lib/__tests__/studio-home.test.tsx).
mock.module("@/lib/studio-home", () => ({ useStudioLanding: () => null }));
mock.module("@/lib/new-chat-destination", () => ({
  newChatNavigation: () => ["/recents", { state: { newTask: true } }],
  newChatPath: () => "/recents",
  useRecheckEmptyAccount: () => {},
}));
mock.module("@/stores/auth-store", () => ({
  useAuthStore: <T,>(selector: (state: { user: typeof shellUser }) => T) => selector({ user: shellUser }),
}));
let shellPollActive: boolean | null = null;
mock.module("@/hooks/use-desktop-task-activity-poll", () => ({
  useDesktopTaskActivityPoll: (active: boolean) => {
    shellPollActive = active;
  },
}));
mock.module("@/stores/task-store", () => ({
  claimTaskFetchSequence: () => 0,
  useTaskStore: <T,>(selector: (state: { tasks: typeof shellTasks; fetchTasks: typeof shellFetchTasks }) => T) =>
    selector({ tasks: shellTasks, fetchTasks: shellFetchTasks }),
}));
mock.module("@/stores/project-store", () => ({
  useProjectStore: <T,>(
    selector: (state: {
      setActiveProjectId: () => void;
      projects: { marketplaceProjectId?: string | null }[];
      hasFetched: boolean;
    }) => T,
  ) => selector({ setActiveProjectId: () => {}, projects: [], hasFetched: false }),
}));
mock.module("@/stores/sidebar-navigation-store", () => ({
  useSidebarNavigationStore: <T,>(selector: (state: { reset: () => void }) => T) => selector({ reset: () => {} }),
}));
mock.module("@/stores/project-favorites-store", () => ({
  useProjectFavoritesStore: <T,>(selector: (state: { reset: () => void }) => T) => selector({ reset: () => {} }),
}));
mock.module("@/components/project/MiraSidebar", () => ({
  MiraSidebar: ({
    onNewTask,
    onOpenRecents,
    onOpenFeedback,
  }: {
    onNewTask: () => void;
    onOpenRecents: () => void;
    onOpenFeedback?: () => void;
  }) => (
    <>
      <button type="button" data-testid="sidebar-new" onClick={onNewTask}>
        New
      </button>
      <button type="button" data-testid="sidebar-recents" onClick={onOpenRecents}>
        Recents
      </button>
      {onOpenFeedback && (
        <button type="button" data-testid="sidebar-forum" onClick={onOpenFeedback}>
          Forum
        </button>
      )}
    </>
  ),
}));
mock.module("@/components/shell/MobileBottomNav", () => ({
  MobileBottomNav: ({ onNewTask }: { onNewTask: () => void }) => (
    <button type="button" data-testid="mobile-new" onClick={onNewTask}>
      New
    </button>
  ),
}));
mock.module("@/components/shell/BackgroundChatNotifications", () => ({ BackgroundChatNotifications: () => null }));
mock.module("@/components/shell/NetworkReconnectBanner", () => ({ NetworkReconnectBanner: () => null }));
// Radix portals do not mount in linkedom, so the dialog frame renders inline;
// the cmdk input, list, and items inside it stay real.
const uiModule = await import("@/components/ui");
mock.module("@/components/ui", () => ({
  ...uiModule,
  CommandDialog: ({ open, children }: { open?: boolean; children?: ReactNode }) =>
    open ? <div data-testid="command-dialog">{children}</div> : null,
}));
const { AuthenticatedStudioShell } = await import("../AuthenticatedStudioShell");
const { ForumRouteGuard } = await import("../../components/shell/forum-route-guard");

function ForumRouteProbe() {
  const location = useLocation();
  return <div data-testid="current-route">{location.pathname}</div>;
}

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
// Browser APIs the palette test stubs for cmdk; restored after unmount, which
// still calls cancelAnimationFrame.
const globalsBeforeTest = {
  ResizeObserver: (globalThis as { ResizeObserver?: unknown }).ResizeObserver,
  cancelAnimationFrame: (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame,
};

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  Object.assign(globalThis, globalsBeforeTest);
  shellProjectsEnabled = false;
  shellIsMobile = false;
  shellTasks = [];
  mock.restore();
});

test("keeps task polling active in a hidden ToDesktop window only", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
  });
  Object.assign(window, { todesktop: {} });
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  shellPollActive = null;
  shellFetchTasks = mock(async () => {});
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/recents"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  shellFetchTasks.mockClear();

  // A minimized desktop window must keep polling: that is where background
  // activity still owes the user a notification.
  expect(shellPollActive).toBe(true);

  delete (window as Window & { todesktop?: unknown }).todesktop;
  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/recents"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });

  expect(shellPollActive).toBe(false);
  expect(shellFetchTasks).toHaveBeenCalledTimes(0);
});

test("does not schedule recurring task refreshes in an ordinary browser", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
  });
  shellPollActive = null;
  shellFetchTasks = mock(async () => {});
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/recents"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  shellFetchTasks.mockClear();

  expect(shellPollActive).toBe(false);
  expect(shellFetchTasks).toHaveBeenCalledTimes(0);
});

test("hides Forum navigation in every shell while Forum is hidden", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  shellProjectsEnabled = true;
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  Object.assign(window, {
    __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
  });
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={["/projects"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    ),
  );
  expect(document.querySelector('[data-testid="sidebar-forum"]')).toBeNull();

  delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
  await act(async () =>
    root?.render(
      <MemoryRouter initialEntries={["/projects"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    ),
  );
  expect(document.querySelector('[data-testid="sidebar-forum"]')).toBeNull();
});

test("redirects direct Forum and legacy feedback URLs only in the iPhone shell", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  for (const native of [false, true]) {
    if (native) {
      Object.assign(window, {
        __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      });
    } else {
      delete (window as Window & { __AWESOMIC_SHELL__?: unknown }).__AWESOMIC_SHELL__;
    }

    for (const path of ["/forum", "/forum/example-post", "/feedback"]) {
      await act(async () =>
        root?.render(
          <MemoryRouter key={`${native}-${path}`} initialEntries={[path]}>
            <Routes>
              <Route path="/board" element={<ForumRouteProbe />} />
              <Route
                path="/forum"
                element={
                  <ForumRouteGuard>
                    <ForumRouteProbe />
                  </ForumRouteGuard>
                }
              />
              <Route
                path="/forum/:postId"
                element={
                  <ForumRouteGuard>
                    <ForumRouteProbe />
                  </ForumRouteGuard>
                }
              />
              <Route path="/feedback" element={<ForumRouteGuard legacyFeedback />} />
            </Routes>
          </MemoryRouter>,
        ),
      );
      const expected = native ? "/board" : path === "/feedback" ? "/forum" : path;
      expect(container.querySelector('[data-testid="current-route"]')?.textContent).toBe(expected);
    }
  }
});

test("keeps shared bottom navigation mounted on Recents and other routes", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  shellProjectsEnabled = true;
  shellFetchTasks = mock(async () => {});
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  for (const mobile of [true, false]) {
    shellIsMobile = mobile;
    for (const path of ["/recents", "/projects", "/tasks/task-1", "/explore"]) {
      await act(async () => {
        root?.render(
          <MemoryRouter key={`${mobile}-${path}`} initialEntries={[path]}>
            <AuthenticatedStudioShell />
          </MemoryRouter>,
        );
      });
      // The child is mocked; this verifies the shell's route ownership, while
      // phone visibility and geometry need the real browser check.
      expect(document.querySelector('[data-testid="mobile-new"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="sidebar-new"]') !== null).toBe(true);
    }
  }
});

test("the content area clears the side safe areas once, in the same element in every shell", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  shellProjectsEnabled = true;
  shellFetchTasks = mock(async () => {});
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  const seen: Element[] = [];
  for (const mobile of [false, true]) {
    shellIsMobile = mobile;
    await act(async () => {
      root?.render(
        <MemoryRouter initialEntries={["/tasks/task-1"]}>
          <AuthenticatedStudioShell />
        </MemoryRouter>,
      );
    });
    const content = document.querySelector("[data-shell-content]");
    if (!content) throw new Error("missing shell content");
    // The frame pads for the insets on a phone running the tablet layout…
    const frame = content.parentElement?.getAttribute("class") ?? "";
    expect(frame).toContain("tablet-compact:pl-[var(--app-inset-left)]");
    expect(frame).toContain("tablet-compact:pr-[var(--app-inset-right)]");
    // …and the pages inside see none, so they never pad for them a second time.
    const reset = content.getAttribute("class") ?? "";
    expect(reset).toContain("tablet-compact:[--app-inset-left:0px]");
    expect(reset).toContain("tablet-compact:[--app-inset-right:0px]");
    seen.push(content);
  }
  // A fold swaps the shell around the page, not the page's parent.
  expect(seen[0]).toBe(seen[1]);
});

test("opening Recents from the sidebar navigates without re-reading the chat list, on desktop and mobile", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
  });
  shellProjectsEnabled = true;
  shellTasks = [{ id: "task-1", title: "Existing task", brief: "" }];
  shellFetchTasks = mock(async () => {});
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  // The sidebar remains an entry point on phones alongside the shared bottom navigation.
  for (const mobile of [true, false]) {
    shellIsMobile = mobile;
    await act(async () => {
      root?.render(
        <MemoryRouter key={String(mobile)} initialEntries={["/projects"]}>
          <AuthenticatedStudioShell />
          <ForumRouteProbe />
        </MemoryRouter>,
      );
      await Promise.resolve();
    });
    shellFetchTasks.mockClear();

    const button = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-recents"]');
    if (!button) throw new Error("missing sidebar Recents control");
    await act(async () => {
      button.click();
      await Promise.resolve();
    });
    // Recents pages the list itself; the shell cache refreshed on mount.
    expect(shellFetchTasks).toHaveBeenCalledTimes(0);
    expect(document.querySelector('[data-testid="current-route"]')?.textContent).toBe("/recents");
    expect(document.querySelector('[data-testid="mobile-new"]')).not.toBeNull();

    // New chat opens Recents, so it keeps the route; the same bottom navigation stays mounted.
    const newButton = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-new"]');
    if (!newButton) throw new Error("missing sidebar New control");
    await act(async () => {
      newButton.click();
      await Promise.resolve();
    });
    expect(document.querySelector('[data-testid="current-route"]')?.textContent).toBe("/recents");
    expect(document.querySelector('[data-testid="mobile-new"]')).not.toBeNull();
  }
});

test("opening New from desktop or mobile navigation does not re-read the chat list", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    navigator: window.navigator,
  });
  shellProjectsEnabled = true;
  shellTasks = [{ id: "task-1", title: "Existing task", brief: "" }];
  shellFetchTasks = mock(async () => {});
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/projects"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    );
    await Promise.resolve();
  });
  shellFetchTasks.mockClear();

  const sidebarButton = document.querySelector<HTMLButtonElement>('[data-testid="sidebar-new"]');
  const mobileButton = document.querySelector<HTMLButtonElement>('[data-testid="mobile-new"]');
  if (!sidebarButton || !mobileButton) throw new Error("missing New navigation controls");

  await act(async () => {
    sidebarButton.click();
    await Promise.resolve();
  });
  await act(async () => {
    mobileButton.click();
    await Promise.resolve();
  });
  expect(shellFetchTasks).toHaveBeenCalledTimes(0);
});

test("Cmd+K opens the command palette with its search box and navigation", async () => {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, navigator: window.navigator });
  shellProjectsEnabled = true;
  shellTasks = [{ id: "task-1", title: "Existing task", brief: "" }];
  // cmdk measures its list and reads focus; linkedom provides neither.
  Object.assign(globalThis, {
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    cancelAnimationFrame: () => {},
  });
  Object.defineProperty(document, "activeElement", { configurable: true, get: () => document.body });
  window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  root = createRoot(container as unknown as HTMLElement);

  await act(async () => {
    root?.render(
      <MemoryRouter initialEntries={["/projects"]}>
        <AuthenticatedStudioShell />
      </MemoryRouter>,
    );
  });

  // The palette's input and list read their state from a cmdk root; without
  // one, pressing Cmd+K threw and took the whole page down.
  await act(async () => {
    // linkedom has no KeyboardEvent; the shell only reads key and metaKey.
    window.dispatchEvent(Object.assign(new window.Event("keydown"), { key: "k", metaKey: true }));
  });

  expect(document.querySelector("[cmdk-root]")).not.toBeNull();
  expect(document.querySelector("[cmdk-input]")).not.toBeNull();
  const labels = Array.from(document.querySelectorAll("[cmdk-item]")).map((item) => item.textContent);
  expect(labels).toContain("Recents");
  expect(labels).toContain("Existing task");
});
