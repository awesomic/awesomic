/**
 * The project page on a phone vs. desktop:
 *
 * 1. The desktop header must not mount at all on a phone — it holds the same
 *    `headerActions` element as MobileSurfaceHeader, and its popovers portal
 *    out of any CSS-hidden ancestor, so a hidden second copy would mount
 *    duplicate PopoverContent sharing one controlled open state and aria ids.
 * 2. "New chat" in the mobile nav row carries no emphasis of its own: every
 *    control in the row is the same 44px square, so the row's rhythm does not
 *    depend on how many buttons the page has.
 * 3. Mobile tab switches replace the history entry instead of pushing one, so
 *    the back arrow leaves the project rather than stepping through tabs.
 * 4. The mobile chat list always reserves room for the fixed tab bar — the
 *    taller composer reserve when the viewer can start a chat, the bar-only
 *    reserve when read-only (a read-only list once lost its bottom padding
 *    entirely and hid the last row under the bar).
 * 5. A warm cached project and chat stay visible while one background refresh
 *    of each store is requested.
 * 7. The desktop header is New chat · Share · More (`ProjectHeaderActions`), fed by the page; the
 *    vertical view rail is gone, and the breadcrumb names the open view.
 * 6. Servers are no longer sold: the Server view and tab exist only for a project
 *    that already has a server (shown read-only, with Cancel); without one,
 *    `/projects/:id/server` lands on the project.
 */

import { describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act, createElement, Fragment, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

let mobileViewport = true;
let hasServer: boolean | null = null;
let projectFetches = 0;
let taskFetches = 0;
let skillsPanelProps: { projectId?: string | null; taskId?: string | null } | null = null;

const passthrough = ({ children }: { children?: ReactNode }) => createElement(Fragment, null, children);
const nothing = () => null;
const button = ({
  children,
  onClick,
  "aria-label": ariaLabel,
}: {
  children?: ReactNode;
  onClick?: () => void;
  "aria-label"?: string;
}) => createElement("button", { type: "button", onClick, "aria-label": ariaLabel }, children);
const makeStoreHook =
  <S,>(state: S) =>
  <T,>(selector: (s: S) => T): T =>
    selector(state);

mock.module("@/api/tasks", () => ({ createTask: async () => ({ id: "task-new" }) }));
// Where New chat opens is covered by lib/__tests__/studio-home.test.tsx.
mock.module("@/lib/new-chat-destination", () => ({
  newChatNavigation: () => ["/recents", { state: { newTask: true } }],
}));
mock.module("@/components/agent-tools/ProjectCapabilitiesMenu", () => ({ ProjectCapabilitiesMenu: nothing }));
mock.module("@/components/canvas/ProjectCanvas", () => ({ ProjectCanvas: nothing }));
mock.module("@/components/files/FilesStatusBar", () => ({ FilesStatusBar: nothing }));
mock.module("@/components/files/FilesWorkspace", () => ({ FilesWorkspace: nothing }));
mock.module("@/hooks/use-project-files-live-refresh", () => ({ useProjectFilesLiveRefresh: () => {} }));
mock.module("@/components/skills/ChatSkillsPanel", () => ({
  ChatSkillsPanel: (props: { projectId?: string | null; taskId?: string | null }) => {
    skillsPanelProps = props;
    return createElement("div", { "data-skills-panel": String(props.projectId) });
  },
}));
mock.module("@/components/project/editable-breadcrumb-name", () => ({
  EditableBreadcrumbName: ({ value }: { value: string }) => createElement("span", null, value),
}));
mock.module("@/components/project/files-mirror-notices", () => ({ IncompleteFilesMirrorBanner: nothing }));
mock.module("@/components/project/generated-file-tree", () => ({
  buildFilesBreadcrumbs: () => [],
  resolveFilesLocation: (location: unknown) => location,
}));
mock.module("@/components/project/floating-new-chat-composer", () => ({ FloatingNewChatComposer: nothing }));
mock.module("@/components/prompt/chat-composer-style-scope", () => ({ ChatComposerStyleScope: passthrough }));
let headerActionsProps: Record<string, unknown> | null = null;
mock.module("@/components/project/ProjectHeaderActions", () => ({
  ProjectHeaderActions: (props: {
    mode: string;
    showServer: boolean;
    canCreateChat: boolean;
    onRename?: () => void;
    onNewChat: () => void;
    onModeChange: (mode: string) => void;
    onPublish: () => void;
  }) => {
    headerActionsProps = props;
    return createElement(
      "div",
      {
        "data-header-actions": "",
        "data-mode": props.mode,
        "data-show-server": String(props.showServer),
        "data-can-create": String(props.canCreateChat),
        "data-can-rename": String(Boolean(props.onRename)),
      },
      createElement("button", { type: "button", "aria-label": "go-files", onClick: () => props.onModeChange("files") }),
      createElement("button", { type: "button", "aria-label": "go-chats", onClick: () => props.onModeChange("chats") }),
      createElement("button", { type: "button", "aria-label": "publish", onClick: props.onPublish }),
      createElement("button", { type: "button", "aria-label": "new-chat", onClick: props.onNewChat }),
    );
  },
}));
mock.module("@/components/project/ProjectActivityFeed", () => ({ ProjectActivityFeed: nothing }));
mock.module("@/components/project/ProjectChatsList", () => ({ ProjectChatsList: nothing }));
mock.module("@/components/project/ProjectFilesPanel", () => ({ ProjectFilesPanel: nothing }));
mock.module("@/components/project/ProjectSharePanel", () => ({ ProjectSharePanel: nothing }));
mock.module("@/components/project/projects-mobile/MobileProjectChatsList", () => ({
  MobileProjectChatsList: ({ tasks }: { tasks: unknown[] }) =>
    createElement("div", { "data-cached-project-chats": tasks.length }),
}));
mock.module("@/components/project/recents-mobile/MobileRenameChatSheet", () => ({ MobileRenameChatSheet: nothing }));
mock.module("@/components/project/recents-mobile/use-mobile-chat-row-actions", () => ({
  useMobileChatRowActions: () => ({
    archiveChat: () => {},
    toggleRead: () => {},
    renameChat: () => {},
    readOnOpen: () => {},
  }),
}));
mock.module("@/components/project/recents-mobile/use-mobile-viewport", () => ({
  useMobileViewport: () => mobileViewport,
}));
mock.module("@/hooks/use-mobile-keyboard", () => ({
  useMobileKeyboardOpen: () => false,
  useMobileKeyboardTransform: () => false,
}));
const dockMod = await import("../../components/prompt/composer-mobile/use-mobile-composer-dock");
mock.module("@/components/prompt/composer-mobile/use-mobile-composer-dock", () => dockMod);
mock.module("@/components/shell/nav-mobile/MobileActionDrawer", () => ({
  MobileActionDrawer: ({ title, trigger, children }: { title: string; trigger: ReactNode; children?: ReactNode }) =>
    createElement("div", { "data-mobile-action-drawer": title }, trigger, children),
}));
mock.module("@/components/shell/nav-mobile/MobileSurfaceHeader", () => ({
  MobileSurfaceHeader: ({
    actions,
    onBack,
    backLabel,
  }: {
    actions?: ReactNode;
    onBack: () => void;
    backLabel: string;
  }) =>
    createElement(
      "div",
      { "data-mobile-header": "" },
      createElement("button", { type: "button", "aria-label": backLabel, onClick: onBack }),
      actions,
    ),
}));
mock.module("@/components/ui", () => ({
  Alert: passthrough,
  AlertDescription: passthrough,
  AlertTitle: passthrough,
  Breadcrumb: passthrough,
  BreadcrumbItem: passthrough,
  BreadcrumbLink: passthrough,
  BreadcrumbList: passthrough,
  BreadcrumbPage: passthrough,
  BreadcrumbSeparator: nothing,
  Button: button,
  Empty: passthrough,
  EmptyContent: passthrough,
  EmptyDescription: passthrough,
  EmptyHeader: passthrough,
  EmptyMedia: passthrough,
  EmptyTitle: passthrough,
  Popover: ({ children }: { children?: ReactNode }) => createElement("div", { "data-popover": "" }, children),
  PopoverContent: ({ children }: { children?: ReactNode }) =>
    createElement("div", { "data-popover-content": "" }, children),
  PopoverTrigger: passthrough,
  Skeleton: nothing,
  Tabs: passthrough,
  TabsList: passthrough,
  TabsTrigger: button,
  Tooltip: passthrough,
  TooltipContent: nothing,
  TooltipTrigger: passthrough,
}));
mock.module("@/hooks/use-mobile-edge-swipe-back", () => ({
  useMobileEdgeSwipeBack: ({ onBack }: { onBack: () => void }) => onBack,
}));
mock.module("@/hooks/useProjectWorkspace", () => ({
  useProjectWorkspace: () => ({
    files: [],
    filesSettledProjectId: null,
    filesError: null,
    foldersError: null,
    catalogReady: false,
    refreshFiles: async () => {},
    refreshCatalog: async () => {},
    activity: [],
    collaborators: [],
    teamMembers: [],
    shareUrl: "",
    collaborationBusy: false,
    handleCopyShareLink: () => {},
    handleChangeVisibility: () => {},
    handleChangeDefaultAccess: () => {},
    handleAddCollaborator: () => {},
    handleUpdateCollaborator: () => {},
    handleDeleteCollaborator: () => {},
    handleUploadFiles: () => {},
    handleAddFolder: () => {},
    handleAddFile: () => {},
    fileUploadManager: {},
  }),
}));
// The tab strip's route sync, icon and launcher read the Apps address through this module too.
mock.module("@/lib/agent-tools-routes", () => ({
  buildAgentToolsPath: () => "/apps",
  readAgentToolsAppsPath: () => null,
  projectAppsTitle: (name: string | null | undefined) => (name?.trim() ? `${name.trim()} Apps` : "Apps"),
}));
mock.module("@/lib/agent-v2-route-state", () => ({
  AGENT_V2_SESSION_PARAM: "session",
  buildAgentV2RouteSearchParams: () => new URLSearchParams(),
  // `use-tab-owned-navigate` and `chat-view-tabs` read the route state
  // through this module, so the stub has to answer with the shape they
  // expect — a stub missing one export breaks the whole import graph.
  isExpandablePanelMode: (mode: string) => mode !== "chat" && mode !== "canvas" && mode !== "chats",
  readAgentV2RouteState: () => ({
    mode: "chat",
    layout: "split",
    filePath: null,
    videoProjectId: null,
    videoShotId: null,
    videoNodeType: null,
    videoAssetId: null,
  }),
}));
mock.module("@/lib/last-project", () => ({ rememberLastProject: () => {} }));
mock.module("@/pages/ProjectSitesPage", () => ({ ProjectSettingsContent: nothing }));
mock.module("sonner", () => ({ toast: { error: () => {} } }));

mock.module("@/stores/auth-store", () => ({
  useAuthStore: makeStoreHook({ user: { teamName: "Team" } }),
}));
mock.module("@/stores/files-nav-store", () => ({
  useFilesNavStore: makeStoreHook({
    location: null,
    bindProject: () => {},
    navigateToRealFolder: () => {},
    navigateToVirtualPath: () => {},
    locationMutationPending: 0,
  }),
}));
mock.module("@/stores/files-view-store", () => ({
  useFilesViewStore: makeStoreHook({ view: "grid", setView: () => {} }),
}));
mock.module("@/stores/folders-store", () => ({
  useFoldersStore: makeStoreHook({ byProject: {}, loadingByProject: {}, fetchFolders: () => {} }),
}));
let canEdit = true;
const cachedTaskRows = [
  {
    id: "task-cached",
    title: "Cached chat",
    brief: "Cached chat",
    projectId: "p1",
    createdAt: "2026-08-30T00:00:00.000Z",
    lastActivityAt: null,
    status: "completed",
    participants: [],
  },
];
let taskRows = cachedTaskRows;
mock.module("@/stores/project-store", () => ({
  useProjectStore: <T,>(selector: (s: unknown) => T): T =>
    selector({
      projects: [
        {
          id: "p1",
          name: "Phone project",
          kind: "regular",
          currentUserCanEdit: canEdit,
          workspaceModelEnabled: false,
        },
      ],
      fetchProjects: () => {
        projectFetches += 1;
        return new Promise<void>(() => {});
      },
      setActiveProjectId: () => {},
      updateProject: () => {},
    }),
}));
mock.module("@/stores/task-store", () => ({
  useTaskStore: <T,>(selector: (s: unknown) => T): T =>
    selector({
      tasks: taskRows,
      loading: false,
      fetchProjectTasks: () => {
        taskFetches += 1;
        return new Promise<void>(() => {});
      },
    }),
}));

// The page reads its project and chats through these hooks (covered in hooks/__tests__).
mock.module("@/hooks/use-project-by-id", () => ({
  useProjectById: (projectId: string | null) =>
    projectId === "p1"
      ? {
          id: "p1",
          name: "Phone project",
          kind: "regular",
          currentUserCanEdit: canEdit,
          workspaceModelEnabled: false,
        }
      : null,
}));
mock.module("@/hooks/use-project-chats", () => ({
  useProjectChats: (projectId: string | null) => ({
    tasks: taskRows.filter((task) => task.projectId === projectId),
    settled: true,
  }),
}));

// bun test can't resolve the `@/` alias for unmocked modules; register the
// real modules the page and the real nav row pull in under their alias names.
const cnMod = await import("../../components/ui/cn");
mock.module("@/components/ui/cn", () => cnMod);
const viewModeMod = await import("../../lib/project-view-mode");
mock.module("@/lib/project-view-mode", () => viewModeMod);
const navRowMod = await import("../../components/shell/nav-mobile/MobileSurfaceNavRow");
mock.module("@/components/shell/nav-mobile/MobileSurfaceNavRow", () => navRowMod);

const { ProjectCanvasPage } = await import("../ProjectCanvasPage");
const { MemoryRouter, Route, Routes, useLocation, useNavigationType } = await import("react-router-dom");

function NavProbe() {
  const location = useLocation();
  const navigationType = useNavigationType();
  return createElement("div", { "data-nav-probe": "", "data-nav-type": navigationType }, location.pathname);
}

async function renderPage(path = "/projects/p1") {
  projectFetches = 0;
  taskFetches = 0;
  const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>');
  const installed = { document, window, HTMLElement: window.HTMLElement, Event: window.Event } as const;
  const saved = Object.fromEntries(
    [...Object.keys(installed), "IS_REACT_ACT_ENVIRONMENT"].map((key) => [
      key,
      (globalThis as Record<string, unknown>)[key],
    ]),
  );
  Object.assign(globalThis, installed, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.getElementById("root") as unknown as HTMLElement;
  const root = createRoot(container);
  await act(async () => {
    root.render(
      createElement(
        MemoryRouter,
        { initialEntries: [path] },
        createElement(
          Routes,
          null,
          createElement(Route, {
            path: "/projects/:id/*",
            element: createElement(Fragment, null, createElement(ProjectCanvasPage), createElement(NavProbe)),
          }),
        ),
      ),
    );
  });
  return {
    container,
    window,
    cleanup: async () => {
      await act(async () => root.unmount());
      Object.assign(globalThis, saved);
    },
  };
}

describe("ProjectCanvasPage on a phone", () => {
  test("mounts the header actions exactly once — the desktop header is absent", async () => {
    mobileViewport = true;
    const { container, cleanup } = await renderPage();
    try {
      expect(container.querySelectorAll('[aria-label="History"]').length).toBe(1);
      expect(container.querySelectorAll('[aria-label="Sharing"]').length).toBe(1);
      expect(container.querySelectorAll("[data-mobile-action-drawer]").length).toBe(2);
      expect(container.querySelector("[data-popover-content]")).toBeNull();
      expect(container.querySelector("header")).toBeNull();
      expect(container.querySelector('[aria-label="Project navigation"]')).toBeNull();
    } finally {
      await cleanup();
    }
  });

  test("keeps warm cached chats visible while requesting one background refresh", async () => {
    mobileViewport = true;
    const { container, cleanup } = await renderPage();
    try {
      expect(container.querySelector("[data-cached-project-chats]")?.getAttribute("data-cached-project-chats")).toBe(
        "1",
      );
      expect(projectFetches).toBe(1);
      expect(taskFetches).toBe(1);
    } finally {
      await cleanup();
    }
  });

  test("gives the nav row's New chat the same weight as every other control", async () => {
    mobileViewport = true;
    const { container, cleanup } = await renderPage();
    try {
      const newChat = container.querySelector<HTMLElement>('nav [aria-label="New chat"]');
      expect(newChat).not.toBeNull();
      expect(newChat?.className ?? "").toContain("size-11");
      expect(newChat?.className ?? "").not.toContain("bg-foreground");
      expect(newChat?.className ?? "").not.toContain("text-background");
    } finally {
      await cleanup();
    }
  });

  test("read-only chat list still reserves room for the tab bar", async () => {
    mobileViewport = true;
    canEdit = false;
    taskRows = [{ id: "t1", title: "A chat", projectId: "p1", createdAt: "2026-08-01T00:00:00Z" }];
    const { container, cleanup } = await renderPage();
    try {
      const list = container.querySelector<HTMLElement>(".recents-mobile-gutters");
      expect(list).not.toBeNull();
      expect(list?.className ?? "").toContain("pb-[4.5rem]");
      expect(list?.className ?? "").not.toContain("pb-[13rem]");
    } finally {
      canEdit = true;
      taskRows = cachedTaskRows;
      await cleanup();
    }
  });

  test("editable chat list reserves room for the docked composer", async () => {
    mobileViewport = true;
    taskRows = [{ id: "t1", title: "A chat", projectId: "p1", createdAt: "2026-08-01T00:00:00Z" }];
    const { container, cleanup } = await renderPage();
    try {
      const list = container.querySelector<HTMLElement>(".recents-mobile-gutters");
      expect(list).not.toBeNull();
      expect(list?.className ?? "").toContain("pb-[13rem]");
    } finally {
      taskRows = cachedTaskRows;
      await cleanup();
    }
  });

  test("switches view tabs by replacing the history entry", async () => {
    mobileViewport = true;
    const { container, window, cleanup } = await renderPage();
    try {
      const filesTab = container.querySelector<HTMLElement>('nav [aria-label="Files"]');
      expect(filesTab).not.toBeNull();
      await act(async () => {
        filesTab?.dispatchEvent(new window.Event("click", { bubbles: true }));
      });
      const probe = container.querySelector<HTMLElement>("[data-nav-probe]");
      expect(probe?.textContent).toBe("/projects/p1/files");
      expect(probe?.getAttribute("data-nav-type")).toBe("REPLACE");
    } finally {
      await cleanup();
    }
  });
});

describe("ProjectCanvasPage Server view", () => {

  test("a project without a server has no Server tab, and its server link lands on the project", async () => {
    mobileViewport = true;
    hasServer = false;
    const { container, cleanup } = await renderPage("/projects/p1/server");
    try {
      expect(container.querySelector('nav [aria-label="Server"]')).toBeNull();
      expect(container.querySelector("[data-server-panel]")).toBeNull();
      expect(container.querySelector("[data-nav-probe]")?.textContent).toBe("/projects/p1");
    } finally {
      hasServer = null;
      await cleanup();
    }
  });
});

describe("ProjectCanvasPage Skills view", () => {
  test("the project's Skills view mounts the panel scoped to the project", async () => {
    mobileViewport = true;
    const { container, cleanup } = await renderPage("/projects/p1/skills");
    try {
      expect(container.querySelector("[data-skills-panel]")?.getAttribute("data-skills-panel")).toBe("p1");
      // The project scope, not the chat's: the project has no chat to carry.
      expect(skillsPanelProps?.projectId).toBe("p1");
      expect(skillsPanelProps?.taskId).toBeNull();
    } finally {
      skillsPanelProps = null;
      await cleanup();
    }
  });
});

describe("ProjectCanvasPage on desktop", () => {
  test("the header is the project's three controls, fed by the page, and the rail is gone", async () => {
    mobileViewport = false;
    hasServer = true;
    const { container, cleanup } = await renderPage();
    try {
      const actions = container.querySelector("[data-header-actions]");
      expect(container.querySelectorAll("[data-header-actions]").length).toBe(1);
      expect(actions?.getAttribute("data-mode")).toBe("chats");
      expect(actions?.getAttribute("data-show-server")).toBe("true");
      expect(actions?.getAttribute("data-can-create")).toBe("true");
      expect(actions?.getAttribute("data-can-rename")).toBe("true");
      expect(container.querySelector('[aria-label="Project navigation"]')).toBeNull();
    } finally {
      hasServer = null;
      await cleanup();
    }
  });

  test("a read-only viewer can neither start chats nor rename the project", async () => {
    mobileViewport = false;
    canEdit = false;
    const { container, cleanup } = await renderPage();
    try {
      const actions = container.querySelector("[data-header-actions]");
      expect(actions?.getAttribute("data-can-create")).toBe("false");
      expect(actions?.getAttribute("data-can-rename")).toBe("false");
    } finally {
      canEdit = true;
      await cleanup();
    }
  });

  test("the menu's views navigate to the same routes the rail did", async () => {
    mobileViewport = false;
    const { container, window, cleanup } = await renderPage();
    try {
      const click = async (label: string) => {
        await act(async () => {
          container
            .querySelector<HTMLElement>(`[aria-label="${label}"]`)
            ?.dispatchEvent(new window.Event("click", { bubbles: true }));
        });
      };
      const probe = () => container.querySelector<HTMLElement>("[data-nav-probe]");
      await click("go-files");
      expect(probe()?.textContent).toBe("/projects/p1/files");
      expect(probe()?.getAttribute("data-nav-type")).toBe("PUSH");
      expect(container.querySelector("[data-header-actions]")?.getAttribute("data-mode")).toBe("files");
      await click("go-chats");
      expect(probe()?.textContent).toBe("/projects/p1");
    } finally {
      await cleanup();
    }
  });

  test("Publish opens Settings on its Publishing tab", async () => {
    mobileViewport = false;
    const { container, window, cleanup } = await renderPage();
    try {
      await act(async () => {
        container
          .querySelector<HTMLElement>('[aria-label="publish"]')
          ?.dispatchEvent(new window.Event("click", { bubbles: true }));
      });
      expect(container.querySelector("[data-nav-probe]")?.textContent).toBe("/projects/p1/settings");
    } finally {
      await cleanup();
    }
  });

  test("mounts the desktop header once and no mobile chrome", async () => {
    mobileViewport = false;
    const { container, cleanup } = await renderPage();
    try {
      expect(container.querySelector("header")).not.toBeNull();
      expect(container.querySelectorAll("[data-header-actions]").length).toBe(1);
      expect(container.querySelector("[data-mobile-action-drawer]")).toBeNull();
      expect(container.querySelector("[data-mobile-header]")).toBeNull();
      expect(container.querySelector("nav")).toBeNull();
      expect(headerActionsProps).not.toBeNull();
    } finally {
      await cleanup();
    }
  });
});
