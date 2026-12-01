import { PanelLeft } from "lucide-react";
import { type CSSProperties, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Outlet, type RouteObject, UNSAFE_RouteContext, useLocation, useNavigate } from "react-router-dom";
import { AdminCommandItem } from "@/components/admin/AdminCommandItem";
import { adminSidebarEntry } from "@/components/admin/admin-sidebar-entry";
import { AwesomicConnectionNotice } from "@/components/awesomic/awesomic-connection-notice";
import { BrowserShellHost } from "@/components/browser/BrowserShellHost";
import { PaletteCommand } from "@/components/chats/people-command-group";
import { NavHeader } from "@/components/nav/NavHeader";
import { NavHint } from "@/components/nav/NavHint";
import { NavRail } from "@/components/nav/NavRail";
import { NavShortcuts } from "@/components/nav/NavShortcuts";
import { navShortcutLabel } from "@/components/nav/nav-shortcuts";
import { useNavSection } from "@/components/nav/use-nav-section";
import { VideoStudioPaletteItem } from "@/components/nav/VideoStudioPaletteItem";
import { MiraSidebar } from "@/components/project/MiraSidebar";
import { UserMenuItem } from "@/components/project/sidebar-chrome";
import { BackgroundChatNotifications } from "@/components/shell/BackgroundChatNotifications";
import { BlackFridayBanner } from "@/components/shell/BlackFridayBanner";
import { MobileBottomNav } from "@/components/shell/MobileBottomNav";
import { NetworkReconnectBanner } from "@/components/shell/NetworkReconnectBanner";
import { RouteContentFallback } from "@/components/shell/route-content-fallback";
import { SidebarRoutePreloader } from "@/components/shell/SidebarRoutePreloader";
import { HEADER_TEAM_LOGO_CLASS, StudioBrandLogo } from "@/components/shell/StudioBrandLogo";
import { TabStrip } from "@/components/tabs/TabStrip";
import { TabWorkspace } from "@/components/tabs/TabWorkspace";
import {
  CommandDialog,
  CommandGroup,
  CommandItem,
  CommandSeparator,
  CommandShortcut,
  cn,
  SIDEBAR_DRAWER_TOGGLE_ATTR,
  SidebarInset,
  SidebarProvider,
  useSidebar,
} from "@/components/ui";
import { useAppIconBadge } from "@/hooks/use-app-icon-badge";
import { useBreakpoint } from "@/hooks/use-breakpoint";
import { useDesktopTaskActivityPoll } from "@/hooks/use-desktop-task-activity-poll";
import { useMacTrafficLightClearanceVars } from "@/hooks/use-mac-traffic-light-clearance";
import { useSupportMessenger } from "@/hooks/use-support-messenger";
import { useTabRouteSync } from "@/hooks/use-tab-route-sync";
import { useActiveProjectId } from "@/lib/active-project";
import { resolveActiveTaskIdFromPath } from "@/lib/active-task-route";
import { ADMIN_DEFAULT_PATH } from "@/lib/admin-sections";
import { ADMIN_THEME_CLASS } from "@/lib/admin-theme";
import { useLoadBillingStatus } from "@/lib/billing/use-load-billing-status";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { shouldRefreshDesktopTaskActivity } from "@/lib/desktop-native-notifications";
import { isDesktopApp } from "@/lib/desktop-shell";
import { displayPaths } from "@/lib/display-paths";
import { MADE_WITH_AWESOMIC_VISIBLE, NAV_HINT_ENABLED } from "@/lib/hosted-surfaces";
import { rememberLastProject } from "@/lib/last-project";
import { newChatNavigation, useRecheckEmptyAccount } from "@/lib/new-chat-destination";
import { HOME_PATH, STUDIO_HOME_PATH } from "@/lib/new-task-draft";
import { EXPLORE_PATH, isExplorePath } from "@/lib/new-task-path";
import { STORAGE_KEYS } from "@/lib/storage-keys";
import { useStudioLanding } from "@/lib/studio-home";
import { useProjectsEnabled } from "@/lib/use-projects-enabled";
import { useAuthStore } from "@/stores/auth-store";
import { useProjectFavoritesStore } from "@/stores/project-favorites-store";
import { useProjectStore } from "@/stores/project-store";
import { useSidebarNavigationStore } from "@/stores/sidebar-navigation-store";
import { useTabsStore } from "@/stores/tabs-store";
import { useTaskStore } from "@/stores/task-store";

