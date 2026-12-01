import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import type { Project } from "../../../api/projects";
import { STORAGE_KEYS } from "../../../lib/storage-keys";
import type { Task } from "../../../stores/task-store";
import { SidebarProvider } from "../../ui";

const storage = new Map<string, string>();

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => {
    storage.set(key, value);
  },
  removeItem: (key: string) => {
    storage.delete(key);
  },
  clear: () => {
    storage.clear();
  },
  key: (index: number) => [...storage.keys()][index] ?? null,
  get length() {
    return storage.size;
  },
} as Storage;
(globalThis as unknown as { sessionStorage: Storage }).sessionStorage = globalThis.localStorage;

const { useAuthStore } = await import("../../../stores/auth-store");
const { useBillingStore } = await import("../../../stores/billing-store");
const { useInboxReadStore } = await import("../../../stores/inbox-read-store");
const { useProjectFavoritesStore } = await import("../../../stores/project-favorites-store");
const { useSidebarNavigationStore } = await import("../../../stores/sidebar-navigation-store");
const { useTaskStore } = await import("../../../stores/task-store");
const { useTabsStore } = await import("../../../stores/tabs-store");
const { useProjectStore } = await import("../../../stores/project-store");
const { projectPreviewTab } = await import("../PersonalMiraSidebar");
const { MiraSidebar } = await import("../MiraSidebar");
const { usePersonalSidebarController } = await import("../use-personal-sidebar-controller");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const originalReconcileVisibleProjects = useProjectFavoritesStore.getState().reconcileVisibleProjects;
const originalMarkRead = useInboxReadStore.getState().markRead;
const originalSidebarLoad = useSidebarNavigationStore.getState().load;
const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
let mountedRoot: Root | null = null;

function project(id: string, index: number): Project {
  return {
    id,
    name: `Project ${index}`,
    slug: `project-${index}`,
    description: null,
    visibility: "team",
    kind: index === 1 ? "inbox" : "standard",
    status: "active",
    coverImagePath: null,
    teamId: "team-1",
    createdBy: "user-1",
    createdAt: `2026-05-${String(index).padStart(2, "0")}T10:00:00Z`,
    updatedAt: `2026-05-${String(index).padStart(2, "0")}T10:00:00Z`,
    archivedAt: null,
    isFavorite: false,
  };
}

function task(id: string, projectId: string, activityAt: string): Task {
  return {
    id,
    title: "Active chat",
    brief: "Active chat",
    runId: null,
    artifactRunId: null,
    status: "completed",
    createdAt: activityAt,
    lastActivityAt: activityAt,
    artifactPhase: null,
    commentRunId: null,
    creatorName: "Designer",
    createdBy: "user-1",
    participants: [],
    hasVariations: false,
    hasMultiPage: false,
    latestRunParentId: null,
    projectId,
  };
}

function sidebarProjects(projects: readonly Project[], tasks: readonly Task[]) {
  return projects.map((entry) => ({
    id: entry.id,
    name: entry.name,
    isFavorite: false,
    canRename: entry.kind !== "inbox",
    activityAt: entry.updatedAt,
    hasRunningActivity: tasks.some((item) => item.projectId === entry.id && item.status === "running"),
    chats: tasks
      .filter((item) => item.projectId === entry.id)
      .map((item) => ({
        id: item.id,
        projectId: entry.id,
        title: item.title,
        status: item.status,
        activityAt: item.lastActivityAt ?? item.createdAt,
        provider: item.status === "running" ? "codex" : null,
        sessionStatus: item.status === "running" ? "running" : null,
        participants: item.participants,
      })),
    chatsNextCursor: null,
    chatsHasMore: false,
  }));
}

function renderSidebar(
  overrides: {
    projects?: Project[];
    tasks?: Task[];
    activeProjectId?: string | null;
    activeTaskId?: string | null;
    hasMoreProjects?: boolean;
  } = {},
) {
  const projects = overrides.projects ?? [project("project-1", 1)];
  const tasks = overrides.tasks ?? [];
  useSidebarNavigationStore.setState({
    projects: sidebarProjects(projects, tasks),
    activeProjectId: overrides.activeProjectId ?? null,
    hasMoreProjects: overrides.hasMoreProjects ?? false,
  });
  useTaskStore.setState({ tasks });
  return renderToString(
    <MemoryRouter>
      <SidebarProvider>
        <MiraSidebar
          user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
          activeProjectId={overrides.activeProjectId}
          activeTaskId={overrides.activeTaskId}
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
}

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
  Object.defineProperty(window.document, "visibilityState", { configurable: true, value: "visible" });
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
  const rootElement = window.document.getElementById("root");
  if (!rootElement) throw new Error("missing root");
  return rootElement as unknown as HTMLElement;
}

