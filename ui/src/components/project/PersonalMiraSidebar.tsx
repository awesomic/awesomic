import { type ReactNode, useLayoutEffect, useState } from "react";
import { useRecentsUnreadCount } from "../../hooks/use-recents-unread-count";
import { chatTabTarget } from "../../lib/tab-targets";
import { type TabTarget, useTabsStore } from "../../stores/tabs-store";
import { MobileNavRail } from "../nav/MobileNavRail";
import { AdminPanel } from "../nav/panels/AdminPanel";
import { ExplorePanel } from "../nav/panels/ExplorePanel";
import { SettingsPanel } from "../nav/panels/SettingsPanel";
import type { NavSectionId } from "../nav/section-for-path";
import { useNeedsYou } from "../recents/use-needs-you";
import { useSidebar } from "../ui/sidebar";
import { PersonalMessagesRail } from "./PersonalMessagesRail";
import { PersonalMyTasksRail } from "./PersonalMyTasksRail";
import { PersonalPinnedRail } from "./PersonalPinnedRail";
import { PersonalProjectsPanel, RailSearchResults } from "./personal-projects-panel";
import { PersonalProjectsRail, PersonalRecentsRail, PersonalSidebarView, ProjectRow } from "./personal-sidebar-view";
import { type PersonalMiraSidebarProps, usePersonalSidebarController } from "./use-personal-sidebar-controller";
import { useSidebarZone } from "./use-sidebar-zone";

export function projectPreviewTab(project: { id: string; name: string }): TabTarget {
  return {
    kind: "preview",
    path: `/projects/${encodeURIComponent(project.id)}`,
    title: project.name,
  };
}

function panelBodyFor(section: NavSectionId | undefined) {
  if (section === "explore") return <ExplorePanel />;
  if (section === "settings") return <SettingsPanel />;
  if (section === "admin") return <AdminPanel />;
  return null;
}

/** A page chosen in a panel on the phone, or in the tablet drawer, leaves it, as the Tasks and Chats rows do. */
function MobilePanelBody({ children, onNavigate }: { children: ReactNode; onNavigate: () => void }) {
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: the links inside carry the keyboard path; this only closes the sheet after one is followed
    // biome-ignore lint/a11y/noStaticElementInteractions: see above
    <div
      onClick={(event) => {
        // A modified click (new tab, new window) leaves the page in place, so it must not close the menu.
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        if ((event.target as Element).closest("a[href]")) onNavigate();
      }}
    >
      {children}
    </div>
  );
}

