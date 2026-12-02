import {
  Archive,
  BarChart3,
  BellOff,
  BookOpen,
  CalendarClock,
  ChevronRight,
  Circle,
  Clock,
  Compass,
  Download,
  EllipsisVertical,
  Folder,
  LayoutDashboard,
  LifeBuoy,
  LogOut,
  MailOpen,
  Pin,
  PinOff,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import type { Row } from "@/api/chat-v1-types";
import { useNeedsYou } from "@/components/recents/use-needs-you";
import { displayEmail } from "@/lib/display-email";
import { displayPaths } from "@/lib/display-paths";
import { externalClientName } from "@/lib/external-client-brand";
import { renameFailureMessage } from "@/lib/rename-failure-message";
import type { AgentProvider, AgentSessionStatus } from "../../api/agent-session";
import type {
  SidebarNavigationChat,
  SidebarNavigationProject,
  SidebarNavigationSearchMatch,
} from "../../api/sidebar-navigation";
import type { ChatParticipant } from "../../api/types";
import { INLINE_RENAME_INPUT_CLASS, useInlineRename } from "../../hooks/use-inline-rename";
import { ADMIN_THEME_CLASS } from "../../lib/admin-theme";
import { type AssignedTaskSource, assignedTaskRowLead } from "../../lib/assigned-task";
import { isDesktopApp } from "../../lib/desktop-shell";
import { showSupportMessenger } from "../../lib/support-messenger";
import { middleClickProps } from "../../lib/tab-targets";
import { useAuthStore } from "../../stores/auth-store";
import type { InboxReadAtMap } from "../../stores/inbox-read-store";
import { isTaskUnread } from "../../stores/inbox-read-store";
import { useSupportMessengerStore } from "../../stores/support-messenger-store";
import { SidebarTrialMeter } from "../billing/TrialMeter";
import { type ExternalOrigin, ExternalOriginBadge } from "../connect/ExternalOriginBadge";
import { OpenInTabIcon, PencilIcon, TrashIcon } from "../icons";
import { keepSectionState } from "../nav/keep-section";
import { NavPanelTitleRow } from "../nav/NavPanelTitleRow";
import type { NavSectionId } from "../nav/section-for-path";
import { DownloadAppsDialog } from "../shell/DownloadAppsDialog";
import { shouldShowDownloadApps } from "../shell/download-apps-visibility";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubItem,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useCloseSidebarForNavigation,
  useSidebar,
} from "../ui";
import { cn } from "../ui/cn";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "../ui/collapsible";
import { ChatRowLeadingMark, ChatStateMarker, ChatUnreadDot, chatTitleVariants } from "./chat-status-marker";
import { ClientTaskLabel, clientTaskLabel } from "./client-task-label";
import { MixedRecents, PeopleRowMark, peopleRowTitle, usePeopleChatActions, usePeopleRecents } from "./people-recents";
import { isRailProjectExpanded, type RailProjectExpansionState } from "./project-rail-state";
import { RailAvatarStack, toRailParticipants } from "./rail-avatars";
import { RailSectionHeader } from "./rail-section-header";
import { SidebarZoneSwitch } from "./SidebarZoneSwitch";
import { SidebarHeaderRow, UserMenuItem } from "./sidebar-chrome";
import {
  isChatRunning as isRunning,
  selectInitialSidebarChats,
  sortSidebarChatsByPriority,
} from "./sidebar-navigation-helpers";
import { SidebarPeopleResults, useSidebarPeople } from "./sidebar-people-results";
import type { SidebarZone, ZoneCounts } from "./sidebar-zone";
import { useChatPin } from "./use-chat-pin";

interface PersonalSidebarViewProps {
  user: { name: string; email: string; avatarUrl: string | null };
  query: string;
  setQuery: (query: string) => void;
  clearQuery: () => void;
  isImpersonating: boolean;
  /** The admin acting as this user, from the server; the banner names them. */
  impersonatorEmail: string | null;
  /** Why the last exit failed, shown next to the exit that failed. */
  impersonationError: string | null;
  stopImpersonating: () => Promise<void>;
  projectsRail: React.ReactNode;
  recentsRail: React.ReactNode;
  /** My tasks as an expandable section (name opens the board, chevron opens All / Agent / Human and the columns). Panel only. */
  myTasksRail?: React.ReactNode;
  /** The Pinned section above Recents on the Tasks side (with the two-level navigation or Chat on). */
  pinnedRail?: React.ReactNode;
  /** The Messages side of the sidebar; shown instead of My tasks / Recents / Projects when `zone` is messages. */
  messagesRail: React.ReactNode;
  /** Tasks | Messages. Without chat v1 `zoneEnabled` is false and only the Tasks side exists, as before. */
  zone: SidebarZone;
  zoneEnabled: boolean;
  zoneCounts: ZoneCounts;
  onSelectZone: (zone: SidebarZone) => void;
  /**
   * Set when the two-level navigation is on: this is then the panel beside the icon rail. It shows the open
   * section under its own title, drops the Tasks | Messages switch, and leaves Help, Explore, Admin and the
   * account to the rail.
   */
  navSection?: NavSectionId | undefined;
  /** The panel for Projects, Explore, Settings and Admin: their own list instead of the Tasks and Messages rails. */
  panelBody?: React.ReactNode;
  /** The phone's sheet: the rail laid flat as a row of sections above the panel, with the account at the foot. */
  mobileRail?: React.ReactNode;
  recentsActive: boolean;
  projectsActive: boolean;
  newTaskActive: boolean;
  skillsActive: boolean;
  toolsActive: boolean;
  feedbackActive: boolean;
  scheduledActive: boolean;
  trendsActive: boolean;
  adminActive: boolean;
  isAdmin: boolean;
  showBillingStatus: boolean;
  homeActive: boolean;
  onOpenHome: () => void;
  onNewTask: () => void;
  onOpenRecents: () => void;
  onOpenSkills: () => void;
  onOpenTools?: () => void;
  onOpenFeedback?: () => void;
  onOpenScheduled: () => void;
  onOpenTrends?: () => void;
  onOpenAdmin?: () => void;
  onInternalNavigation: () => void;
}