function renderSidebarClient(
  overrides: {
    projects?: Project[];
    tasks?: Task[];
    activeProjectId?: string | null;
    activeTaskId?: string | null;
    hasMoreProjects?: boolean;
    onNewTask?: (projectId?: string) => void;
    onOpenProjects?: () => void;
    onCreateProject?: () => void;
    visibilityState?: "hidden" | "visible";
    defaultOpen?: boolean;
  } = {},
) {
  useBillingStore.setState({ status: null, isLoading: false, error: "not loaded in test" });
  const rootElement = installDom();
  if (overrides.visibilityState) {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: overrides.visibilityState });
  }
  mountedRoot = createRoot(rootElement);
  const projects = overrides.projects ?? [project("project-1", 1)];
  const tasks = overrides.tasks ?? [];
  useSidebarNavigationStore.setState({
    projects: sidebarProjects(projects, tasks),
    activeProjectId: overrides.activeProjectId ?? null,
    hasMoreProjects: overrides.hasMoreProjects ?? false,
  });
  useTaskStore.setState({ tasks });
  try {
    act(() => {
      mountedRoot?.render(
        <MemoryRouter>
          <SidebarProvider defaultOpen={overrides.defaultOpen ?? true}>
            <MiraSidebar
              user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
              activeProjectId={overrides.activeProjectId}
              activeTaskId={overrides.activeTaskId}
              onOpenRecents={() => {}}
              onOpenProjects={overrides.onOpenProjects ?? (() => {})}
              onCreateProject={overrides.onCreateProject ?? (() => {})}
              onOpenSkills={() => {}}
              onOpenTools={() => {}}
              onOpenScheduled={() => {}}
              onSelectProject={() => {}}
              onSelectTask={() => {}}
              onNewTask={overrides.onNewTask ?? (() => {})}
            />
          </SidebarProvider>
        </MemoryRouter>,
      );
    });
  } catch (error) {
    if (error instanceof AggregateError) {
      throw new Error(error.errors.map((item) => (item instanceof Error ? item.stack : String(item))).join("\n"));
    }
    throw error;
  }
  return rootElement.innerHTML;
}

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  storage.clear();
  useAuthStore.setState({ user: null, token: null, isImpersonating: false, impersonator: null });
  useBillingStore.setState({ status: null, isLoading: false, error: null, pastDueDismissed: false });
  useInboxReadStore.setState({ readAt: {}, markRead: originalMarkRead });
  useProjectFavoritesStore.getState().reset();
  useProjectFavoritesStore.setState({ reconcileVisibleProjects: originalReconcileVisibleProjects });
  useSidebarNavigationStore.getState().reset();
  useSidebarNavigationStore.setState({ load: originalSidebarLoad });
  useTaskStore.setState({ tasks: [] });
  useTabsStore.setState({ tabs: [], activeTabId: null, activationSeq: 0, layout: null, focusedPaneId: null });
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
});

function suppressSidebarLoad(): void {
  useSidebarNavigationStore.setState({ load: async () => {} });
}