/**
 * The palette's "Recent tasks" group. Its own component so only it subscribes
 * to the task list, and only while the palette is open: a shell-level
 * subscription re-rendered the whole shell — sidebar drawer included — on
 * every task activity update, which stuttered the phone menu's slide.
 */
function PaletteRecentTasks({ onNavigate }: { onNavigate: (path: string) => void }) {
  const tasks = useTaskStore((s) => s.tasks);
  const recentTaskItems = tasks.slice(0, 8);
  if (recentTaskItems.length === 0) return null;
  return (
    <>
      <CommandSeparator />
      <CommandGroup heading="Recent tasks">
        {recentTaskItems.map((task) => (
          <CommandItem
            key={task.id}
            value={`${task.title ?? task.brief} ${displayPaths(task.title ?? task.brief ?? "")} ${task.id}`}
            onSelect={() => onNavigate(`/tasks/${task.id}`)}
          >
            {displayPaths(task.title?.trim() || task.brief?.trim() || task.id.slice(0, 8))}
          </CommandItem>
        ))}
      </CommandGroup>
    </>
  );
}

/**
 * The unread-chat count on the app icon (iOS shell, desktop app, installed PWA).
 * Its own component for the same reason as `PaletteRecentTasks`: the count reads
 * the task list and read receipts, and the shell must not re-render on those.
 */
function AppIconBadge({ activeTaskId }: { activeTaskId: string | null }) {
  useAppIconBadge(activeTaskId);
  return null;
}

