import {
  ArrowBigUpIcon,
  ChevronDownIcon,
  Columns2Icon,
  CornerDownLeftIcon,
  FolderIcon,
  GlobeIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PuzzleIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { buildAgentToolsPath, projectAppsTitle, readAgentToolsAppsPath } from "@/lib/agent-tools-routes";
import { isChatV1Enabled } from "@/lib/chat-v1";
import { focusedChatTabId } from "@/lib/chat-view-tabs";
import { rememberLastProject } from "@/lib/last-project";
import { chatTabTarget, openNewChatTab } from "@/lib/tab-targets";
import { type SidebarNavigationSearchMatch, searchSidebarNavigation } from "../../api/sidebar-navigation";
import { useAuthStore } from "../../stores/auth-store";
import { useChatViewsStore } from "../../stores/chat-views-store";
import { useInboxReadStore } from "../../stores/inbox-read-store";
import { useProjectStore } from "../../stores/project-store";
import { type TabTarget, useTabsStore } from "../../stores/tabs-store";
import { type Task, useTaskStore } from "../../stores/task-store";
import { NEW_TAB_URL } from "../browser/browser-address";
import { browserTabsShown, openBrowserUrl } from "../browser/browser-tabs";
import { PeopleCommandGroup, peopleAwareFilter } from "../chats/people-command-group";
import { chatPersonLabel } from "../chats/people-search";
import { PlusIcon } from "../icons";
import { ChatRowLeadingMark, ChatStateMarker, chatTitleVariants } from "../project/chat-status-marker";
import { selectRecentRailTasks } from "../project/sidebar-navigation-helpers";
import { useSidebarPeople } from "../project/sidebar-people-results";
import {
  Button,
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  Kbd,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../ui";
import { cn } from "../ui/cn";
import { BrowserLauncherGroups } from "./BrowserLauncherGroups";
import {
  canViewMoreRecent,
  pagedRecentRows,
  RECENT_PAGE_SIZE,
  useLauncherRecentChats,
} from "./use-launcher-recent-chats";
import { tabChatMarks } from "./use-tab-chat";

type ProjectChoice = { id: string; name: string };
type RecentTaskChoice = { id: string; title: string | null; brief: string };
type ProjectTaskChoice = { id: string; projectId: string | null };

/** Typing searches this many of the newest chats the client already holds. */
const SEARCH_LIMIT = 60;

export function menuProjectId(
  pathname: string,
  tasks: ProjectTaskChoice[],
  storedActiveProjectId: string | null,
  search = "",
): string | null {
  const routeProjectId = pathname.match(/^\/projects\/([^/]+)/)?.[1] ?? null;
  if (routeProjectId) return routeProjectId;
  // A project's Apps list names its project in the query.
  const appsProjectId = readAgentToolsAppsPath(`${pathname}${search}`)?.projectId;
  if (appsProjectId) return appsProjectId;
  const routeTaskId = pathname.match(/^\/(?:tasks|agent-v2|inbox)\/([^/]+)/)?.[1] ?? null;
  return (routeTaskId ? tasks.find((task) => task.id === routeTaskId)?.projectId : null) ?? storedActiveProjectId;
}

export function projectFilesTab(activeProjectId: string | null, projects: ProjectChoice[]): TabTarget | null {
  const project = activeProjectId ? projects.find((item) => item.id === activeProjectId) : null;
  return project
    ? {
        kind: "file",
        path: `/projects/${encodeURIComponent(project.id)}/files`,
        title: `${project.name.trim() || "Project"} Files`,
      }
    : null;
}

/**
 * The project's Apps (its connected tools and integrations), opened as a tab like its Files.
 * An Apps tab already open for the project (opened from the project page or a chat, its address
 * carrying where it came from) is the one it returns to, so the strip never holds two.
 */
export function projectAppsTab(
  activeProjectId: string | null,
  projects: ProjectChoice[],
  openPaths: readonly string[] = [],
): TabTarget | null {
  const project = activeProjectId ? projects.find((item) => item.id === activeProjectId) : null;
  if (!project) return null;
  const openPath = openPaths.find((path) => readAgentToolsAppsPath(path)?.projectId === project.id);
  return {
    // Apps is a tab of the New task page (Explore), so it opens as that page's tab kind.
    kind: "chat",
    path: openPath ?? buildAgentToolsPath({ projectId: project.id }),
    title: projectAppsTitle(project.name),
  };
}

export function recentChatTabs(tasks: RecentTaskChoice[], limit = 5): Array<TabTarget & { id: string }> {
  return tasks.slice(0, limit).map((task) => ({ id: task.id, ...chatTabTarget(task) }));
}

const NO_ARCHIVED_CHATS: ReadonlySet<string> = new Set();

/**
 * The chats the launcher lists. Before anything is typed: the user's own newest `limit` chats,
 * chosen exactly as the sidebar's Recents chooses them. While typing: the newest chats the
 * client holds, which the server search then extends.
 */
export function launcherChats<T extends Parameters<typeof selectRecentRailTasks>[0][number]>(
  tasks: readonly T[],
  currentUserId: string | null,
  query: string,
  limit = RECENT_PAGE_SIZE,
): T[] {
  return query.trim()
    ? tasks.slice(0, SEARCH_LIMIT)
    : selectRecentRailTasks(tasks, NO_ARCHIVED_CHATS, currentUserId, limit);
}

/** How long typing pauses before the launcher asks the server, as the sidebar search does. */
const SEARCH_DEBOUNCE_MS = 200;

/**
 * Chats beyond the ones this client holds: the same server search the
 * sidebar's "Search in chats" uses, so an old chat is still one query away.
 */
function useServerChatSearch(query: string): SidebarNavigationSearchMatch[] {
  const [matches, setMatches] = useState<SidebarNavigationSearchMatch[]>([]);
  useEffect(() => {
    // The last query's matches go as soon as the query changes; they answered something else.
    setMatches([]);
    const trimmed = query.trim();
    if (!trimmed) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      searchSidebarNavigation({ query: trimmed, signal: controller.signal })
        .then((page) => setMatches(page.matches.filter((match) => match.kind === "chat")))
        // A superseded or failed query leaves the chats already listed; they
        // were found without the server and stay correct.
        .catch(() => undefined);
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query]);
  return matches;
}

function ChatRow({ task, projectName, open }: { task: Task; projectName: string | null; open: boolean }) {
  const readAt = useInboxReadStore((state) => state.readAt[task.id]);
  const viewerId = useAuthStore((state) => state.user?.id ?? null);
  // The same marks as the chat's Recents row and its tab: face or logo up front, state at the end.
  const { running, unread, person } = tabChatMarks(task, readAt, viewerId);
  return (
    <>
      <ChatRowLeadingMark person={person} provider={task.provider} running={running} unread={unread} />
      <span className={cn("min-w-0 flex-1 truncate", chatTitleVariants({ unread }))}>
        {task.title?.trim() || task.brief.trim() || "Chat"}
      </span>
      <ChatStateMarker provider={person ? null : task.provider} running={running} unread={unread} />
      {open ? (
        <span className="shrink-0 text-xs text-muted-foreground">Open</span>
      ) : (
        projectName && <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">{projectName}</span>
      )}
    </>
  );
}

/**
 * The launcher's list: start something new, or jump to a chat — searchable,
 * with each chat's agent, live state and unread mark. Enter opens it in the
 * focused pane; Shift+Enter (or Shift+click) opens it beside it.
 */
export function TabLauncherCommand({ onDone, allowSplit }: { onDone: () => void; allowSplit: boolean }) {
  const location = useLocation();
  const openTab = useTabsStore((state) => state.openTab);
  const openTabInSplit = useTabsStore((state) => state.openTabInSplit);
  const openPaths = useTabsStore((state) => state.tabs.map((tab) => tab.path).join("\n"));
  const projects = useProjectStore((state) => state.projects);
  const setActiveProjectId = useProjectStore((state) => state.setActiveProjectId);
  // The chat in the focused pane (or the chat a focused view belongs to) offers its views first.
  const chatTabId = useTabsStore((state) => focusedChatTabId(state.tabs, state.activeTabId));
  const chatViews = useChatViewsStore((state) => (chatTabId ? state.byTabId[chatTabId] : undefined));
  const storedActiveProjectId = useProjectStore((state) => state.activeProjectId);
  const tasks = useTaskStore((state) => state.tasks);
  const currentUserId = useAuthStore((state) => state.user?.id ?? null);
  const chatV1 = useAuthStore((state) => isChatV1Enabled(state.user));
  const [query, setQuery] = useState("");
  const splitIntent = useRef(false);
  const projectId = menuProjectId(location.pathname, tasks, storedActiveProjectId, location.search);
  const filesTab = projectFilesTab(projectId, projects);
  const openPathList = openPaths.split("\n");
  const appsTab = projectAppsTab(projectId, projects, openPathList);
  // A chat offers its project's Apps beside its own views, high in the list where it is seen
  // without scrolling; the general group then skips the same tab.
  const chatAppsTab = chatViews?.projectId ? projectAppsTab(chatViews.projectId, projects, openPathList) : null;
  const recent = useLauncherRecentChats(currentUserId);
  const typing = query.trim() !== "";
  // Until the first server page lands the menu lists what the client holds, so it opens at once.
  const held = launcherChats(tasks, currentUserId, query, recent.shown);
  const paged = recent.pages && !typing ? pagedRecentRows(tasks, recent.pages, recent.shown) : null;
  const chats = paged ? paged.rows : held;
  const canViewMore = canViewMoreRecent(recent.pages, paged?.available ?? held.length, recent.shown, recent.failed);
  const listRef = useRef<HTMLDivElement>(null);
  const shownBefore = useRef(recent.shown);
  const serverMatches = useServerChatSearch(query);
  const peopleSearch = useSidebarPeople(query, chatV1);
  const listed = new Set(chats.map((task) => task.id));
  const moreChats = serverMatches.filter((match) => !listed.has(match.id));
  const projectName = (id: string | null) => (id ? (projects.find((item) => item.id === id)?.name ?? null) : null);

  // "View more" grows the list under the pointer: bring the first new chat into view.
  useEffect(() => {
    const previous = shownBefore.current;
    shownBefore.current = recent.shown;
    if (recent.shown > previous) {
      listRef.current?.querySelector(`[data-recent-index="${previous}"]`)?.scrollIntoView({ block: "nearest" });
    }
  }, [recent.shown]);

  const open = (tab: TabTarget, split = splitIntent.current) => {
    splitIntent.current = false;
    if (split && allowSplit) openTabInSplit(tab, "right");
    else openTab(tab);
    onDone();
  };
  /** A new chat is Recents with the prompt ready; the tab layer carries no navigation state, so focus it here. */
  const openNewChat = () => {
    openNewChatTab(open);
  };
  const openUrl = (url: string) => {
    const split = splitIntent.current && allowSplit;
    splitIntent.current = false;
    if (browserTabsShown(projectId)) openBrowserUrl(projectId, url, { split });
    onDone();
  };

  return (
    <Command
      loop
      filter={peopleAwareFilter}
      onKeyDownCapture={(event) => {
        splitIntent.current = event.key === "Enter" && (event.shiftKey || event.altKey);
      }}
      onPointerDownCapture={(event) => {
        splitIntent.current = event.shiftKey || event.altKey;
      }}
    >
      <CommandInput
        placeholder={projectId ? "Search chats, or type a web address…" : "Search chats or start one…"}
        value={query}
        onValueChange={setQuery}
      />
      <CommandList ref={listRef} className="max-h-96">
        {moreChats.length === 0 && peopleSearch.state === "ready" && <CommandEmpty>No chats match.</CommandEmpty>}
        <BrowserLauncherGroups query={query} projectId={projectId} placement="top" onOpenUrl={openUrl} />
        {(chats.length > 0 || (!typing && canViewMore)) && (
          <>
            <CommandGroup heading={typing ? "Chats" : "Recent chats"}>
              {chats.map((task, index) => {
                const [tab] = recentChatTabs([task], 1);
                if (!tab) return null;
                const isOpen = openPaths.split("\n").includes(tab.path);
                return (
                  <CommandItem
                    key={task.id}
                    value={`${tab.title} ${projectName(task.projectId) ?? ""} ${task.id}`}
                    data-recent-index={index}
                    onSelect={() => open(tab)}
                    className="group/launch gap-2"
                  >
                    <ChatRow task={task} projectName={projectName(task.projectId)} open={isOpen} />
                    {allowSplit && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Open in split"
                        className="-my-1 -mr-1 hidden text-muted-foreground group-hover/launch:flex group-data-[selected=true]/launch:flex"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          open(tab, true);
                        }}
                      >
                        <Columns2Icon />
                      </Button>
                    )}
                  </CommandItem>
                );
              })}
              {!typing && canViewMore && (
                // Stays open on select: only the list grows. Typing searches everything instead.
                <CommandItem
                  value="view more recent chats"
                  disabled={recent.loadingMore}
                  onSelect={recent.viewMore}
                  className="text-muted-foreground"
                >
                  <ChevronDownIcon />
                  {recent.loadingMore ? "Loading…" : recent.failed ? "Couldn't load chats. Retry" : "View more"}
                </CommandItem>
              )}
            </CommandGroup>
            <CommandSeparator />
          </>
        )}
        {chatViews && (
          <>
            <CommandGroup heading={chatViews.title || "This chat"}>
              {chatViews.views.map(({ mode, label, icon: Icon }) => (
                <CommandItem
                  key={mode}
                  value={`view ${label} ${chatViews.title}`}
                  onSelect={() => {
                    splitIntent.current = false;
                    chatViews.open(mode);
                    onDone();
                  }}
                >
                  <Icon />
                  <span className="min-w-0 flex-1 truncate">{label}</span>
                  {chatViews.activeMode === mode && (
                    <span className="shrink-0 text-xs text-muted-foreground">Open</span>
                  )}
                </CommandItem>
              ))}
              {chatAppsTab && (
                <CommandItem value={`apps integrations ${chatAppsTab.title}`} onSelect={() => open(chatAppsTab)}>
                  <PuzzleIcon />
                  <span className="min-w-0 flex-1 truncate">Apps</span>
                </CommandItem>
              )}
              {chatViews.projectId && projectName(chatViews.projectId) && (
                <CommandItem
                  value={`new chat in ${projectName(chatViews.projectId)}`}
                  onSelect={() => {
                    const chatProjectId = chatViews.projectId;
                    if (!chatProjectId) return;
                    // The new chat lands in this chat's project, as the chat's own New chat does.
                    setActiveProjectId(chatProjectId);
                    rememberLastProject(chatProjectId);
                    openNewChat();
                  }}
                >
                  <MessageSquarePlusIcon />
                  <span className="min-w-0 flex-1 truncate">New chat in {projectName(chatViews.projectId)}</span>
                </CommandItem>
              )}
            </CommandGroup>
            <CommandSeparator />
          </>
        )}
        <CommandGroup>
          <CommandItem value="new chat" onSelect={openNewChat}>
            <MessageSquarePlusIcon />
            New chat
          </CommandItem>
          {filesTab && (
            <CommandItem value={`files ${filesTab.title}`} onSelect={() => open(filesTab)}>
              <FolderIcon />
              {filesTab.title}
            </CommandItem>
          )}
          {appsTab && appsTab.path !== chatAppsTab?.path && (
            <CommandItem value={`apps integrations ${appsTab.title}`} onSelect={() => open(appsTab)}>
              <PuzzleIcon />
              {appsTab.title}
            </CommandItem>
          )}
          {browserTabsShown(projectId) && (
            <CommandItem value="new browser tab web" onSelect={() => openUrl(NEW_TAB_URL)}>
              <GlobeIcon />
              New browser tab
            </CommandItem>
          )}
        </CommandGroup>
        {moreChats.length > 0 && (
          <CommandGroup heading="More chats" forceMount>
            {moreChats.map((match) => {
              const [tab] = recentChatTabs([{ id: match.id, title: match.label, brief: "" }], 1);
              if (!tab) return null;
              return (
                // The server matched it, on text the list cannot see; show it whatever cmdk's own filter says.
                <CommandItem key={match.id} value={`server ${match.id}`} forceMount onSelect={() => open(tab)}>
                  <MessageSquareIcon />
                  <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                  {projectName(match.projectId) && (
                    <span className="max-w-24 shrink-0 truncate text-xs text-muted-foreground">
                      {projectName(match.projectId)}
                    </span>
                  )}
                </CommandItem>
              );
            })}
          </CommandGroup>
        )}
        <PeopleCommandGroup
          {...peopleSearch}
          onOpened={onDone}
          openChat={(person) => {
            const split = splitIntent.current;
            return (chatId) => open({ kind: "chat", path: `/chats/${chatId}`, title: chatPersonLabel(person) }, split);
          }}
        />
        <BrowserLauncherGroups query={query} projectId={projectId} placement="bottom" onOpenUrl={openUrl} />
      </CommandList>
      {allowSplit && (
        <div className="flex items-center gap-3 border-t px-3 py-2 text-xs text-muted-foreground">
          <span className="flex items-center gap-1">
            <Kbd aria-label="Enter">
              <CornerDownLeftIcon />
            </Kbd>{" "}
            open
          </span>
          <span className="flex items-center gap-1">
            <Kbd aria-label="Shift">
              <ArrowBigUpIcon />
            </Kbd>
            <Kbd aria-label="Enter">
              <CornerDownLeftIcon />
            </Kbd>{" "}
            open in split
          </span>
        </div>
      )}
    </Command>
  );
}

/** The strip's "+": a searchable launcher in place of a fixed menu. */
export function TabLauncher() {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Open a new tab"
          className={cn(
            // A finger gets a 40px target around the same 24px button.
            "app-region-no-drag ml-1 text-muted-foreground pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-2",
            open && "bg-muted text-foreground",
          )}
        >
          <PlusIcon className={cn("size-4 transition-transform duration-200", open && "rotate-45")} />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={6} className="w-80 overflow-hidden p-0">
        <TabLauncherCommand allowSplit onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