function renderSidebarWithWindow(runtimeWindow: object | undefined): string {
  const hadWindow = "window" in globalThis;
  const previousWindow = globalThis.window;
  if (runtimeWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    (globalThis as typeof globalThis & { window: Window }).window = runtimeWindow as Window;
  }
  try {
    return renderSidebar({ projects: [] });
  } finally {
    if (hadWindow) {
      globalThis.window = previousWindow;
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
}

describe("MiraSidebar regressions", () => {
  test("expands from the collapsed search button and focuses the chat search input", async () => {
    renderSidebarClient({ projects: [], defaultOpen: false });

    const collapsedSearch = document.querySelector<HTMLButtonElement>('button[aria-label="Search in chats"]');
    expect(collapsedSearch).not.toBeNull();
    const focusedElements: Element[] = [];
    const originalFocus = window.HTMLElement.prototype.focus;
    window.HTMLElement.prototype.focus = function focus(this: HTMLElement) {
      focusedElements.push(this);
      originalFocus.call(this);
    };

    try {
      await act(async () => {
        collapsedSearch?.dispatchEvent(new window.Event("click", { bubbles: true }));
      });

      const sidebar = document.querySelector('[data-slot="sidebar"]');
      const searchInput = document.querySelector<HTMLInputElement>('input[aria-label="Search in chats"]');
      expect(sidebar?.getAttribute("data-state")).toBe("expanded");
      expect(searchInput).not.toBeNull();
      // Focus waits for a frame and then a task. A fixed 50 ms sleep lost that race whenever
      // the runner stalled past it — the sleep and the frame came due together, and the sleep
      // won before the task behind the frame ran. Wait for the focus itself, with a deadline.
      await act(async () => {
        for (let waited = 0; waited < 2_000 && !focusedElements.includes(searchInput as Element); waited += 10) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      });
      expect(focusedElements).toContain(searchInput);
    } finally {
      window.HTMLElement.prototype.focus = originalFocus;
    }
  });

  test("restores Recents as an expandable chat subtree and uses the personal search boundary", () => {
    const html = renderSidebar({ projects: [] });
    expect(html).toContain("Recents");
    expect(html).toContain('aria-label="Search in chats"');
    expect(html).toContain("Collapse Recents");
    expect(html).toContain("No recent chats");
  });

  test("keeps the full user-menu chrome without duplicating the shell logo", () => {
    const html = renderSidebar({ projects: [] });
    // The persistent shell header owns the logo; MiraSidebar must not duplicate it.
    expect(html).not.toContain('src="/awesomic-logo.svg"');
    expect(html).toContain('aria-label="Search in chats"');
    expect(html).toContain('data-slot="dropdown-menu-trigger"');
    expect(html).toContain("designer@example.test");
  });

  test("links Documentation to the public docs index with native navigation", () => {
    const html = renderSidebar({ projects: [] });

    expect(html).toContain('<a href="/docs"');
    expect(html).toContain("Documentation");
  });

  // A plain browser's "Download" item is covered in shell/__tests__/download-apps-visibility.test.ts.
  test("hides Download in installed app shells", () => {
    expect(renderSidebarWithWindow({ todesktop: {} })).not.toContain("Download");
    expect(
      renderSidebarWithWindow({
        __AWESOMIC_SHELL__: { version: 1, plugins: [{ name: "AwesomicShell", version: 1 }] },
      }),
    ).not.toContain("Download");
  });

  test("renders the approved empty-rail copy and action", () => {
    const html = renderSidebar({ projects: [] });
    expect(html).toContain("No projects here yet");
    expect(html).toContain("Projects you own or work in will appear here.");
    expect(html).toContain("New task");
  });

  test("does not mislabel healthy project pagination as an update failure", () => {
    const html = renderSidebarClient({ hasMoreProjects: true });

    expect(html).toMatch(/Show more projects|Loading…/);
    expect(html).not.toContain('aria-label="Update failed. Retry"');
  });

  test("opens Create project from the Projects row without navigating or toggling the section", async () => {
    suppressSidebarLoad();
    let created = 0;
    let openedProjects = 0;
    renderSidebarClient({
      onCreateProject: () => {
        created += 1;
      },
      onOpenProjects: () => {
        openedProjects += 1;
      },
    });
    const create = document.querySelector<HTMLButtonElement>('button[aria-label="Create project"]');
    expect(create).not.toBeNull();
    // Always shown, like the Recents "+": no hover-only reveal.
    expect(create?.className).not.toContain("opacity-0");
    expect(document.querySelector('button[aria-label="Collapse Projects"]')).not.toBeNull();

    await act(async () => {
      create?.dispatchEvent(new window.Event("click", { bubbles: true }));
    });

    expect(created).toBe(1);
    expect(openedProjects).toBe(0);
    expect(document.querySelector('button[aria-label="Collapse Projects"]')).not.toBeNull();
  });

  test("restores the persisted top-level Projects disclosure after a remount", () => {
    storage.set(STORAGE_KEYS.projectRailSectionCollapsed, "true");

    const html = renderSidebar();

    expect(html).toContain('aria-label="Expand Projects"');
  });

  test("moves a newly favorited project first from canonical optimistic state", () => {
    useProjectFavoritesStore.setState({ reconcileVisibleProjects: async () => {} });
    renderSidebarClient({ projects: [project("project-1", 1), project("project-2", 2)] });
    act(() => useProjectFavoritesStore.setState({ favoriteProjectIds: ["project-2"] }));
    const order = [...document.querySelectorAll('button[aria-label^="Open Project"]')].map((button) =>
      button.getAttribute("aria-label"),
    );
    expect(order).toEqual(["Open Project 2", "Open Project 1"]);
  });

  test("offers double-click inline rename only for editable projects", () => {
    renderSidebarClient({ projects: [project("project-1", 1), project("project-2", 2)] });
    const readOnlyName = document.querySelector<HTMLButtonElement>('button[aria-label="Open Project 1"]');
    const editableName = document.querySelector<HTMLButtonElement>('button[aria-label="Open Project 2"]');
    expect(readOnlyName).not.toBeNull();
    expect(editableName).not.toBeNull();

    // Inline icons were consolidated into a per-row kebab actions menu.
    expect(document.querySelector('button[aria-label="Project 2 actions"]')).not.toBeNull();

    // Fire the real browser sequence: click, click, dblclick.
    const doubleClick = (el: HTMLButtonElement | null) => {
      el?.dispatchEvent(new Event("click", { bubbles: true }));
      el?.dispatchEvent(new Event("click", { bubbles: true }));
      el?.dispatchEvent(new Event("dblclick", { bubbles: true }));
    };

    // Read-only project: double-click does not open a rename field.
    act(() => doubleClick(readOnlyName));
    expect(document.querySelector('input[aria-label="Rename Project 1"]')).toBeNull();

    // Editable project: double-click on the name opens the inline rename field and it stays open.
    act(() => doubleClick(editableName));
    expect(document.querySelector('input[aria-label="Rename Project 2"]')).not.toBeNull();
  });

  test("acknowledges the exact authorized chat activity when its route is active", async () => {
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    useInboxReadStore.setState({ readAt: { [activeChat.id]: "2026-05-09T12:00:00.000Z" } });

    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });

    expect(useInboxReadStore.getState().readAt[activeChat.id]).toBe(activeChat.lastActivityAt);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  });

  test("dedupes unchanged activity across the visible sidebar and task projections", async () => {
    Date.now = () => 100_000;
    const calls: Array<{ input: RequestInfo | URL; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    suppressSidebarLoad();
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      useSidebarNavigationStore.setState({ projects: sidebarProjects([activeProject], [{ ...activeChat }]) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const receiptCalls = calls.filter((call) => String(call.input).includes(`/tasks/${activeChat.id}/read`));
    expect(receiptCalls).toHaveLength(1);
    expect(JSON.parse(String(receiptCalls[0]?.init?.body))).toEqual({ activity_at: activeChat.lastActivityAt });
  });

  test("keeps hidden-tab reconciliation local, then posts exactly once on foreground without a GET", async () => {
    const calls: Array<{ input: RequestInfo | URL; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    suppressSidebarLoad();
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
      visibilityState: "hidden",
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((call) => String(call.input).includes(`/tasks/${activeChat.id}/read`))).toHaveLength(0);
    await act(async () => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((call) => String(call.input).includes(`/tasks/${activeChat.id}/read`))).toHaveLength(1);
    // `/auth/admission` is the billing chrome's deployment-policy read, not a sidebar read. It
    // waits on the module-wide API backoff an earlier test may have tripped, so it can reach
    // whichever fetch stub is installed when that jittered permit is granted — in this test
    // in about 1 of 40 runs, on main too.
    const sidebarGets = calls.filter(
      (call) => (call.init?.method ?? "GET") === "GET" && !String(call.input).includes("/auth/admission"),
    );
    expect(sidebarGets).toHaveLength(0);
  });

  test("posts an unchanged active receipt again only after a full heartbeat cadence window", async () => {
    let nowMs = 100_000;
    Date.now = () => nowMs;
    const calls: Array<{ input: RequestInfo | URL; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    suppressSidebarLoad();
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    nowMs += 15_000;
    await act(async () => {
      useSidebarNavigationStore.setState({ projects: sidebarProjects([activeProject], [{ ...activeChat }]) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(calls.filter((call) => String(call.input).includes(`/tasks/${activeChat.id}/read`))).toHaveLength(2);
  });

  test("keeps local markRead when the fail-open receipt POST rejects", async () => {
    globalThis.fetch = (async () => Promise.reject(new Error("offline"))) as typeof fetch;
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    suppressSidebarLoad();
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useInboxReadStore.getState().readAt[activeChat.id]).toBe(activeChat.lastActivityAt);
  });

  test("posts newer activity immediately without waiting for the heartbeat interval", async () => {
    const calls: Array<{ input: RequestInfo | URL; init: RequestInit | undefined }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ input, init });
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    suppressSidebarLoad();
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });
    await act(async () => {
      useTaskStore.setState({ tasks: [task(activeChat.id, activeProject.id, "2026-05-10T12:01:00.000Z")] });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const receiptCalls = calls.filter((call) => String(call.input).includes(`/tasks/${activeChat.id}/read`));
    expect(receiptCalls).toHaveLength(2);
    expect(JSON.parse(String(receiptCalls[1]?.init?.body))).toEqual({ activity_at: "2026-05-10T12:01:00.000Z" });
  });

  test("acknowledges the newest active-chat activity across task and sidebar projections", () => {
    const activeProject = project("project-1", 1);
    const sidebarChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    const taskStoreChat = task("task-1", activeProject.id, "2026-05-12T12:00:00.000Z");
    useInboxReadStore.setState({ readAt: { [sidebarChat.id]: "2026-05-09T12:00:00.000Z" } });
    useTaskStore.setState({ tasks: [taskStoreChat] });

    renderSidebarClient({
      projects: [activeProject],
      tasks: [sidebarChat],
      activeProjectId: activeProject.id,
      activeTaskId: sidebarChat.id,
    });
    act(() => useTaskStore.setState({ tasks: [taskStoreChat] }));

    expect(useInboxReadStore.getState().readAt[sidebarChat.id]).toBe(taskStoreChat.lastActivityAt);
  });

  test("hides unread markers on the active chat without clearing other chats", () => {
    const activeProject = project("project-1", 1);
    const activeChat = { ...task("task-active", activeProject.id, "2026-05-10T12:00:00.000Z"), title: "Open chat" };
    const otherChat = { ...task("task-other", activeProject.id, "2026-05-11T12:00:00.000Z"), title: "Other chat" };
    useInboxReadStore.setState({ readAt: {}, markRead: () => {} });
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat, otherChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });
    const activeRow = document.querySelector('[aria-label="Open Open chat"]')?.closest("div[data-active]");
    const otherRow = document.querySelector('[aria-label="Open Other chat"]')?.closest("div[data-active]");

    expect(activeRow ?? null).not.toBeNull();
    expect(otherRow ?? null).not.toBeNull();
    expect(activeRow?.querySelector('[aria-label="Unread"]') ?? null).toBeNull();
    expect(otherRow?.querySelector('[aria-label="Unread"]') ?? null).not.toBeNull();
  });

  test("does not acknowledge when there is no active chat", () => {
    const existing = { existing: "2026-05-09T12:00:00.000Z" };
    useInboxReadStore.setState({ readAt: existing });

    renderSidebarClient({ activeTaskId: null });

    expect(useInboxReadStore.getState().readAt).toBe(existing);
  });

  test("does not acknowledge an active chat missing from the authorized projection", () => {
    const existing = { existing: "2026-05-09T12:00:00.000Z" };
    useInboxReadStore.setState({ readAt: existing });

    renderSidebarClient({ activeTaskId: "missing-task" });

    expect(useInboxReadStore.getState().readAt).toBe(existing);
  });

  test("advances the active chat receipt when its projected activity changes on the same route", () => {
    const activeProject = project("project-1", 1);
    const activeChat = task("task-1", activeProject.id, "2026-05-10T12:00:00.000Z");
    renderSidebarClient({
      projects: [activeProject],
      tasks: [activeChat],
      activeProjectId: activeProject.id,
      activeTaskId: activeChat.id,
    });
    expect(useInboxReadStore.getState().readAt[activeChat.id]).toBe("2026-05-10T12:00:00.000Z");

    const newerChat = task(activeChat.id, activeProject.id, "2026-05-12T12:00:00.000Z");
    act(() => {
      useSidebarNavigationStore.setState({ projects: sidebarProjects([activeProject], [newerChat]) });
    });

    expect(useInboxReadStore.getState().readAt[activeChat.id]).toBe("2026-05-12T12:00:00.000Z");
  });

  test("exposes a kebab actions menu on every project row", () => {
    renderSidebarClient({ projects: [project("project-1", 1), project("project-2", 2)] });
    expect(document.querySelector('button[aria-label="Project 1 actions"]')).not.toBeNull();
    expect(document.querySelector('button[aria-label="Project 2 actions"]')).not.toBeNull();
  });

  test("opens a project in one reusable Studio tab", () => {
    const target = projectPreviewTab({ id: "project / 2", name: "Project 2" });
    expect(target).toEqual({ kind: "preview", path: "/projects/project%20%2F%202", title: "Project 2" });

    useTabsStore.getState().openTab(target);
    useTabsStore.getState().openTab(target);

    expect(useTabsStore.getState().tabs).toHaveLength(1);
    expect(useTabsStore.getState().tabs[0]).toMatchObject(target);
  });

  test("a project row has no hover plus: New chat lives in its actions menu", () => {
    renderSidebarClient({ projects: [project("project-1", 1), project("project-2", 2)] });

    expect(document.querySelector('button[aria-label="New chat in Project 2"]')).toBeNull();
    expect(document.querySelector('button[aria-label="Project 2 actions"]')).not.toBeNull();
  });

  test("deleting the active project from the sidebar navigates to /projects and clears the deleted activeProjectId from refresh", async () => {
    const active = project("project-2", 2);
    const harness = await mountDeleteProjectHarness([active], active.id);
    globalThis.fetch = (() => Promise.resolve(new Response(null, { status: 204 }))) as unknown as typeof fetch;

    await act(async () => {
      await harness.controller().deleteProject(active.id);
    });

    expect(harness.openedProjects()).toBe(true);
    expect(harness.refreshCalls.at(-1)?.activeProjectId).toBeNull();
  });

  test("a project deleted while the user opened another one leaves them on the project they opened", async () => {
    const deleted = project("project-2", 2);
    const opened = project("project-3", 3);
    const harness = await mountDeleteProjectHarness([deleted, opened], deleted.id);
    let answerDelete!: () => void;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "DELETE"
        ? new Promise<Response>((resolve) => {
            answerDelete = () => resolve(new Response(null, { status: 204 }));
          })
        : Promise.resolve(new Response(null, { status: 204 }))) as unknown as typeof fetch;

    let deletion!: Promise<void>;
    await act(async () => {
      deletion = harness.controller().deleteProject(deleted.id);
    });
    await act(async () => harness.openProject(opened.id));
    const refreshesBeforeAnswer = harness.refreshCalls.length;
    await act(async () => {
      answerDelete();
      await deletion;
    });

    expect(harness.openedProjects()).toBe(false);
    const afterDelete = harness.refreshCalls.slice(refreshesBeforeAnswer);
    expect(afterDelete.at(-1)?.activeProjectId).toBe(opened.id);
    expect(afterDelete.at(-1)?.expandedProjectIds).not.toContain(deleted.id);
  });
});

async function mountDeleteProjectHarness(projects: Project[], initialActiveProjectId: string) {
  useProjectStore.setState({ projects, activeProjectId: initialActiveProjectId });
  useSidebarNavigationStore.setState({
    projects: sidebarProjects(projects, []),
    activeProjectId: initialActiveProjectId,
  });
  let openedProjects = false;
  const refreshCalls: Array<{ activeProjectId?: string | null; expandedProjectIds: string[] }> = [];
  useSidebarNavigationStore.setState({
    load: async (params, mode) => {
      if (mode === "refresh") {
        refreshCalls.push({
          activeProjectId: params.activeProjectId,
          expandedProjectIds: params.expandedProjectIds ?? [],
        });
      }
    },
  });

  let controller!: ReturnType<typeof usePersonalSidebarController>;
  let setActiveProjectId!: (id: string) => void;
  function Harness() {
    const [activeProjectId, setActive] = useState(initialActiveProjectId);
    setActiveProjectId = setActive;
    controller = usePersonalSidebarController({
      user: { name: "Designer", email: "designer@example.test", avatarUrl: null },
      activeProjectId,
      onOpenHome: () => {},
      onOpenRecents: () => {},
      onOpenProjects: () => {
        openedProjects = true;
      },
      onCreateProject: () => {},
      onOpenSkills: () => {},
      onOpenScheduled: () => {},
      onSelectProject: () => {},
      onSelectTask: () => {},
      onNewTask: () => {},
    });
    return null;
  }

  const rootElement = installDom();
  mountedRoot = createRoot(rootElement);
  await act(async () => {
    mountedRoot?.render(
      <MemoryRouter>
        <SidebarProvider>
          <Harness />
        </SidebarProvider>
      </MemoryRouter>,
    );
  });

  return {
    controller: () => controller,
    openProject: (id: string) => setActiveProjectId(id),
    openedProjects: () => openedProjects,
    refreshCalls,
  };
}
