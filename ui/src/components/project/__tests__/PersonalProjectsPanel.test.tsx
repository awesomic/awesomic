import { afterEach, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { SidebarNavigationSearchMatch } from "../../../api/sidebar-navigation";
import { SidebarProvider } from "../../ui";
import { PersonalProjectsPanel } from "../personal-projects-panel";
import { type PersonalProjectsRailProps, PersonalSidebarView } from "../personal-sidebar-view";

// Renders the view and the panel with props only: no store is read or stubbed, so other files'
// `mock.module` stores cannot leak into it.
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
});

const noop = () => {};
const asyncNoop = async () => {};

function railProps(overrides: Partial<PersonalProjectsRailProps> = {}): PersonalProjectsRailProps {
  return {
    activeProjectId: null,
    activeTaskId: null,
    projectsActive: false,
    projectsCollapsed: false,
    setProjectsCollapsed: noop,
    query: "",
    searchMatches: [],
    searchLoading: false,
    searchError: null,
    searchHasMore: false,
    onSearchMore: noop,
    onClearSearch: noop,
    onSearchProject: noop,
    onSearchChat: noop,
    peopleSearchEnabled: false,
    onSearchPersonOpened: noop,
    initialLoading: false,
    showSlowLoadingCopy: false,
    error: null,
    projects: [],
    orderedProjects: [],
    expansion: { expandedProjectIds: new Set(), collapsedProjectIds: new Set() },
    archivedChatIds: new Set(),
    expandedHistoryProjectIds: [],
    readAt: {},
    favoriteProjectIds: [],
    projectPaging: {},
    hasMoreProjects: false,
    refreshing: false,
    refreshError: null,
    onOpenProjects: noop,
    onCreateProject: noop,
    onRetryInitial: noop,
    onSelectProject: noop,
    onRenameProject: asyncNoop,
    onDeleteProject: asyncNoop,
    onToggleFavorite: asyncNoop,
    onNewChat: noop,
    onNewTab: noop,
    onOpenChatInTab: noop,
    onToggleProject: noop,
    onSelectChat: noop,
    onArchiveChat: noop,
    onRenameChat: asyncNoop,
    onMarkChatUnread: noop,
    onShowMoreChats: noop,
    onShowFewerChats: noop,
    onLoadMoreProjects: noop,
    onRetryRefresh: noop,
    ...overrides,
  };
}

async function renderProjectsPanel(rail: PersonalProjectsRailProps): Promise<void> {
  root = createRoot(installDom());
  await act(async () => {
    root?.render(
      <MemoryRouter>
        <SidebarProvider>
          <PersonalSidebarView
            user={{ name: "Designer", email: "designer@example.test", avatarUrl: null }}
            query={rail.query}
            setQuery={noop}
            clearQuery={noop}
            isImpersonating={false}
            impersonatorEmail={null}
            impersonationError={null}
            stopImpersonating={asyncNoop}
            navSection="projects"
            panelBody={<PersonalProjectsPanel rail={rail} />}
            projectsRail={null}
            recentsRail={null}
            messagesRail={null}
            zone="tasks"
            zoneEnabled={false}
            zoneCounts={{ tasks: 0, messages: 0, messagesDot: 0 }}
            onSelectZone={noop}
            recentsActive={false}
            projectsActive={rail.projectsActive}
            newTaskActive={false}
            skillsActive={false}
            toolsActive={false}
            feedbackActive={false}
            scheduledActive={false}
            trendsActive={false}
            adminActive={false}
            isAdmin={false}
            showBillingStatus={false}
            homeActive={false}
            onOpenHome={noop}
            onNewTask={noop}
            onOpenRecents={noop}
            onOpenSkills={noop}
            onOpenScheduled={noop}
            onInternalNavigation={noop}
          />
        </SidebarProvider>
      </MemoryRouter>,
    );
  });
}

function button(label: string): HTMLElement {
  const found = [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === label);
  if (!found) throw new Error(`missing ${label}`);
  return found as HTMLElement;
}

const labels = () => [...document.querySelectorAll("button, a")].map((node) => node.textContent?.trim());

test("the Projects panel is titled Projects and searches projects and chats", async () => {
  await renderProjectsPanel(railProps());
  expect(document.querySelector("[data-nav-panel-title]")?.textContent).toBe("Projects");
  expect(document.querySelector("[data-sidebar-search] input")?.getAttribute("placeholder")).toBe(
    "Search projects and chats",
  );
  expect(labels()).not.toContain("My tasks");
  expect(labels()).not.toContain("New task");
});

test("New project and All projects open their pages, and an empty list adds no second New project", async () => {
  const onCreateProject = mock(() => {});
  const onOpenProjects = mock(() => {});
  await renderProjectsPanel(railProps({ onCreateProject, onOpenProjects }));
  expect(document.body.textContent).toContain("No projects here yet");
  const newProjectButtons = [...document.querySelectorAll("button")].filter(
    (node) => node.textContent?.trim() === "New project",
  );
  expect(newProjectButtons).toHaveLength(1);
  expect(labels()).not.toContain("New task");
  await act(async () => (newProjectButtons[0] as HTMLElement).click());
  await act(async () => button("All projects").click());
  expect(onCreateProject).toHaveBeenCalledTimes(1);
  expect(onOpenProjects).toHaveBeenCalledTimes(1);
});

test("while the reader types, the panel lists the search results instead of the projects", async () => {
  const match: SidebarNavigationSearchMatch = {
    kind: "chat",
    id: "11111111-1111-4111-8111-111111111111",
    projectId: "22222222-2222-4222-8222-222222222222",
    label: "Landing page copy",
    activityAt: "2026-11-05T10:00:00.000Z",
  };
  const onSearchChat = mock(() => {});
  await renderProjectsPanel(railProps({ query: "landing", searchMatches: [match], onSearchChat }));
  expect(document.body.textContent).not.toContain("No projects here yet");
  await act(async () => button("Landing page copy").click());
  expect(onSearchChat).toHaveBeenCalledWith(match);
});
