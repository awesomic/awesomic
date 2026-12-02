import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { projectAppsTitle, readAgentToolsAppsPath } from "@/lib/agent-tools-routes";
import { isExplorePath } from "@/lib/new-task-path";
import { readAgentV2RouteState } from "../lib/agent-v2-route-state";
import { browserTabPath, parseBrowserTabPath } from "../lib/browser-contract";
import { viewTabTitle } from "../lib/chat-view-tabs";
import { linkUrlFromSearch } from "../lib/external-link-url";
import { useProjectStore } from "../stores/project-store";
import { projectKeyForPath } from "../stores/tab-project-filter";
import { useTabTaskProjects } from "../stores/tab-task-projects";
import { type TabDescriptor, type TabTarget, useTabsStore } from "../stores/tabs-store";
import { useTaskStore } from "../stores/task-store";

export function tabNavigationDecision(locationPath: string, activePath: string | null): "navigate" | "noop" {
  return activePath !== null && activePath !== locationPath ? "navigate" : "noop";
}

const ROUTE_TITLES: Readonly<Record<string, string>> = {
  "/": "Awesomic",
  "/board": "My tasks",
  "/recents": "Recents",
  "/messages": "Chats",
  "/projects": "Projects",
  "/inbox": "Inbox",
  "/scheduled": "Scheduled",
  "/skills": "Skills",
  "/apps": "Apps",
  "/tools": "Tools",
  "/agent-tools": "Agent tools",
  "/forum": "Forum",
  "/feedback": "Feedback",
  "/trends": "Trends",
  "/explore": "Explore",
  "/submissions": "My submissions",
  "/submissions/new": "Submit a project",
  "/video-studio": "Video Studio",
  "/settings/team": "Team settings",
  "/settings/account": "Account settings",
  "/settings/agent": "Agent settings",
  "/settings/models": "Models settings",
  "/settings/billing": "Plans & pricing",
  "/settings/black-friday": "Black Friday",
  "/settings/usage": "Usage",
  "/settings/keychain": "Keychain",
  "/settings/connected": "Connected apps",
  "/settings/company": "Company profile",
  "/referrals": "Referrals",
};

function finalPathSegment(pathname: string): string {
  const segment = pathname.split("/").filter(Boolean).pop() ?? "Awesomic";
  try {
    return decodeURIComponent(segment).replaceAll("-", " ");
  } catch {
    return segment.replaceAll("-", " ");
  }
}