export function AuthenticatedStudioShell() {
  const navigate = useNavigate();
  const location = useLocation();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const user = useAuthStore((s) => s.user);
  const accessGeneration = useAuthStore((s) => s.accessGeneration);
  // Reads whether the account has a chat yet, so the first "New chat" press already knows whether
  // to open Recents or Explore.
  useStudioLanding(user?.id ?? null);
  useRecheckEmptyAccount(location.pathname);
  // The past-due banner and the user menu read the billing status this loads.
  useLoadBillingStatus();
  const setActiveProjectId = useProjectStore((s) => s.setActiveProjectId);
  const fetchTasks = useTaskStore((s) => s.fetchTasks);
  const storedActiveProjectId = useActiveProjectId();
  const resetSidebarNavigation = useSidebarNavigationStore((state) => state.reset);
  const resetProjectFavorites = useProjectFavoritesStore((state) => state.reset);
  const previousUserId = useRef<string | null>(null);
  const windowOwnsFocus = useTabRouteSync();
  const { isMobile } = useBreakpoint();
  const tabCount = useTabsStore((state) => state.tabs.length);
  const tabStripVisible = !isMobile && tabCount >= 1;
  // The shell's own child routes. Every pane resolves its tab's address against
  // these, so a split shows any page — a chat beside a chat — not only the URL's.
  const shellRoutes = useShellChildRoutes();
  // Two-level navigation: on a desktop the icon rail beside a section panel, on a phone the same sections as a bottom bar.
  const navV2 = !isMobile;
  const nav = useNavSection();

  useLayoutEffect(() => {
    const nextUserId = user?.id ?? null;
    if (previousUserId.current !== nextUserId) {
      resetSidebarNavigation();
      resetProjectFavorites();
      previousUserId.current = nextUserId;
    }
  }, [resetProjectFavorites, resetSidebarNavigation, user?.id]);

  const projectsEnabled = useProjectsEnabled();
  useEffect(() => {
    if (!user || !projectsEnabled) return;
    void fetchTasks();
  }, [fetchTasks, projectsEnabled, user]);

  // Background activity in the desktop app still needs to be discovered while
  // the window is minimized, so the poll cannot stop — but it must not be the
  // full cache walk it used to be. This one page is enough to notice new
  // activity, because the route orders by `last_activity_at DESC`.
  useDesktopTaskActivityPoll(Boolean(user) && shouldRefreshDesktopTaskActivity(isDesktopApp()));
  useSupportMessenger(user?.id ?? null, accessGeneration);

  useEffect(() => {
    if (!user) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setPaletteOpen((open) => !open);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [user]);

  if (!user) {
    return <Outlet />;
  }

  if (!projectsEnabled) {
    return <Outlet />;
  }

  const activeTaskId = resolveActiveTaskIdFromPath(location.pathname);
  const routeProjectId = location.pathname.match(/^\/projects\/([^/]+)/)?.[1] ?? null;
  const activeProjectId = routeProjectId ?? storedActiveProjectId;

  const recentsActive = location.pathname === "/recents";
  const homeActive = location.pathname === "/board";
  const projectsIndexActive = location.pathname === "/projects";
  const skillsActive = location.pathname.startsWith("/explore");
  const toolsActive =
    location.pathname.startsWith("/apps") ||
    location.pathname.startsWith("/tools") ||
    location.pathname.startsWith("/agent-tools");
  const scheduledActive = location.pathname === "/scheduled";
  const adminActive = location.pathname.startsWith("/admin");
  const exploreRootActive = isExplorePath(location.pathname);
  const trendsActive = location.pathname.startsWith("/explore") || exploreRootActive;
  const handleSelect = (id: string) => navigate(`/projects/${id}`, { viewTransition: true });
  const handleSelectTask = (id: string) => navigate(`/tasks/${id}`, { viewTransition: true });
  // Recents reads its own pages and New shows no chat list, so neither re-reads
  // the shell's task cache: that refresh already ran when the shell mounted.
  const handleOpenRecents = () => {
    navigate("/recents", { viewTransition: true });
  };
  const handleOpenHome = () => navigate(HOME_PATH, { viewTransition: true });
  // The logo is the app's home, not the My Tasks item: "/" picks My Tasks, Recents, or New per account.
  const handleOpenStudioHome = () => navigate(STUDIO_HOME_PATH, { viewTransition: true });
  const handleOpenProjects = () => navigate("/projects", { viewTransition: true });
  // The Projects page opens its New project drawer for `?create=1`.
  const handleCreateProject = () => navigate("/projects?create=1", { viewTransition: true });
  const handleOpenSkills = (skillProjectId: string | null, skillTaskId: string | null) => {
    if (skillProjectId) {
      const qs = new URLSearchParams({ project: skillProjectId });
      if (skillTaskId) qs.set("task", skillTaskId);
      qs.set("type", "skills");
      navigate(`/explore?${qs.toString()}`, { viewTransition: true });
    } else {
      navigate(skillTaskId ? `/explore?type=skills&task=${encodeURIComponent(skillTaskId)}` : "/explore?type=skills", {
        viewTransition: true,
      });
    }
  };
  const handleOpenTools = (toolProjectId: string | null, toolTaskId: string | null) => {
    if (toolProjectId) {
      const scope = new URLSearchParams({ type: "apps", project: toolProjectId });
      if (toolTaskId) scope.set("task", toolTaskId);
      navigate(`/explore?${scope.toString()}`, { viewTransition: true });
    } else {
      navigate(toolTaskId ? `/explore?type=apps&task=${encodeURIComponent(toolTaskId)}` : "/explore?type=apps", {
        viewTransition: true,
      });
    }
  };
  const handleOpenScheduled = () => navigate("/scheduled", { viewTransition: true });
  const handleOpenTrends = () => navigate("/explore", { viewTransition: true });
  const handleOpenAdmin = () => navigate(ADMIN_DEFAULT_PATH, { viewTransition: true });
  const handleNewTask = (projectId?: string) => {
    if (projectId) {
      setActiveProjectId(projectId);
      rememberLastProject(projectId);
    }
    navigate(...newChatNavigation(location.pathname, location.search));
  };

  const handlePaletteNavigate = (path: string) => {
    setPaletteOpen(false);
    if (path === "/recents") {
      handleOpenRecents();
      return;
    }
    navigate(path);
  };
  const chatV1 = isChatV1Enabled(user);
  const palette = (
    <CommandDialog open={paletteOpen} onOpenChange={setPaletteOpen} title="Command palette">
      {/* CommandDialog is only the dialog frame: the input and list need this
          cmdk root, or opening the palette throws. */}
      <PaletteCommand
        enabled={chatV1}
        onOpened={() => setPaletteOpen(false)}
        placeholder="Type a command or search..."
        empty="No results found."
      >
        <CommandGroup heading="Navigate">
          {navV2 &&
            nav.sections.map((section) => (
              <CommandItem key={section.id} onSelect={() => handlePaletteNavigate(section.homePath)}>
                {section.label}
                <CommandShortcut>{navShortcutLabel(section.shortcutDigit)}</CommandShortcut>
              </CommandItem>
            ))}
          <CommandItem onSelect={() => handlePaletteNavigate("/recents")}>
            Recents
            {!navV2 && <CommandShortcut>G R</CommandShortcut>}
          </CommandItem>
          {chatV1 && !navV2 && (
            <CommandItem onSelect={() => handlePaletteNavigate("/messages")}>
              Chats
              <CommandShortcut>G M</CommandShortcut>
            </CommandItem>
          )}
          {/* With the rail, Projects is one of the sections listed above. */}
          {!navV2 && (
            <CommandItem onSelect={() => handlePaletteNavigate("/projects")}>
              Projects
              <CommandShortcut>G P</CommandShortcut>
            </CommandItem>
          )}
          {navV2 && <CommandItem onSelect={() => handlePaletteNavigate("/scheduled")}>Scheduled</CommandItem>}
          <CommandItem onSelect={() => handlePaletteNavigate("/explore?type=skills")}>
            Explore skills
            {!navV2 && <CommandShortcut>G S</CommandShortcut>}
          </CommandItem>
          <CommandItem onSelect={() => handlePaletteNavigate("/explore?type=apps")}>
            Explore apps
            {!navV2 && <CommandShortcut>G O</CommandShortcut>}
          </CommandItem>
          {MADE_WITH_AWESOMIC_VISIBLE && (
            <CommandItem onSelect={() => handlePaletteNavigate("/explore?type=made")}>
              Made with Awesomic
              {!navV2 && <CommandShortcut>G T</CommandShortcut>}
            </CommandItem>
          )}
          {navV2 && <VideoStudioPaletteItem onNavigate={handlePaletteNavigate} />}
          {user.role === "admin" && !navV2 && (
            <AdminCommandItem onSelect={() => handlePaletteNavigate(ADMIN_DEFAULT_PATH)} />
          )}
        </CommandGroup>
        {paletteOpen && <PaletteRecentTasks onNavigate={handlePaletteNavigate} />}
      </PaletteCommand>
    </CommandDialog>
  );

  return (
    <SidebarProvider
      // On Admin pages the whole window (rail, header, panel and page) wears the Admin theme, not only the page.
      className={cn("style-mira", adminActive && ADMIN_THEME_CLASS)}
      resizable
      widthStorageKey={STORAGE_KEYS.personalSidebarWidth}
      style={navV2 ? NAV_RAIL_STYLE : undefined}
    >
      <SidebarRoutePreloader />
      <AppIconBadge activeTaskId={activeTaskId} />
      {navV2 && (
        <>
          {/* The rail is fixed; this keeps its width in the flow so the panel and the page start after it. */}
          <div aria-hidden="true" className="hidden w-[var(--nav-rail-width)] shrink-0 md:block" />
          <NavShortcuts sections={nav.sections} targetFor={nav.target} />
          {NAV_HINT_ENABLED && <NavHint />}
          <NavRail
            sections={nav.sections}
            active={nav.section}
            targetFor={nav.target}
            accountMenu={
              <UserMenuItem
                variant="rail"
                user={{ name: user.name, email: user.email, avatarUrl: user.avatarUrl }}
                showBillingStatus
                onOpenSkills={() => handleOpenSkills(activeProjectId, activeTaskId)}
                onOpenScheduled={handleOpenScheduled}
                skillsActive={skillsActive}
                toolsActive={toolsActive}
                feedbackActive={false}
                scheduledActive={scheduledActive}
                onInternalNavigation={() => {}}
              />
            }
          />
        </>
      )}
      <MiraSidebar
        navSection={nav.section}
        navSections={nav.sections}
        user={{ name: user.name, email: user.email, avatarUrl: user.avatarUrl }}
        homeActive={homeActive}
        newTaskActive={exploreRootActive}
        recentsActive={recentsActive}
        projectsActive={projectsIndexActive}
        skillsActive={skillsActive}
        toolsActive={toolsActive}
        scheduledActive={scheduledActive}
        trendsActive={trendsActive}
        adminActive={adminActive}
        isAdmin={user.role === "admin"}
        activeProjectId={activeProjectId}
        activeTaskId={activeTaskId}
        // The New task page carries its own low-balance notice; its item overlays are the same page.
        showBillingStatus={!(exploreRootActive || location.pathname.startsWith(`${EXPLORE_PATH}/`))}
        onOpenHome={handleOpenHome}
        onOpenRecents={handleOpenRecents}
        onOpenProjects={handleOpenProjects}
        onCreateProject={handleCreateProject}
        onOpenSkills={handleOpenSkills}
        onOpenTools={handleOpenTools}
        onOpenScheduled={handleOpenScheduled}
        onOpenTrends={handleOpenTrends}
        {...adminSidebarEntry(user.role === "admin", handleOpenAdmin)}
        onSelectProject={handleSelect}
        onSelectTask={handleSelectTask}
        onNewTask={handleNewTask}
      />
      <SidebarInset className="h-app-screen">
        <PersistentShellHeader
          tabStripVisible={tabStripVisible}
          onOpenHome={handleOpenStudioHome}
          navV2={navV2}
          adminActive={adminActive}
        />
        {isDesktopApp() && (!tabStripVisible || adminActive) && (
          // Recents reserves a non-interactive 42px title row above its
          // composer; make that whole row draggable. Other routes can place
          // controls at 8px, so their shared strip must stop before them.
          <div
            aria-hidden="true"
            data-desktop-titlebar-drag-region
            className={`app-region-drag absolute inset-x-0 top-0 z-20 ${recentsActive ? "h-[42px]" : "h-2"}`}
          />
        )}
        <BackgroundChatNotifications activeTaskId={activeTaskId} />
        <BrowserShellHost />
        <NetworkReconnectBanner />
        <AwesomicConnectionNotice />
        {/* The tab bar stays up inside a chat, the way a messenger keeps its tabs
            when you open a conversation: the chat's composer reserves room for it
            and docks above, and the chat's own panel nav is a separate row. */}
        <MobileBottomNav sections={nav.sections} active={nav.section} targetFor={nav.target} />

        {!tabStripVisible && !adminActive && <TabStrip />}
        {/* The content area clears the side safe areas once, for every page, when
            this shell runs on a phone: an iPhone Duo's inner screen held sideways
            gets the upright-iPad layout, with the camera cutout on one side. The
            inner element then zeroes the side insets for the pages, which pad
            for them on their own in the phone shell and would count them twice.
            An iPad and a desktop report no side inset, so nothing moves there.
            Both elements render in every shell, so a fold never remounts a page. */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col tablet-compact:pr-[var(--app-inset-right)] tablet-compact:pl-[var(--app-inset-left)]">
          <BlackFridayBanner />
          <div
            data-shell-content
            className="contents tablet-compact:[--app-inset-left:0px] tablet-compact:[--app-inset-right:0px]"
          >
            {/* The shell's own boundary. The app-level one in App.tsx renders a
                full-screen placeholder, which covers the sidebar and tab strip that
                are already on screen; catching the lazy route here swaps only the
                content area. */}
            <Suspense fallback={<RouteContentFallback />}>
              <TabWorkspace routes={shellRoutes} windowOwnsFocus={windowOwnsFocus} />
            </Suspense>
          </div>
        </div>
      </SidebarInset>
      {palette}
    </SidebarProvider>
  );
}

const NO_ROUTES: RouteObject[] = [];

/** The rail is 3.75rem; the sidebar primitive reads `--sidebar-offset` to start the panel after it. */
const NAV_RAIL_WIDTH = "3.75rem";
// `--sidebar-offset` is a literal, not `var(--nav-rail-width)`: the tablet drawer is portaled out of the provider,
// where the rail's own variable is not defined.
const NAV_RAIL_STYLE = { "--nav-rail-width": NAV_RAIL_WIDTH, "--sidebar-offset": NAV_RAIL_WIDTH } as CSSProperties;

/** The routes nested under the shell's own `<Route>`, as the router built them. */
function useShellChildRoutes(): RouteObject[] {
  const { matches } = useContext(UNSAFE_RouteContext);
  const routes = matches[matches.length - 1]?.route.children ?? NO_ROUTES;
  // The router rebuilds these objects on every navigation though the tree never
  // changes; holding the set keeps every pane's memo intact. The set itself does
  // change when the two-level navigation switches on (it adds Settings and Admin),
  // so it is replaced when its list of paths differs.
  const stable = useRef(routes);
  const stableKey = useRef(routeListKey(routes));
  const key = routeListKey(routes);
  if (stable.current.length === 0 || (routes.length > 0 && key !== stableKey.current)) {
    stable.current = routes;
    stableKey.current = key;
  }
  return stable.current;
}

/**
 * The header's height: one 56px row, pushed below the status bar where the
 * screen has one (an iPad home-screen app). `env()` is 0 everywhere else.
 */
const SHELL_HEADER_HEIGHT_CLASS = "h-[calc(3.5rem+var(--app-inset-top))] shrink-0";

function routeListKey(routes: RouteObject[]): string {
  return routes.map((route) => (route.index ? "(index)" : (route.path ?? ""))).join("|");
}

/** Shared desktop chrome row: wordmark and tabs keep one stable y-position. */
function PersistentShellHeader({
  tabStripVisible,
  onOpenHome,
  navV2,
  adminActive,
}: {
  tabStripVisible: boolean;
  onOpenHome: () => void;
  navV2: boolean;
  /** Admin pages carry no tabs or project picker: the header is dropped while the admin panel is open. */
  adminActive: boolean;
}) {
  const { isMobile, isTabletDrawer, openMobile, state, toggleSidebar } = useSidebar();
  // Shared with every full-window overlay that covers this header, so the shell
  // and the overlays cannot disagree about where the traffic lights sit.
  const macTrafficLightClearance = useMacTrafficLightClearanceVars();
  const teamLogoUrl = useAuthStore((s) => s.user?.teamLogoUrl ?? null);
  const teamName = useAuthStore((s) => s.user?.teamName ?? null);
  if (isMobile) return null;
  // A folded panel keeps the header: it holds the one button that brings the panel back.
  const panelFolded = isTabletDrawer || state === "collapsed";
  if (navV2 && adminActive && !panelFolded) return null;
  const spacer = <div aria-hidden="true" className={SHELL_HEADER_HEIGHT_CLASS} />;
  if (navV2)
    return (
      <>
        <NavHeader>{tabStripVisible && !adminActive && <TabStrip />}</NavHeader>
        {spacer}
      </>
    );
  return (
    <>
      <header
        data-collapsed-shell-header
        style={macTrafficLightClearance}
        className={cn(
          "app-region-drag fixed inset-x-0 top-0 z-30 flex border-b border-border/60 bg-background pt-[var(--app-inset-top)] pr-[var(--app-inset-right)]",
          SHELL_HEADER_HEIGHT_CLASS,
        )}
      >
        {/* The wordmark column lines up with the docked sidebar. An upright iPad
          slides the sidebar over instead, so nothing here reserves its width.
          A phone that unfolds into this shell held sideways (iPhone Duo) can
          report a side inset; the wordmark and the tabs stay clear of it. */}
        <div
          className={cn(
            "flex h-full shrink-0 items-center pr-5 pl-[max(1.25rem,var(--mac-traffic-light-clearance,0px),var(--app-inset-left))]",
            !isTabletDrawer && "w-[var(--sidebar-width)]",
          )}
        >
          <a
            href={STUDIO_HOME_PATH}
            // With a team logo in place the link names the team, not Awesomic.
            aria-label={teamLogoUrl && teamName ? `${teamName} home` : "Awesomic home"}
            onClick={(event) => {
              event.preventDefault();
              onOpenHome();
            }}
            className="app-region-no-drag flex h-6 min-w-0 items-center"
          >
            <StudioBrandLogo defaultClassName="h-4" teamClassName={HEADER_TEAM_LOGO_CLASS} />
          </a>
          <button
            type="button"
            onClick={toggleSidebar}
            {...(isTabletDrawer
              ? { "aria-label": openMobile ? "Hide sidebar" : "Show sidebar", "aria-expanded": openMobile }
              : { "aria-label": state === "collapsed" ? "Expand sidebar" : "Collapse sidebar" })}
            // A finger gets a 40px target around the same 24px glyph button.
            className="app-region-no-drag ml-2 flex size-6 shrink-0 translate-y-px items-center justify-center rounded-md text-sidebar-foreground hover:bg-sidebar-accent focus-visible:bg-sidebar-accent pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-2"
            // The drawer hands focus back here when it is dismissed.
            {...(isTabletDrawer ? { [SIDEBAR_DRAWER_TOGGLE_ATTR]: "" } : {})}
          >
            <PanelLeft className="size-3.5" />
          </button>
        </div>
        <div className="flex h-full min-w-0 flex-1 translate-y-[2px] items-center">
          {tabStripVisible && !adminActive && <TabStrip />}
        </div>
      </header>
      {spacer}
    </>
  );
}