export function PersonalMiraSidebar(props: PersonalMiraSidebarProps) {
  const controller = usePersonalSidebarController(props);
  const recentsUnreadCount = useRecentsUnreadCount(controller.activeTaskId);
  const openTab = useTabsStore((state) => state.openTab);
  // A middle-click opens in the background and leaves the sidebar as it is; the menu item opens and switches.
  const openInTab = (target: TabTarget, options?: { background?: boolean }) => {
    if (options?.background) openTab(target, { background: true });
    else controller.navigate(() => openTab(target));
  };
  const openTrends = props.onOpenTrends;
  const openAdmin = props.onOpenAdmin;
  const openTools = props.onOpenTools;
  const openFeedback = props.onOpenFeedback;
  const { isMobile, isTabletDrawer, openMobile } = useSidebar();
  // On a phone the sheet opens on the section of the page behind it, and a tap on the row of sections
  // changes the panel only; the page stays where it is until a panel item is chosen.
  const [mobileSection, setMobileSection] = useState<NavSectionId>(props.navSection ?? "tasks");
  const panelSection = isMobile ? mobileSection : props.navSection;
  const sidebarZone = useSidebarZone();
  const needsYou = useNeedsYou();
  // The compact phone menu (every page on a phone; see PersonalSidebarView) opens
  // with Projects and Recents folded every time; the saved desktop expansion
  // stays untouched.
  const compactMobileMenu = isMobile;
  const [mobileProjectsCollapsed, setMobileProjectsCollapsed] = useState(true);
  const [mobileRecentsCollapsed, setMobileRecentsCollapsed] = useState(true);
  // Fold on open, before paint — not on close: folding on close reflowed the
  // panel's content mid slide-out, which read as a jump while the menu left.
  useLayoutEffect(() => {
    if (!openMobile) return;
    setMobileProjectsCollapsed(true);
    setMobileRecentsCollapsed(true);
    setMobileSection(props.navSection ?? "tasks");
  }, [openMobile, props.navSection]);
  const projectsCollapsed = compactMobileMenu ? mobileProjectsCollapsed : controller.projectsCollapsed;
  const setProjectsCollapsed = compactMobileMenu ? setMobileProjectsCollapsed : controller.setProjectsCollapsed;
  const recentsCollapsed = compactMobileMenu ? mobileRecentsCollapsed : controller.recentsCollapsed;
  const setRecentsCollapsed = compactMobileMenu ? setMobileRecentsCollapsed : controller.setRecentsCollapsed;
  const projectsRail = (
    <PersonalProjectsRail
      activeProjectId={controller.activeProjectId}
      activeTaskId={controller.activeTaskId}
      projectsActive={props.projectsActive ?? false}
      projectsCollapsed={projectsCollapsed}
      setProjectsCollapsed={setProjectsCollapsed}
      query={controller.query}
      searchMatches={controller.searchMatches}
      searchLoading={controller.searchLoading}
      searchError={controller.searchError}
      searchHasMore={controller.searchHasMore}
      onSearchMore={() => void controller.search(controller.query, true)}
      onClearSearch={controller.clearQuery}
      onSearchProject={controller.expandAndSelectProject}
      onSearchChat={(match) => {
        controller.markRead(match.id, match.activityAt);
        controller.navigate(() => props.onSelectTask(match.id));
      }}
      peopleSearchEnabled={sidebarZone.enabled}
      onSearchPersonOpened={controller.completeNavigation}
      initialLoading={controller.initialLoading}
      showSlowLoadingCopy={controller.showSlowLoadingCopy}
      error={controller.error}
      projects={controller.projects}
      orderedProjects={controller.orderedProjects}
      expansion={controller.expansion}
      archivedChatIds={controller.archivedChatIds}
      expandedHistoryProjectIds={controller.expandedHistoryProjectIds}
      readAt={controller.readAt}
      favoriteProjectIds={controller.favoriteProjectIds}
      projectPaging={controller.projectPaging}
      hasMoreProjects={controller.hasMoreProjects}
      refreshing={controller.refreshing}
      refreshError={controller.refreshError}
      onOpenProjects={() => controller.navigate(props.onOpenProjects)}
      onCreateProject={() => controller.navigate(props.onCreateProject)}
      onRetryInitial={() =>
        void controller.load(
          {
            expandedProjectIds: controller.expandedProjectIds,
            activeProjectId: controller.activeProjectId,
            activeTaskId: controller.activeTaskId,
          },
          "initial",
        )
      }
      onSelectProject={controller.expandAndSelectProject}
      onRenameProject={controller.renameProject}
      onDeleteProject={controller.deleteProject}
      onToggleFavorite={controller.toggleFavorite}
      onNewChat={(projectId) => controller.navigate(() => props.onNewTask(projectId))}
      onNewTab={(project, options) => openInTab(projectPreviewTab(project), options)}
      onToggleProject={controller.toggleProject}
      onSelectChat={(chat) => {
        controller.markRead(chat.id, chat.activityAt);
        controller.navigate(() => props.onSelectTask(chat.id));
      }}
      onArchiveChat={controller.archiveChat}
      onRenameChat={controller.renameChat}
      onMarkChatUnread={controller.markUnread}
      onOpenChatInTab={(chat, options) => openInTab(chatTabTarget(chat), options)}
      onShowMoreChats={(projectId) => void controller.showMoreChats(projectId, controller.activeTaskId)}
      onShowFewerChats={controller.showFewerChats}
      onLoadMoreProjects={() =>
        void controller.loadMoreProjects({
          expandedProjectIds: controller.expandedProjectIds,
          activeProjectId: controller.activeProjectId,
          activeTaskId: controller.activeTaskId,
        })
      }
      onRetryRefresh={() =>
        void controller.load(
          {
            expandedProjectIds: controller.expandedProjectIds,
            activeProjectId: controller.activeProjectId,
            activeTaskId: controller.activeTaskId,
          },
          "refresh",
        )
      }
    />
  );
  // With the two-level navigation, Projects is a section of its own: its panel lists the projects, and the
  // Tasks panel keeps the tasks, showing the search results in place of Recents while the reader types.
  // On a phone the panel is the sheet's section, not the page's: every branch below reads `panelSection`.
  const panel = panelSection;
  const searching = Boolean(controller.query.trim());
  const panelBody = panel === "projects" ? <PersonalProjectsPanel rail={projectsRail.props} /> : panelBodyFor(panel);
  return (
    <PersonalSidebarView
      user={props.user}
      query={controller.query}
      setQuery={controller.setQuery}
      clearQuery={controller.clearQuery}
      isImpersonating={controller.isImpersonating}
      impersonatorEmail={controller.impersonatorEmail}
      impersonationError={controller.impersonationError}
      stopImpersonating={controller.stopImpersonating}
      recentsActive={props.recentsActive ?? false}
      navSection={panelSection}
      panelBody={
        isMobile || isTabletDrawer ? (
          <MobilePanelBody onNavigate={controller.completeNavigation}>{panelBody}</MobilePanelBody>
        ) : (
          panelBody
        )
      }
      mobileRail={
        isMobile ? (
          <MobileNavRail sections={props.navSections ?? []} active={mobileSection} onSelect={setMobileSection} />
        ) : undefined
      }
      zone={sidebarZone.zone}
      zoneEnabled={sidebarZone.enabled}
      zoneCounts={needsYou.byZone}
      onSelectZone={sidebarZone.select}
      messagesRail={
        <PersonalMessagesRail
          query={controller.query}
          peopleEnabled={sidebarZone.enabled}
          onPersonOpened={controller.completeNavigation}
        />
      }
      projectsActive={props.projectsActive ?? false}
      newTaskActive={props.newTaskActive ?? false}
      skillsActive={props.skillsActive ?? false}
      toolsActive={props.toolsActive ?? false}
      feedbackActive={props.feedbackActive ?? false}
      scheduledActive={props.scheduledActive ?? false}
      trendsActive={props.trendsActive ?? false}
      adminActive={props.adminActive ?? false}
      isAdmin={props.isAdmin ?? false}
      showBillingStatus={props.showBillingStatus ?? true}
      homeActive={props.homeActive ?? false}
      onOpenHome={() => controller.navigate(props.onOpenHome)}
      onOpenRecents={() => controller.navigate(props.onOpenRecents)}
      onNewTask={() => controller.navigate(() => props.onNewTask(controller.activeProjectId ?? undefined))}
      onOpenSkills={() =>
        controller.navigate(() => props.onOpenSkills(controller.activeProjectId, controller.activeTaskId))
      }
      onOpenScheduled={() => controller.navigate(props.onOpenScheduled)}
      onInternalNavigation={controller.completeNavigation}
      {...(openTools
        ? {
            onOpenTools: () =>
              controller.navigate(() => openTools(controller.activeProjectId, controller.activeTaskId)),
          }
        : {})}
      {...(openFeedback ? { onOpenFeedback: () => controller.navigate(openFeedback) } : {})}
      {...(openTrends ? { onOpenTrends: () => controller.navigate(openTrends) } : {})}
      {...(openAdmin ? { onOpenAdmin: () => controller.navigate(openAdmin) } : {})}
      pinnedRail={
        <PersonalPinnedRail
          zone="tasks"
          query={controller.query}
          projects={
            panel
              ? []
              : controller.orderedProjects.filter((project) => controller.favoriteProjectIds.includes(project.id))
          }
          renderProject={(project) => <ProjectRow project={project} rail={projectsRail.props} />}
        />
      }
      myTasksRail={
        props.navSection ? (
          <PersonalMyTasksRail
            active={props.homeActive ?? false}
            onOpenHome={() => controller.navigate(props.onOpenHome)}
            activeTaskId={controller.activeTaskId}
            onSelectTask={(id) => controller.navigate(() => props.onSelectTask(id))}
            onOpenTaskInTab={(task) => openInTab(chatTabTarget(task), { background: true })}
          />
        ) : undefined
      }
      recentsRail={
        panel && searching ? (
          <RailSearchResults rail={projectsRail.props} tasks={panel === "tasks"} />
        ) : (
          <PersonalRecentsRail
            tasks={panel ? panel === "tasks" : sidebarZone.enabled}
            recentsActive={props.recentsActive ?? false}
            recentsCollapsed={recentsCollapsed}
            setRecentsCollapsed={setRecentsCollapsed}
            onOpenRecents={() => controller.navigate(props.onOpenRecents)}
            recentTasks={controller.recentTasks}
            unreadCount={recentsUnreadCount}
            activeTaskId={controller.activeTaskId}
            readAt={controller.readAt}
            onSelectRecentTask={(task) => {
              controller.markRead(task.id, task.lastActivityAt ?? task.createdAt);
              controller.navigate(() => props.onSelectTask(task.id));
            }}
            onRenameRecentTask={(id, title) => controller.renameRecentTask(id, title)}
            onArchiveChat={controller.archiveChat}
            onMarkRecentUnread={controller.markUnread}
            onOpenRecentTaskInTab={(task, options) => openInTab(chatTabTarget(task), options)}
          />
        )
      }
      projectsRail={panel ? null : projectsRail}
    />
  );
}