export function tabTargetForRoute(
  pathname: string,
  search: string,
  taskTitle: string | null = null,
  projectName: string | null = null,
  linkAlreadyOpen = false,
): TabTarget {
  const path = `${pathname}${search}`;
  if (pathname === "/link") {
    const url = linkUrlFromSearch(new URLSearchParams(search));
    return url && linkAlreadyOpen
      ? { kind: "link", path, title: new URL(url).host }
      : { kind: "preview", path, title: "Link unavailable" };
  }

  const browserTab = parseBrowserTabPath(pathname);
  if (browserTab && !search) {
    // Only the canonical address is a browser tab; the page names the tab once it knows the site.
    const canonical = browserTabPath(browserTab.projectId, browserTab.tabId);
    if (canonical === pathname) return { kind: "browser", path, title: "New tab" };
  }

  if (/^\/(tasks|agent-v2|inbox)\/[^/]+$/.test(pathname)) {
    const params = new URLSearchParams(search);
    // An expanded panel is its own tab, named after the panel rather than the chat.
    // The page's own reader decides what the params mean, so a route it would
    // refuse to render full cannot describe a full tab.
    const routeState = readAgentV2RouteState(params);
    if (routeState.layout === "full") {
      // A pane navigating itself names no chat; the task store still knows it.
      const taskId = pathname.split("/").pop() ?? "";
      const task = taskTitle ? null : useTaskStore.getState().tasks.find((item) => item.id === taskId);
      const chatTitle = taskTitle ?? (task?.title?.trim() || task?.brief?.trim() || null);
      return {
        kind: routeState.mode === "files" ? "file" : "preview",
        path,
        title: viewTabTitle(routeState, chatTitle),
      };
    }
    const view = params.get("view");
    const file = params.get("file");
    if (view === "files") return { kind: "file", path, title: "Files" };
    if ((view && view !== "chat") || (!view && file)) {
      return { kind: "preview", path, title: file?.split("/").pop() || "Preview" };
    }
    return { kind: "chat", path, title: taskTitle?.trim() || "Chat" };
  }

  const projectMatch = pathname.match(/^\/projects\/([^/]+)(?:\/(files|canvas|chats|server|settings|skills))?$/);
  if (projectMatch) {
    const section = projectMatch[2] ?? "canvas";
    if (section === "files") return { kind: "file", path, title: `${projectName?.trim() || "Project"} Files` };
    const sectionTitle = section[0]?.toUpperCase() + section.slice(1);
    return { kind: "preview", path, title: projectName?.trim() || sectionTitle || "Project" };
  }

  // Admin sections open in the shell with the two-level navigation: the section names the tab.
  const adminSection = pathname.match(/^\/admin\/([^/]+)/)?.[1];
  if (adminSection) {
    const name = adminSection.replaceAll("-", " ");
    return { kind: "preview", path, title: `Admin · ${name[0]?.toUpperCase()}${name.slice(1)}` };
  }

  // Explore's Apps view (a project's integrations) is the New task page on its Apps tab, named for what it shows.
  const apps = readAgentToolsAppsPath(path);
  if (apps) return { kind: "chat", path, title: projectAppsTitle(apps.projectId ? projectName : null) };
  if (isExplorePath(pathname)) return { kind: "chat", path, title: "Explore" };
  if (/^\/trends\/[0-9a-f-]{36}$/i.test(pathname)) return { kind: "preview", path, title: "Trends" };
  if (pathname.startsWith("/explore/")) return { kind: "preview", path, title: "Explore" };
  return { kind: "preview", path, title: ROUTE_TITLES[pathname] ?? finalPathSegment(pathname) };
}

/**
 * The URL only carries an app's slug (or a browser tab's id, or a group/DM chat id).
 * AgentToolDetailPage, the browser page and the chat page rename their tab once they
 * know the real name; route sync must keep that, not reset it.
 */
export function keepLoadedAppTabTitle(target: TabTarget, active: TabDescriptor | null): TabTarget {
  return active?.path === target.path &&
    (target.kind === "browser" || /^\/apps\/[^/?]+/.test(target.path) || /^\/chats\/[^/?]+/.test(target.path))
    ? { ...target, title: active.title }
    : target;
}

function liveActiveTab(): TabDescriptor | null {
  const { tabs, activeTabId } = useTabsStore.getState();
  return tabs.find((tab) => tab.id === activeTabId) ?? null;
}

/**
 * Keeps the active tab and the window's address in step. Returns whether the
 * window's address is current for the focused pane: false while a tab
 * activation is still on its way to the router, when the tab knows better.
 */