export function PersonalSidebarView(props: PersonalSidebarViewProps) {
  const { state: sidebarState, toggleSidebar, isMobile } = useSidebar();
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSearch = () => {
    toggleSidebar();
    window.requestAnimationFrame(() => window.setTimeout(() => searchRef.current?.focus(), 0));
  };
  const desktopApp = isDesktopApp();
  const panel = props.navSection;
  // Explore, Settings and Admin bring their own list and have nothing to search in the sidebar.
  const searchless = panel === "explore" || panel === "settings" || panel === "admin";
  // Projects brings its own list too, under the search field.
  const ownPanel = searchless || panel === "projects";
  const messagesZone = panel ? panel === "messages" : props.zoneEnabled && props.zone === "messages";
  const searchLabel = panel
    ? messagesZone
      ? "Search chats"
      : panel === "projects"
        ? "Search projects and chats"
        : "Search tasks"
    : !props.zoneEnabled
      ? "Search in chats"
      : messagesZone
        ? "Search chats"
        : "Search tasks";
  const showDownloadApps = shouldShowDownloadApps();
  const [downloadAppsOpen, setDownloadAppsOpen] = useState(false);
  // Shown only once the support Messenger is booted for this user, so it always opens.
  const supportChatReady = useSupportMessengerStore((state) => state.ready);

  const secondaryNavigation = (
    <SidebarMenu>
      <TopItem icon={<BookOpen />} label="Documentation" href="/docs" />
      {supportChatReady && (
        <TopItem icon={<LifeBuoy />} label="Help & support" onClick={() => showSupportMessenger()} />
      )}
      {props.onOpenTrends && (
        <TopItem icon={<Compass />} label="Explore" active={props.trendsActive} onClick={props.onOpenTrends} />
      )}
      {props.isAdmin && props.onOpenAdmin && (
        <TopItem icon={<BarChart3 />} label="Admin" active={props.adminActive} onClick={props.onOpenAdmin} />
      )}
      {showDownloadApps && <TopItem icon={<Download />} label="Download" onClick={() => setDownloadAppsOpen(true)} />}
    </SidebarMenu>
  );

  // On a phone the header (logo, sections, search) scrolls away with the list; only the foot stays.
  const header = (
    <SidebarHeader
      className={cn(
        "phone:h-auto phone:shrink-0 phone:px-0 phone:pb-1 phone:pt-0 group-data-[collapsible=icon]:h-14 group-data-[collapsible=icon]:!p-0",
        // The Tasks | Messages switch sits under the search field, so the header grows to hold it.
        props.zoneEnabled && !panel ? "h-auto min-h-14" : "h-14",
        panel && "h-auto min-h-0 gap-0 !pt-0",
        // Desktop app: taller header = taller window-drag band above the search
        // field, and room for the logo row to sit beside the traffic lights.
        // The whole header drags the window; interactive children opt out.
        desktopApp && "app-region-drag",
      )}
    >
      <SidebarHeaderRow />
      {/* The phone's row of sections already names the open one. */}
      {panel && !isMobile && <NavPanelTitleRow section={panel} desktopApp={desktopApp} />}
      {props.mobileRail}
      <button
        type="button"
        aria-label={searchLabel}
        onClick={focusSearch}
        className={cn(
          "mx-auto mt-2 hidden size-8 not-phone:pointer-coarse:size-10 items-center justify-center rounded-md group-data-[collapsible=icon]:flex group-data-[collapsible=icon]:hover:bg-sidebar-accent phone:hidden",
          desktopApp && "app-region-no-drag",
        )}
      >
        <Search className="size-4" />
      </button>
      <div
        data-sidebar-search
        className={cn(
          "relative min-w-0 px-2 pb-1 phone:pb-0 group-data-[collapsible=icon]:hidden",
          searchless && "hidden",
        )}
      >
        <Search
          data-sidebar-search-icon
          className={cn(
            "pointer-events-none absolute left-4.5 phone:left-[22px] phone:top-1/2! not-phone:pointer-coarse:top-5 size-3.5 not-phone:pointer-coarse:size-4 -translate-y-1/2 text-muted-foreground",
            // The field is 28px tall here: its centre is 14px down, not 16.
            panel ? "top-3.5" : "top-4",
          )}
        />
        <SidebarInput
          ref={searchRef}
          aria-label={searchLabel}
          placeholder={searchLabel}
          value={props.query}
          onChange={(event) => props.setQuery(event.target.value)}
          className={cn(
            "pl-8! pr-7! phone:h-11 phone:rounded-full phone:pl-10! phone:pr-9! not-phone:pointer-coarse:h-10! not-phone:pointer-coarse:pl-9! not-phone:pointer-coarse:pr-10! not-phone:pointer-coarse:text-base!",
            desktopApp && "app-region-no-drag",
          )}
        />
        {props.query && (
          <button
            type="button"
            aria-label="Clear search"
            onClick={props.clearQuery}
            className={cn(
              "absolute right-3.5 top-1.5 phone:right-0 phone:top-1/2! phone:-translate-y-1/2 not-phone:pointer-coarse:right-2 not-phone:pointer-coarse:top-0 flex size-5 phone:size-11 not-phone:pointer-coarse:size-10 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
              desktopApp && "app-region-no-drag",
            )}
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>
      {props.zoneEnabled && !panel && (
        <SidebarZoneSwitch
          zone={props.zone}
          counts={props.zoneCounts}
          onSelect={props.onSelectZone}
          className={cn(desktopApp && "app-region-no-drag")}
        />
      )}
    </SidebarHeader>
  );

  return (
    <Sidebar
      collapsible={panel ? "offcanvas" : "icon"}
      // The Admin panel wears the Admin theme with the Admin page beside it.
      className={cn(
        "group/rail",
        !panel && "md:pt-[calc(3.5rem+var(--app-inset-top))]",
        panel === "admin" && ADMIN_THEME_CLASS,
      )}
      onClick={(event) => {
        if (sidebarState !== "collapsed") return;
        if ((event.target as HTMLElement).closest("button, a, input, [role='button']")) return;
        toggleSidebar();
      }}
    >
      {!isMobile && header}
      <SidebarContent className="personal-rail-scroll md:pt-0 phone:pt-0">
        {isMobile && header}
        {props.isImpersonating && (
          <SidebarGroup className="border-b border-sidebar-border group-data-[collapsible=icon]:hidden">
            <div className="rounded-md border border-warning/30 bg-warning/10 px-2.5 py-2 text-warning">
              <span className="text-xs font-semibold uppercase tracking-wide">Impersonating</span>
              <div className="mt-1 truncate text-xs">{displayEmail(props.user.email)}</div>
              {props.impersonatorEmail && (
                <div className="truncate text-xs text-warning/80">From {props.impersonatorEmail}</div>
              )}
              {props.impersonationError && (
                <div className="mt-1 text-xs text-warning/90">{props.impersonationError}</div>
              )}
              <button
                type="button"
                onClick={() => void props.stopImpersonating().then(props.onInternalNavigation)}
                className="mt-2 min-h-8 w-full rounded-md border border-warning/30 px-2 text-left text-xs font-medium"
              >
                Return to admin
              </button>
            </div>
          </SidebarGroup>
        )}
        <SidebarGroup className={cn("personal-sidebar-primary", !props.zoneEnabled && "-mt-2")}>
          <SidebarGroupContent>
            {ownPanel ? (
              // A panel that owns its body brings its own landmark and list.
              props.panelBody
            ) : (
              <SidebarMenu>
                {messagesZone ? (
                  props.messagesRail
                ) : (
                  <>
                    {panel && <TopItem icon={<Plus />} label="New task" onClick={props.onNewTask} />}
                    {panel && props.myTasksRail ? (
                      props.myTasksRail
                    ) : (
                      <TopItem
                        icon={<LayoutDashboard />}
                        label="My tasks"
                        active={props.homeActive}
                        onClick={props.onOpenHome}
                      />
                    )}
                    {panel && (
                      <TopItem
                        icon={<CalendarClock />}
                        label="Scheduled"
                        active={props.scheduledActive}
                        onClick={props.onOpenScheduled}
                      />
                    )}
                    {!panel && <TopItem icon={<Plus />} label="New task" onClick={props.onNewTask} />}
                    {(panel || props.zoneEnabled) && props.pinnedRail}
                    {props.recentsRail}
                    {props.projectsRail}
                  </>
                )}
              </SidebarMenu>
            )}
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter className="not-phone:pb-[max(0.5rem,var(--app-inset-bottom))]">
        {!panel && secondaryNavigation}
        {showDownloadApps && !panel && (
          <DownloadAppsDialog open={downloadAppsOpen} onOpenChange={setDownloadAppsOpen} />
        )}
        {/* Explore hides only the credit block for its own low-balance notice; the trial meter shows on every page. */}
        <SidebarTrialMeter onInternalNavigation={props.onInternalNavigation} />
        {(!panel || isMobile) && (
          <SidebarMenu>
            <UserMenuItem
              user={props.user}
              showBillingStatus={props.showBillingStatus}
              onOpenSkills={props.onOpenSkills}
              onOpenTools={props.onOpenTools}
              onOpenFeedback={props.onOpenFeedback}
              onOpenScheduled={props.onOpenScheduled}
              skillsActive={props.skillsActive}
              toolsActive={props.toolsActive}
              feedbackActive={props.feedbackActive}
              scheduledActive={props.scheduledActive}
              onInternalNavigation={props.onInternalNavigation}
            />
          </SidebarMenu>
        )}
      </SidebarFooter>
    </Sidebar>
  );
}

export interface PersonalProjectsRailProps {
  activeProjectId: string | null;
  activeTaskId: string | null;
  projectsActive: boolean;
  projectsCollapsed: boolean;
  setProjectsCollapsed: (collapsed: boolean) => void;
  query: string;
  searchMatches: SidebarNavigationSearchMatch[];
  searchLoading: boolean;
  searchError: string | null;
  searchHasMore: boolean;
  onSearchMore: () => void;
  onClearSearch: () => void;
  onSearchProject: (id: string) => void;
  onSearchChat: (match: SidebarNavigationSearchMatch) => void;
  /** Whether a search also lists matching teammates (chat on for the team); a tap opens the DM with them. */
  peopleSearchEnabled: boolean;
  onSearchPersonOpened: () => void;
  initialLoading: boolean;
  showSlowLoadingCopy: boolean;
  error: string | null;
  projects: SidebarNavigationProject[];
  orderedProjects: SidebarNavigationProject[];
  expansion: RailProjectExpansionState;
  archivedChatIds: ReadonlySet<string>;
  expandedHistoryProjectIds: readonly string[];
  readAt: InboxReadAtMap;
  favoriteProjectIds: readonly string[];
  projectPaging: Record<string, { error: string | null } | undefined>;
  hasMoreProjects: boolean;
  refreshing: boolean;
  refreshError: string | null;
  onOpenProjects: () => void;
  onCreateProject: () => void;
  onRetryInitial: () => void;
  onSelectProject: (id: string) => void;
  onRenameProject: (id: string, name: string) => Promise<void>;
  onDeleteProject: (id: string) => Promise<void>;
  onToggleFavorite: (id: string) => Promise<void>;
  onNewChat: (projectId?: string) => void;
  onNewTab: (project: SidebarNavigationProject, options?: { background?: boolean }) => void;
  /** Opens a chat in an in-app tab; `background` (middle-click) keeps the current tab in front. */
  onOpenChatInTab: (chat: { id: string; title: string }, options?: { background?: boolean }) => void;
  onToggleProject: (id: string, expanded: boolean) => void;
  onSelectChat: (chat: SidebarNavigationChat) => void;
  onArchiveChat: (id: string, title?: string) => void;
  onRenameChat: (id: string, title: string) => Promise<void>;
  onMarkChatUnread: (id: string) => void;
  onShowMoreChats: (projectId: string) => void;
  onShowFewerChats: (projectId: string) => void;
  onLoadMoreProjects: () => void;
  onRetryRefresh: () => void;
}

export function PersonalProjectsRail(props: PersonalProjectsRailProps) {
  const displayOpen = !props.projectsCollapsed || Boolean(props.query.trim());
  return (
    <Collapsible asChild open={displayOpen}>
      <SidebarMenuItem>
        {/* Header row only: hovering the project list below must not highlight the header. */}
        <div className="group/projects-head relative">
          <SidebarMenuButton
            tooltip="Projects"
            isActive={props.projectsActive}
            onClick={props.onOpenProjects}
            className="pr-12 group-hover/projects-head:bg-sidebar-accent group-hover/projects-head:text-sidebar-accent-foreground phone:h-11 phone:pr-24 phone:text-sm phone:data-[active=true]:bg-transparent not-phone:pointer-coarse:h-10 not-phone:pointer-coarse:pr-20 not-phone:pointer-coarse:text-sm [&>svg]:size-3.5 phone:[&>svg]:size-4 not-phone:pointer-coarse:[&>svg]:size-4"
          >
            <Folder />
            <span className="truncate group-data-[collapsible=icon]:hidden">Projects</span>
          </SidebarMenuButton>
          {/* Always shown, like the Recents "+", in the label colour. On phones both targets sit side by side
              without overlap ("+" 44px, chevron 40px reaching the row edge); the "+" glyph sits at its target's
              right edge to keep them close.
              `!` because Mira's button size and ghost-hover rules sit outside the utilities layer. */}
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Create project"
                onClick={props.onCreateProject}
                className="absolute right-6.5 top-1 phone:right-12 phone:top-0.5 phone:size-11! phone:justify-end! phone:pr-0 not-phone:pointer-coarse:right-10 not-phone:pointer-coarse:top-0 not-phone:pointer-coarse:size-10! text-sidebar-foreground transition-[background-color,color] duration-150 hover:bg-sidebar-accent! hover:text-sidebar-foreground! group-data-[collapsible=icon]:hidden"
              >
                <Plus className="size-3.5 phone:size-5 not-phone:pointer-coarse:size-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">Create project</TooltipContent>
          </Tooltip>
          <CollapsibleTrigger asChild>
            <button
              type="button"
              aria-label={displayOpen ? "Collapse Projects" : "Expand Projects"}
              className="absolute right-1 top-1 phone:right-1 phone:top-0 not-phone:pointer-coarse:right-0 not-phone:pointer-coarse:top-0 flex size-5 phone:size-11 not-phone:pointer-coarse:size-10 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground phone:hover:bg-transparent focus-visible:ring-2 focus-visible:ring-sidebar-ring group-data-[collapsible=icon]:hidden"
              onClick={() => props.setProjectsCollapsed(!props.projectsCollapsed)}
            >
              <ChevronRight
                className={cn(
                  "size-3.5 phone:size-4.5 not-phone:pointer-coarse:size-4 transition-transform",
                  displayOpen && "rotate-90",
                )}
              />
            </button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent>
          <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
            {props.query.trim() ? (
              <SearchResults
                query={props.query}
                peopleEnabled={props.peopleSearchEnabled}
                onPersonOpened={props.onSearchPersonOpened}
                matches={props.searchMatches}
                loading={props.searchLoading}
                error={props.searchError}
                hasMore={props.searchHasMore}
                onMore={props.onSearchMore}
                onClear={props.onClearSearch}
                onProject={props.onSearchProject}
                onChat={props.onSearchChat}
              />
            ) : (
              <ProjectRows {...props} />
            )}
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}

/** The other person on a task a person assigned, who leads its rail row instead of the agent. */
function useAssignedRowLead(chat: AssignedTaskSource) {
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  return assignedTaskRowLead(chat, viewerId);
}

/** The participants beside the title, less the person who already leads the row. */
function withoutLead(participants: ChatParticipant[], lead: { id: string | null } | null): ChatParticipant[] {
  return lead?.id ? participants.filter((participant) => participant.userId !== lead.id) : participants;
}

export interface RecentRailTask extends AssignedTaskSource {
  id: string;
  title: string | null;
  brief: string;
  createdAt: string;
  lastActivityAt?: string | null;
  /** Newest message instant; what the unread marker compares against. */
  contentAt?: string | null | undefined;
  provider?: AgentProvider | null;
  sessionStatus?: AgentSessionStatus | null;
  status: string;
  participants: ChatParticipant[];
  externalOrigin?: ExternalOrigin | null | undefined;
  clientName?: string | null | undefined;
}

interface PersonalRecentsRailProps {
  /** Under the Tasks tab the rail's rows are tasks; the plain sidebar (no chat v1) keeps calling them chats. */
  tasks?: boolean;
  recentsActive: boolean;
  recentsCollapsed: boolean;
  setRecentsCollapsed: (collapsed: boolean) => void;
  onOpenRecents: () => void;
  recentTasks: RecentRailTask[];
  /** Unread chats in the whole Recents scope, not only the rows shown. */
  unreadCount: number;
  activeTaskId: string | null;
  readAt: InboxReadAtMap;
  onSelectRecentTask: (task: RecentRailTask) => void;
  onRenameRecentTask: (id: string, title: string) => Promise<void>;
  onArchiveChat: (id: string, title?: string) => void;
  onMarkRecentUnread: (id: string) => void;
  onOpenRecentTaskInTab: (task: { id: string; title: string }, options?: { background?: boolean }) => void;
}

export function PersonalRecentsRail(props: PersonalRecentsRailProps) {
  const open = !props.recentsCollapsed;
  const needsYou = useNeedsYou();
  // With chat v1 the badge is what waits on the reader in tasks (the Messages tab carries the people's side).
  const badgeCount = needsYou.enabled ? needsYou.byZone.tasks : props.unreadCount;
  return (
    <Collapsible asChild open={open}>
      <SidebarMenuItem>
        <RailSectionHeader
          icon={<Clock />}
          label="Recents"
          tooltip="Recents"
          open={open}
          onToggle={(next) => props.setRecentsCollapsed(!next)}
          active={props.recentsActive}
          onOpen={props.onOpenRecents}
          count={badgeCount}
          countLabel={`${badgeCount} ${needsYou.enabled ? "need you" : "unread"}`}
        />
        <CollapsibleContent>
          <SidebarMenuSub className="mx-0 translate-x-0 border-l-0 px-0 phone:pl-1">
            <MixedRecents
              people="with-agent"
              empty={
                <RailMessage className="phone:pl-7!">{props.tasks ? "No recent tasks" : "No recent chats"}</RailMessage>
              }
              items={props.recentTasks}
              renderRow={(row) => <PeopleRailRow row={row} keepSection="tasks" />}
              renderLegacy={(task, _index, chatRow) => {
                const active = task.id === props.activeTaskId;
                return (
                  <RecentChatRow
                    tasks={props.tasks ?? false}
                    key={task.id}
                    task={task}
                    active={active}
                    muted={chatRow?.muted ?? false}
                    needsInput={chatRow?.state === "needs_input"}
                    unread={
                      !chatRow?.muted &&
                      !active &&
                      (chatRow?.unread ??
                        isTaskUnread(
                          {
                            id: task.id,
                            createdAt: task.createdAt,
                            lastActivityAt: task.lastActivityAt ?? task.createdAt,
                            contentAt: task.contentAt ?? null,
                          },
                          props.readAt,
                        ))
                    }
                    onSelect={() => props.onSelectRecentTask(task)}
                    onRename={(title) => props.onRenameRecentTask(task.id, title)}
                    onArchive={() => props.onArchiveChat(task.id, task.title ?? undefined)}
                    onMarkUnread={() => props.onMarkRecentUnread(task.id)}
                    onOpenInTab={(title, background) =>
                      props.onOpenRecentTaskInTab({ id: task.id, title }, { background })
                    }
                  />
                );
              }}
            />
          </SidebarMenuSub>
        </CollapsibleContent>
      </SidebarMenuItem>
    </Collapsible>
  );
}

function RecentChatRow({
  tasks,
  task,
  active,
  unread,
  muted = false,
  needsInput = false,
  onSelect,
  onArchive,
  onRename,
  onMarkUnread,
  onOpenInTab,
}: {
  tasks: boolean;
  task: RecentRailTask;
  active: boolean;
  unread: boolean;
  muted?: boolean;
  needsInput?: boolean;
  onSelect: () => void;
  onArchive: () => void;
  onRename: (title: string) => Promise<void>;
  onMarkUnread: () => void;
  onOpenInTab: (title: string, background: boolean) => void;
}) {
  const title = task.title?.trim() || task.brief?.trim() || (tasks ? "Untitled task" : "Untitled chat");
  const assignedLead = useAssignedRowLead(task);
  // The rename field edits the stored title; the row shows it with readable paths.
  const rename = useRailRename(title, onRename);
  const label = displayPaths(title);
  const pin = useChatPin(task.id, "agent");
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <SidebarMenuSubItem
      className="group/chat"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
    >
      <div
        data-active={active}
        className="flex h-7 phone:h-11 not-phone:pointer-coarse:h-10 w-full min-w-0 items-center gap-1.5 rounded-md pl-2 pr-8 phone:pr-11 not-phone:pointer-coarse:pr-10 text-left text-xs phone:text-sm not-phone:pointer-coarse:text-sm hover:bg-sidebar-accent data-[active=true]:bg-sidebar-accent"
      >
        <ChatRowLeadingMark
          person={assignedLead}
          provider={task.provider}
          running={isRunning(task)}
          unread={unread}
          ringed
        />
        <InlineRailName
          value={label}
          ariaLabel={withClientTask(
            task.externalOrigin
              ? `Open ${label}, started from ${externalClientName(task.externalOrigin.clientLabel)}`
              : `Open ${label}`,
            task.clientName,
          )}
          onSelect={onSelect}
          onMiddleClick={() => onOpenInTab(title, true)}
          rename={rename}
          className={chatTitleVariants({ unread })}
          trailing={<ClientTaskLabel clientName={task.clientName} variant="icon" />}
        />
        {muted && <BellOff className="size-3 shrink-0 text-muted-foreground" aria-label="Muted" />}
        {needsInput && <span role="img" aria-label="Needs input" className="size-2 shrink-0 rounded-full bg-chart-1" />}
        <ExternalOriginBadge origin={task.externalOrigin} />
        <RailAvatarStack participants={toRailParticipants(withoutLead(task.participants, assignedLead))} />
        <ChatStateMarker provider={assignedLead ? null : task.provider} running={isRunning(task)} unread={unread} />
      </div>
      <div className="absolute right-1 top-1 phone:right-0 phone:top-0 not-phone:pointer-coarse:right-0 not-phone:pointer-coarse:top-0">
        <RailKebab
          label={`${label} actions`}
          hoverGroup="chat"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          actions={[
            {
              icon: <OpenInTabIcon />,
              label: "Open in new tab",
              onSelect: () => onOpenInTab(title, false),
              desktopOnly: true,
            },
            ...(pin.available
              ? [{ icon: pin.pinned ? <PinOff /> : <Pin />, label: pin.pinned ? "Unpin" : "Pin", onSelect: pin.toggle }]
              : []),
            { icon: <PencilIcon />, label: "Rename", onSelect: rename.start },
            { icon: <Circle />, label: "Mark as unread", onSelect: onMarkUnread },
            { icon: <Archive />, label: "Archive", onSelect: onArchive, separatorBefore: true },
          ]}
        />
      </div>
    </SidebarMenuSubItem>
  );
}

/**
 * A group, DM or followed thread in the Recents rail: the same height, type and menu as an agent
 * chat row (DESIGN-DELTA §1), led by the DM's face, a group's # or the thread's agent.
 */
export function PeopleRailRow({ row, keepSection }: { row: Row; keepSection?: NavSectionId }) {
  const navigate = useNavigate();
  const closeSidebar = useCloseSidebarForNavigation();
  const { pathname, search } = useLocation();
  const { refresh } = usePeopleRecents();
  const actions = usePeopleChatActions(row, refresh);
  const pin = useChatPin(row.id, row.kind);
  const [menuOpen, setMenuOpen] = useState(false);
  const title = peopleRowTitle(row);
  const unread = row.unread && !row.muted;
  const active = row.kind === "thread" ? search.includes(`thread=${row.id}`) : pathname === actions.href.split("?")[0];
  return (
    <SidebarMenuSubItem
      className="group/chat"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
    >
      <div
        data-active={active}
        className="flex h-7 phone:h-11 not-phone:pointer-coarse:h-10 w-full min-w-0 items-center gap-1.5 rounded-md pl-2 pr-9 phone:pr-11 not-phone:pointer-coarse:pr-10 text-left text-xs phone:text-sm not-phone:pointer-coarse:text-sm hover:bg-sidebar-accent data-[active=true]:bg-sidebar-accent"
      >
        <PeopleRowMark row={row} groupFaces />
        <InlineRailName
          value={title}
          ariaLabel={`Open ${title}`}
          onSelect={() => {
            navigate(actions.href, keepSection ? { state: keepSectionState(keepSection) } : undefined);
            // On a phone the sheet covers the chat that just opened.
            closeSidebar();
          }}
          onMiddleClick={actions.openInNewTab}
          suffix={row.parent && <span className="font-normal text-muted-foreground"> ↳ #{row.parent.title}</span>}
          className={chatTitleVariants({ unread })}
        />
        {row.muted && <BellOff className="size-3 shrink-0 text-muted-foreground" aria-label="Muted" />}
        {row.state === "needs_input" && (
          <span role="img" aria-label="Needs input" className="size-2 shrink-0 rounded-full bg-chart-1" />
        )}
        {row.state === "working" ? (
          <ChatStateMarker
            provider={(row.provider ?? row.agents?.[0] ?? null) as AgentProvider | null}
            running
            unread={false}
          />
        ) : (
          unread && <ChatUnreadDot />
        )}
      </div>
      <div className="absolute right-1 top-1 phone:right-0 phone:top-0 not-phone:pointer-coarse:right-0 not-phone:pointer-coarse:top-0">
        <RailKebab
          label={`${title} actions`}
          hoverGroup="chat"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          actions={[
            { icon: <OpenInTabIcon />, label: "Open in new tab", onSelect: actions.openInNewTab, desktopOnly: true },
            ...(pin.available
              ? [{ icon: pin.pinned ? <PinOff /> : <Pin />, label: pin.pinned ? "Unpin" : "Pin", onSelect: pin.toggle }]
              : []),
            ...(actions.rename ? [{ icon: <PencilIcon />, label: "Rename", onSelect: actions.rename }] : []),
            row.unread
              ? { icon: <MailOpen />, label: "Mark as read", onSelect: actions.markRead }
              : { icon: <Circle />, label: "Mark as unread", onSelect: actions.markUnread },
            ...(row.muted ? [] : [{ icon: <BellOff />, label: "Mute", onSelect: actions.mute }]),
            ...(actions.leave
              ? [{ icon: <LogOut />, label: "Leave group", onSelect: actions.leave, separatorBefore: true }]
              : []),
          ]}
        />
      </div>
      {actions.dialogs}
    </SidebarMenuSubItem>
  );
}

export function ProjectRows(
  props: PersonalProjectsRailProps & {
    /** The empty list's button: a new task when not given, none for null. */
    emptyAction?: null;
  },
) {
  return (
    <>
      {props.initialLoading && (
        <>
          <RailSkeleton />
          <RailSkeleton />
          <RailSkeleton />
          {props.showSlowLoadingCopy && <RailMessage>Still loading your projects…</RailMessage>}
        </>
      )}
      {props.error && props.projects.length === 0 && (
        <RailAction ariaLabel="Couldn't load your sidebar. Retry" onClick={props.onRetryInitial}>
          <span>Couldn't load your sidebar</span>
          <span className="ml-2 underline underline-offset-2">Retry</span>
        </RailAction>
      )}
      {props.orderedProjects.map((project) => (
        <ProjectRow key={project.id} project={project} rail={props} />
      ))}
      {!props.initialLoading && !props.error && props.projects.length === 0 && (
        <>
          <RailMessage>No projects here yet</RailMessage>
          <RailMessage>Projects you own or work in will appear here.</RailMessage>
          {props.emptyAction !== null && <RailAction onClick={() => props.onNewChat()}>New task</RailAction>}
        </>
      )}
      {props.hasMoreProjects && (
        <RailAction onClick={props.onLoadMoreProjects}>
          {props.refreshing ? "Loading…" : "Show more projects"}
        </RailAction>
      )}
      {props.refreshError && (
        <RailAction onClick={props.onRetryRefresh}>
          <span>Update failed</span>
          <span className="ml-2 underline underline-offset-2">Retry</span>
        </RailAction>
      )}
    </>
  );
}

export function ProjectRow({ project, rail }: { project: SidebarNavigationProject; rail: PersonalProjectsRailProps }) {
  const expanded = isRailProjectExpanded({
    projectId: project.id,
    active: project.id === rail.activeProjectId,
    hasQuery: false,
    expansion: rail.expansion,
  });
  const candidates = project.chats.filter((chat) => !rail.archivedChatIds.has(chat.id));
  const selected = rail.expandedHistoryProjectIds.includes(project.id)
    ? sortSidebarChatsByPriority(candidates, rail.readAt)
    : selectInitialSidebarChats(candidates, rail.readAt, rail.activeTaskId);
  const favorite = rail.favoriteProjectIds.includes(project.id);
  const showHiddenRunningActivity = project.hasRunningActivity && !selected.some(isRunning);
  const rename = useRailRename(project.name, (name) => rail.onRenameProject(project.id, name));
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  return (
    <SidebarMenuSubItem
      className="group/proj"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
    >
      <div className="relative group/projrow">
        <div
          className={cn(
            "flex h-7 phone:h-11 not-phone:pointer-coarse:h-10 items-center rounded-md pr-20",
            project.id === rail.activeProjectId && "bg-sidebar-accent",
          )}
        >
          <div className="flex h-7 phone:h-11 not-phone:pointer-coarse:h-10 min-w-0 flex-1 items-center gap-1.5 px-2 text-xs phone:text-sm not-phone:pointer-coarse:text-sm">
            <ChatStateMarker provider={null} running={showHiddenRunningActivity} unread={false} />
            <InlineRailName
              value={project.name}
              ariaLabel={withClientTask(`Open ${project.name}`, project.clientName)}
              canRename={project.canRename}
              onSelect={() => rail.onSelectProject(project.id)}
              onMiddleClick={() => rail.onNewTab(project, { background: true })}
              rename={rename}
              trailing={<ClientTaskLabel clientName={project.clientName} variant="icon" />}
            />
          </div>
        </div>
        {/* Phones: the kebab glyph lines up with the Projects header "+" column; targets stay 44/40px, no overlap. */}
        <div className="absolute right-1 top-1 phone:right-0 phone:top-0 not-phone:pointer-coarse:right-0 not-phone:pointer-coarse:top-0 flex items-center gap-0.5 phone:gap-0 not-phone:pointer-coarse:gap-0">
          <RailKebab
            label={`${project.name} actions`}
            hoverGroup="projrow"
            className="phone:justify-end phone:pr-0.5"
            open={menuOpen}
            onOpenChange={setMenuOpen}
            actions={[
              { icon: <Plus />, label: "New chat", onSelect: () => rail.onNewChat(project.id) },
              {
                icon: <OpenInTabIcon />,
                label: "Open in new tab",
                onSelect: () => rail.onNewTab(project),
                desktopOnly: true,
              },
              ...(project.canRename ? [{ icon: <PencilIcon />, label: "Rename", onSelect: rename.start }] : []),
              {
                icon: <Pin className={cn(favorite && "fill-current")} />,
                label: favorite ? "Unpin" : "Pin",
                onSelect: () =>
                  void rail
                    .onToggleFavorite(project.id)
                    .catch(() => toast.error("Couldn't update the pin. Try again.")),
              },
              {
                icon: <TrashIcon />,
                label: "Delete",
                onSelect: () => setConfirmDeleteOpen(true),
                separatorBefore: true,
                destructive: true,
              },
            ]}
          />
          <button
            type="button"
            aria-label={favorite ? `Unpin ${project.name}` : `Pin ${project.name}`}
            aria-pressed={favorite}
            onClick={() =>
              void rail.onToggleFavorite(project.id).catch(() => toast.error("Couldn't update the pin. Try again."))
            }
            className={cn(
              "flex size-5 phone:size-6 not-phone:pointer-coarse:size-6 items-center justify-center rounded-sm text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-sidebar-ring group-hover/projrow:opacity-100 phone:order-first not-phone:pointer-coarse:order-first",
              favorite ? "text-foreground opacity-100" : "opacity-0 phone:hidden not-phone:pointer-coarse:hidden",
            )}
          >
            <Pin className={cn("size-3.5", favorite && "fill-current")} />
          </button>
          <button
            type="button"
            aria-label={expanded ? `Hide chats in ${project.name}` : `Show chats in ${project.name}`}
            aria-expanded={expanded}
            onClick={() => rail.onToggleProject(project.id, expanded)}
            className="flex size-5 phone:h-11 phone:w-10 not-phone:pointer-coarse:size-10 items-center justify-center phone:justify-end! phone:pr-2.5 rounded-sm text-muted-foreground outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring"
          >
            <ChevronRight
              className={cn(
                "size-3.5 phone:size-4.5 not-phone:pointer-coarse:size-4 transition-transform",
                expanded && "rotate-90",
              )}
            />
          </button>
        </div>
      </div>
      {expanded && (
        <SidebarMenuSub className="ml-4 mr-0 translate-x-0 border-l-0 px-0">
          {selected.map((chat) => {
            const active = chat.id === rail.activeTaskId;
            return (
              <ChatRow
                key={chat.id}
                chat={chat}
                active={active}
                unread={
                  !active &&
                  isTaskUnread(
                    {
                      id: chat.id,
                      createdAt: chat.activityAt,
                      lastActivityAt: chat.activityAt,
                      contentAt: chat.contentAt ?? null,
                    },
                    rail.readAt,
                  )
                }
                onSelect={() => rail.onSelectChat(chat)}
                onArchive={() => rail.onArchiveChat(chat.id, chat.title ?? undefined)}
                onRename={(title) => rail.onRenameChat(chat.id, title)}
                onMarkUnread={() => rail.onMarkChatUnread(chat.id)}
                onOpenInTab={(title, background) => rail.onOpenChatInTab({ id: chat.id, title }, { background })}
              />
            );
          })}
          {selected.length === 0 && <RailMessage className="phone:pl-3!">No chats yet</RailMessage>}
          {(project.chatsHasMore ||
            candidates.length > selected.length ||
            rail.expandedHistoryProjectIds.includes(project.id)) && (
            <RailAction
              onClick={() =>
                rail.expandedHistoryProjectIds.includes(project.id)
                  ? rail.onShowFewerChats(project.id)
                  : rail.onShowMoreChats(project.id)
              }
            >
              {rail.expandedHistoryProjectIds.includes(project.id) ? "Show fewer" : "View more chats"}
            </RailAction>
          )}
          {rail.projectPaging[project.id]?.error && (
            <RailAction onClick={() => rail.onShowMoreChats(project.id)}>
              <span>Couldn't load more chats</span>
              <span className="ml-1">· Retry</span>
            </RailAction>
          )}
        </SidebarMenuSub>
      )}
      <ConfirmDialog
        open={confirmDeleteOpen}
        onOpenChange={setConfirmDeleteOpen}
        title={`Delete "${project.name}"?`}
        description="It will be archived and removed from your projects list."
        confirmLabel="Delete"
        destructive
        onConfirm={() =>
          void rail.onDeleteProject(project.id).catch(() => toast.error("Couldn't delete project. Try again."))
        }
      />
    </SidebarMenuSubItem>
  );
}

type TopItemProps = {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
} & ({ onClick: () => void; href?: never } | { href: string; onClick?: never });

export function TopItem({ icon, label, active, onClick, href }: TopItemProps) {
  const content = (
    <>
      {icon}
      <span className="truncate group-data-[collapsible=icon]:hidden">{label}</span>
    </>
  );

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild={href !== undefined}
        isActive={active ?? false}
        onClick={onClick}
        tooltip={label}
        className="[&>svg]:size-3.5 phone:h-11 phone:text-sm phone:[&>svg]:size-4 not-phone:pointer-coarse:h-10 not-phone:pointer-coarse:text-sm not-phone:pointer-coarse:[&>svg]:size-4"
      >
        {href !== undefined ? <a href={href}>{content}</a> : content}
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

function ChatRow({
  chat,
  active,
  unread,
  onSelect,
  onArchive,
  onRename,
  onMarkUnread,
  onOpenInTab,
}: {
  chat: SidebarNavigationChat;
  active: boolean;
  unread: boolean;
  onSelect: () => void;
  onArchive: () => void;
  onRename: (title: string) => Promise<void>;
  onMarkUnread: () => void;
  onOpenInTab: (title: string, background: boolean) => void;
}) {
  const title = labelFor(chat);
  const assignedLead = useAssignedRowLead(chat);
  // The rename field edits the stored title; the row shows it with readable paths.
  const rename = useRailRename(title, onRename);
  const label = displayPaths(title);
  const pin = useChatPin(chat.id, "agent");
  const [menuOpen, setMenuOpen] = useState(false);
  return (
    <SidebarMenuSubItem
      className="group/chat"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        setMenuOpen(true);
      }}
    >
      <div
        data-active={active}
        className="flex h-7 phone:h-11 not-phone:pointer-coarse:h-10 w-full min-w-0 items-center gap-1.5 rounded-md pl-2 pr-8 phone:pr-11 not-phone:pointer-coarse:pr-10 text-left text-xs phone:text-sm not-phone:pointer-coarse:text-sm hover:bg-sidebar-accent data-[active=true]:bg-sidebar-accent"
      >
        <ChatRowLeadingMark
          person={assignedLead}
          provider={chat.provider}
          running={isRunning(chat)}
          unread={unread}
          ringed
        />
        <InlineRailName
          value={label}
          ariaLabel={`Open ${label}`}
          onSelect={onSelect}
          onMiddleClick={() => onOpenInTab(title, true)}
          rename={rename}
          className={chatTitleVariants({ unread })}
        />
        <RailAvatarStack participants={toRailParticipants(withoutLead(chat.participants, assignedLead))} />
        <ChatStateMarker provider={assignedLead ? null : chat.provider} running={isRunning(chat)} unread={unread} />
      </div>
      <div className="absolute right-1 top-1 phone:right-0 phone:top-0 not-phone:pointer-coarse:right-0 not-phone:pointer-coarse:top-0">
        <RailKebab
          label={`${label} actions`}
          hoverGroup="chat"
          open={menuOpen}
          onOpenChange={setMenuOpen}
          actions={[
            {
              icon: <OpenInTabIcon />,
              label: "Open in new tab",
              onSelect: () => onOpenInTab(title, false),
              desktopOnly: true,
            },
            ...(pin.available
              ? [{ icon: pin.pinned ? <PinOff /> : <Pin />, label: pin.pinned ? "Unpin" : "Pin", onSelect: pin.toggle }]
              : []),
            { icon: <PencilIcon />, label: "Rename", onSelect: rename.start },
            { icon: <Circle />, label: "Mark as unread", onSelect: onMarkUnread },
            { icon: <Archive />, label: "Archive", onSelect: onArchive, separatorBefore: true },
          ]}
        />
      </div>
    </SidebarMenuSubItem>
  );
}

/** A row button's name with the client marker inside it: the marker's words join the name. */
function withClientTask(ariaLabel: string, clientName: string | null | undefined): string {
  const client = clientTaskLabel(clientName);
  return client ? `${ariaLabel}, ${client}` : ariaLabel;
}

function InlineRailName({
  value,
  ariaLabel,
  onSelect,
  rename,
  canRename = true,
  onMiddleClick,
  suffix,
  className,
  trailing,
}: {
  value: string;
  ariaLabel: string;
  onSelect: () => void;
  /** Middle-click opens the row in a background in-app tab. */
  onMiddleClick?: () => void;
  /** Omitted for rows renamed elsewhere (people chats rename through their own dialog). */
  rename?: ReturnType<typeof useInlineRename>;
  canRename?: boolean;
  /** Muted context after the name, e.g. a thread's parent chat. It is part of the name's text and truncates with it. */
  suffix?: React.ReactNode;
  className?: string;
  /**
   * A non-interactive marker right after the name's text (the client marker), inside the button so
   * it stays beside the name and a click on it opens the row. A long name truncates before it.
   * The button's `ariaLabel` has to say what it says.
   */
  trailing?: React.ReactNode;
}) {
  if (rename?.editing) {
    return (
      <input
        aria-label={`Rename ${value}`}
        {...rename.inputProps}
        className={cn(INLINE_RENAME_INPUT_CLASS, "h-full min-w-0 flex-1 text-left")}
      />
    );
  }
  return (
    <button
      type="button"
      aria-label={ariaLabel}
      onClick={onSelect}
      {...(onMiddleClick ? middleClickProps(onMiddleClick) : {})}
      {...(rename && canRename
        ? {
            onDoubleClick: (event: React.MouseEvent<HTMLButtonElement>) => {
              event.preventDefault();
              event.stopPropagation();
              rename.start();
            },
          }
        : {})}
      className={cn("flex h-full min-w-0 flex-1 items-center gap-1 text-left", className)}
    >
      <span className="min-w-0 truncate">
        {value}
        {suffix}
      </span>
      {trailing}
    </button>
  );
}

// Wire an inline-rename controller from a row's own state: the name field and
// the kebab "Rename" item both drive the same in-place editor.
function useRailRename(value: string, onRename: (next: string) => Promise<void>) {
  return useInlineRename({
    value,
    onSubmit: (next) =>
      void onRename(next).catch((error: unknown) =>
        toast.error(renameFailureMessage(error, "Couldn’t rename. Try again.")),
      ),
  });
}

interface RailMenuAction {
  icon: React.ReactNode;
  label: string;
  onSelect: () => void;
  separatorBefore?: boolean;
  destructive?: boolean;
  /** Hidden on phones, e.g. "Open in new tab": phones have no tab strip, so the tab would be invisible. */
  desktopOnly?: boolean;
}

// Hover-revealed three-dots menu that consolidates a row's actions (rename,
// new chat, favorite, archive, mark unread) into one control instead of a
// cluster of inline icon buttons. Stays visible while its menu is open.
function RailKebab({
  label,
  actions,
  hoverGroup,
  className,
  open,
  onOpenChange,
}: {
  label: string;
  actions: RailMenuAction[];
  hoverGroup: "chat" | "projrow";
  className?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { isMobile } = useSidebar();
  const visibleActions = isMobile ? actions.filter((action) => !action.desktopOnly) : actions;
  return (
    <DropdownMenu modal={false} {...(open !== undefined ? { open, onOpenChange } : {})}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          className={cn(
            "flex size-5 phone:size-11 not-phone:pointer-coarse:size-10 items-center justify-center rounded-sm text-muted-foreground opacity-0 outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-sidebar-ring data-[state=open]:opacity-100 phone:opacity-100 not-phone:pointer-coarse:opacity-100",
            hoverGroup === "projrow" ? "group-hover/projrow:opacity-100" : "group-hover/chat:opacity-100",
            className,
          )}
        >
          <EllipsisVertical className="size-3.5 phone:size-4.5 not-phone:pointer-coarse:size-4" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={4}
        className="w-auto min-w-52"
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {visibleActions.flatMap((action) => {
          const item = (
            <DropdownMenuItem
              key={action.label}
              onSelect={action.onSelect}
              {...(action.destructive ? { variant: "destructive" as const } : {})}
              className={cn(
                "gap-2 [&>svg]:size-3.5 phone:min-h-11! phone:text-sm not-phone:pointer-coarse:min-h-10! not-phone:pointer-coarse:text-sm not-phone:pointer-coarse:[&>svg]:size-4",
                action.destructive && "text-destructive focus:text-destructive",
              )}
            >
              {action.icon}
              <span className="flex-1 whitespace-nowrap">{action.label}</span>
            </DropdownMenuItem>
          );
          return action.separatorBefore ? [<DropdownMenuSeparator key={`${action.label}-sep`} />, item] : [item];
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function RailMessage({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <SidebarMenuSubItem>
      <span
        className={cn(
          "block px-2 py-1 text-xs phone:text-sm not-phone:pointer-coarse:text-sm text-muted-foreground",
          className,
        )}
      >
        {children}
      </span>
    </SidebarMenuSubItem>
  );
}

export function RailAction({
  children,
  onClick,
  ariaLabel,
  className,
}: {
  children: React.ReactNode;
  onClick: () => void;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <SidebarMenuSubItem>
      <button
        type="button"
        aria-label={ariaLabel}
        onClick={onClick}
        className={cn(
          "h-7 phone:h-11 not-phone:pointer-coarse:h-10 w-full rounded-md px-2 text-left text-xs phone:text-sm not-phone:pointer-coarse:text-sm text-muted-foreground outline-none hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring",
          className,
        )}
      >
        {children}
      </button>
    </SidebarMenuSubItem>
  );
}

export function RailSkeleton() {
  return (
    <SidebarMenuSubItem>
      <span aria-hidden className="mx-2 my-1 block h-6 rounded-md bg-muted" />
    </SidebarMenuSubItem>
  );
}

export function SearchResults({
  query,
  peopleEnabled,
  onPersonOpened,
  matches,
  loading,
  error,
  hasMore,
  onMore,
  onClear,
  onProject,
  onChat,
  tasks = false,
}: {
  /** Results shown under Tasks: chats read as tasks there. */
  tasks?: boolean;
  matches: SidebarNavigationSearchMatch[];
  loading: boolean;
  error: string | null;
  hasMore: boolean;
  onMore: () => void;
  onClear: () => void;
  onProject: (id: string) => void;
  onChat: (match: SidebarNavigationSearchMatch) => void;
  query: string;
  peopleEnabled: boolean;
  onPersonOpened: () => void;
}) {
  const people = useSidebarPeople(query, peopleEnabled);
  const peopleResults = <SidebarPeopleResults {...people} onOpened={onPersonOpened} />;
  const noPeople = people.people.length === 0 && people.state === "ready";
  if (loading && matches.length === 0 && noPeople) return <RailMessage>Searching…</RailMessage>;
  if (error && noPeople) return <RailMessage>Search failed. Try again.</RailMessage>;
  if (matches.length === 0 && noPeople)
    return (
      <RailAction onClick={onClear}>
        <span>
          {tasks
            ? peopleEnabled
              ? "No matching tasks, projects, or people"
              : "No matching tasks or projects"
            : peopleEnabled
              ? "No matching projects, chats, or people"
              : "No matching projects or chats"}
        </span>
        <span className="ml-1">Clear search</span>
      </RailAction>
    );
  return (
    <>
      {error && <RailMessage>Search failed. Try again.</RailMessage>}
      {/* Holds the projects-and-chats place while they load, so People below does not jump when they land. */}
      {loading && matches.length === 0 && !error && <RailMessage>Searching…</RailMessage>}
      {matches.map((match) => (
        <SidebarMenuSubItem key={`${match.kind}-${match.id}`}>
          <button
            type="button"
            onClick={() => (match.kind === "project" ? onProject(match.projectId) : onChat(match))}
            className="flex h-7 phone:h-11 not-phone:pointer-coarse:h-10 w-full items-center gap-2 rounded-md px-2 text-left text-xs phone:text-sm not-phone:pointer-coarse:text-sm hover:bg-sidebar-accent"
          >
            {match.kind === "project" ? (
              <Folder className="size-3.5 phone:size-4 not-phone:pointer-coarse:size-4" />
            ) : (
              <Clock className="size-3.5 phone:size-4 not-phone:pointer-coarse:size-4" />
            )}
            <span className="truncate">{displayPaths(match.label || (tasks ? "Untitled task" : "Untitled chat"))}</span>
          </button>
        </SidebarMenuSubItem>
      ))}
      {hasMore && <RailAction onClick={onMore}>Show more results</RailAction>}
      {peopleResults}
    </>
  );
}

function labelFor(chat: SidebarNavigationChat): string {
  return chat.title?.trim() || "Untitled chat";
}