export function useTabRouteSync(): boolean {
  const location = useLocation();
  const navigate = useNavigate();
  const activeTab = useTabsStore((state) => state.tabs.find((tab) => tab.id === state.activeTabId) ?? null);
  const syncRouteTab = useTabsStore((state) => state.syncRouteTab);
  const path = `${location.pathname}${location.search}`;
  const taskId = location.pathname.match(/^\/(?:tasks|agent-v2|inbox)\/([^/]+)$/)?.[1] ?? null;
  const projectId =
    location.pathname.match(/^\/projects\/([^/]+)/)?.[1] ??
    readAgentToolsAppsPath(`${location.pathname}${location.search}`)?.projectId ??
    null;
  // Primitive selectors: the shell runs this hook, so subscribing to the whole
  // task or project list re-rendered the shell — sidebar, strip and panes — on
  // every agent activity tick anywhere in the app.
  const taskTitle = useTaskStore((state) => {
    const task = taskId ? state.tasks.find((item) => item.id === taskId) : null;
    return task?.title?.trim() || task?.brief?.trim() || null;
  });
  const projectName = useProjectStore((state) =>
    projectId ? (state.projects.find((item) => item.id === projectId)?.name ?? null) : null,
  );
  const taskProjectId = useTaskStore((state) => {
    const task = taskId ? state.tasks.find((item) => item.id === taskId) : null;
    return task ? (task.projectId ?? null) : undefined;
  });
  const lookedUpProjectId = useTabTaskProjects((state) => (taskId ? state.projects[taskId] : undefined));
  const linkAlreadyOpen = useTabsStore((state) => state.tabs.some((tab) => tab.kind === "link" && tab.path === path));
  const lastLocationPath = useRef<string | null>(null);
  const activationSeq = useTabsStore((state) => state.activationSeq);
  const activationMode = useTabsStore((state) => state.activationMode);
  const lastActivationSeq = useRef(activationSeq);
  const pendingNavigation = useRef<{ from: string; to: string } | null>(null);

  useEffect(() => {
    const locationChanged = lastLocationPath.current !== path;
    lastLocationPath.current = path;
    // An explicit activation owns navigation. While its destination differs
    // from the current location, do not overwrite the newly activated tab with
    // the route it is about to leave.
    if (!locationChanged && activeTab !== null && activeTab.path !== path) return;
    const currentChatTitle = activeTab?.path === path && activeTab.kind === "chat" ? activeTab.title : null;
    syncRouteTab(
      keepLoadedAppTabTitle(
        tabTargetForRoute(
          location.pathname,
          location.search,
          taskTitle || currentChatTitle,
          projectName,
          linkAlreadyOpen,
        ),
        // The store's tab, not this render's: a page that renamed its tab in this same commit
        // (child effects run first) must keep that name, or the two keep renaming it forever.
        liveActiveTab(),
      ),
    );
  }, [activeTab, linkAlreadyOpen, location.pathname, location.search, path, projectName, syncRouteTab, taskTitle]);

  useEffect(() => {
    useTabsStore.getState().noteRouteProject(
      path,
      projectKeyForPath(path, () => (taskProjectId === undefined ? lookedUpProjectId : taskProjectId)),
    );
  }, [path, taskProjectId, lookedUpProjectId]);

  // Navigation has exactly one owner: an explicit activation (openTab /
  // activateTab / close-neighbor) bumps activationSeq, and only that bump may
  // navigate. Keying on location here instead would race the retarget effect
  // above with the opposite policy.
  useEffect(() => {
    if (activationSeq === lastActivationSeq.current) return;
    lastActivationSeq.current = activationSeq;
    // Moving focus between panes already on screen is not a new place to go
    // Back to, so it replaces the entry instead of stacking one.
    if (activeTab && tabNavigationDecision(path, activeTab.path) === "navigate") {
      pendingNavigation.current = { from: location.key, to: activeTab.path };
      navigate(activeTab.path, { viewTransition: true, replace: activationMode === "replace" });
    }
  }, [activeTab, activationMode, activationSeq, location.key, navigate, path]);

  // A view-transition navigation lands a frame or more after it is asked for.
  // Until the router has moved off the address it left, that address is still
  // the previous tab's: handing it to the newly focused pane would render the
  // other tab's page there for a frame and remount it twice (the tab switch
  // "blink"). Any location change ends the wait, so a cancelled navigation
  // cannot strand the focused pane.
  const pending = pendingNavigation.current;
  if (pending && (location.key !== pending.from || path === pending.to)) pendingNavigation.current = null;
  const awaitingRouter = pendingNavigation.current !== null;
  return activationSeq === lastActivationSeq.current && !awaitingRouter;
}
