import { CheckCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Outlet, useMatch, useNavigate } from "react-router-dom";
import { fetchTaskPage as fetchInboxTaskPage } from "@/api/tasks";
import type { ServerTask } from "@/api/types";
import { ArrowPathIcon, ChatBubbleIcon, ExclamationTriangleIcon, PlusIcon } from "@/components/icons";
import { InboxFilters } from "@/components/inbox/InboxFilters";
import { InboxRow } from "@/components/inbox/InboxRow";
import {
  buildInboxTaskViews,
  filterAndSortInboxList,
  type InboxCreatorFilter,
  type InboxProjectFilter,
  type InboxStatusFilter,
  type InboxTaskLike,
  type InboxTaskView,
  inboxTasksSignature,
  mergeInboxTaskPages,
  prioritizeUnreadInboxList,
} from "@/components/inbox/inbox-helpers";
import { Button, Skeleton, ToggleGroup, ToggleGroupItem } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { useAppUpdateAutoReloadScope } from "@/hooks/use-app-update-safety";
import { chatMentionsToPlainText } from "@/lib/chat-mentions";
import { newChatNavigation } from "@/lib/new-chat-destination";
import { mapServerTaskStatus } from "@/lib/task-status";
import { useAuthStore } from "@/stores/auth-store";
import { isTaskUnread, useInboxReadStore } from "@/stores/inbox-read-store";
import { useProjectStore } from "@/stores/project-store";

function serverTaskToInboxTask(task: ServerTask): InboxTaskLike {
  return {
    id: task.id,
    title: task.title,
    brief: chatMentionsToPlainText(task.brief),
    status: mapServerTaskStatus(task),
    createdAt: task.createdAt,
    lastActivityAt: task.lastActivityAt ?? null,
    contentAt: task.contentAt ?? null,
    createdBy: task.createdBy ?? null,
    creatorName: task.creatorName ?? null,
    projectId: task.projectId ?? null,
    hasMultiPage: task.hasMultiPage ?? false,
    hasVariations: task.hasVariations ?? false,
  };
}

/** Background refresh cadence so lastActivityAt advances and chats re-surface as unread. */
const INBOX_POLL_MS = 20_000;
const INBOX_PAGE_SIZE = 42;

export function InboxPage() {
  useAppUpdateAutoReloadScope();
  const navigate = useNavigate();
  // The selected chat lives at the nested /inbox/:taskId route; <Outlet/> renders it.
  const selectedTaskId = useMatch("/inbox/:taskId")?.params.taskId ?? null;

  const user = useAuthStore((s) => s.user);
  const projects = useProjectStore((s) => s.projects);
  const projectsLoading = useProjectStore((s) => s.isLoading);
  const projectsError = useProjectStore((s) => s.error);
  const fetchProjects = useProjectStore((s) => s.fetchProjects);

  const readAt = useInboxReadStore((s) => s.readAt);
  const markRead = useInboxReadStore((s) => s.markRead);
  const markReadEverywhere = useInboxReadStore((s) => s.markReadEverywhere);
  const markUnread = useInboxReadStore((s) => s.markUnread);
  const markAllRead = useInboxReadStore((s) => s.markAllRead);

  const [tasks, setTasks] = useState<InboxTaskLike[]>([]);
  const [tasksLoading, setTasksLoading] = useState(true);
  const [tasksLoadingMore, setTasksLoadingMore] = useState(false);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<InboxStatusFilter>("all");
  const [projectId, setProjectId] = useState<InboxProjectFilter>("all");
  const [creatorId, setCreatorId] = useState<InboxCreatorFilter>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);

  const canInspectTeamChats = user?.teamRole === "owner" || user?.role === "admin";

  // Fix 1: skip setTasks when poll data is byte-identical to avoid re-rendering every row.
  const prevSigRef = useRef<string>("");
  const nextCursorRef = useRef<string | null>(null);
  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const loadMoreRef = useRef<HTMLLIElement | null>(null);

  const fetchInbox = useCallback(
    async (mode: "replace" | "append" | "refresh" = "replace") => {
      setTasksError(null);
      if (mode === "append") {
        setTasksLoadingMore(true);
      } else if (mode === "replace") {
        setTasksLoading(true);
      }
      try {
        const page = await fetchInboxTaskPage({
          ...(canInspectTeamChats ? {} : { scope: "mine" as const }),
          limit: INBOX_PAGE_SIZE,
          cursor: mode === "append" ? nextCursorRef.current : null,
        });
        const mapped = page.tasks.map(serverTaskToInboxTask);
        // This page owns its own fetch — the shell skips the task-store load on
        // /inbox — so without hydrating here a fresh device shows every chat
        // unread until some later background poll happens to run.
        useInboxReadStore
          .getState()
          .hydrateFromServer(page.tasks.map((task) => ({ id: task.id, readActivityAt: task.readActivityAt ?? null })));
        if (mode === "replace") listScrollRef.current?.scrollTo({ top: 0 });
        const sig = inboxTasksSignature(mapped);
        if (mode !== "append" && sig === prevSigRef.current) return;
        if (mode !== "refresh") {
          setNextCursor(page.nextCursor);
          nextCursorRef.current = page.nextCursor;
        }
        if (mode !== "append") prevSigRef.current = sig;
        setTasks((current) => mergeInboxTaskPages(current, mapped, mode));
      } catch (err) {
        setTasksError(err instanceof Error ? err.message : "Failed to fetch chats");
      } finally {
        if (mode === "append") {
          setTasksLoadingMore(false);
        } else if (mode === "replace") {
          setTasksLoading(false);
        }
      }
    },
    [canInspectTeamChats],
  );

  useEffect(() => {
    void fetchInbox("replace");
    void fetchProjects();
  }, [fetchInbox, fetchProjects]);

  // Fix 3: skip poll when tab is hidden; refresh immediately on tab becoming visible again.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.hidden) return;
      void fetchInbox("refresh");
    }, INBOX_POLL_MS);

    const onVisibility = () => {
      if (!document.hidden) void fetchInbox("refresh");
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [fetchInbox]);

  useEffect(() => {
    if (!canInspectTeamChats && creatorId !== "all") setCreatorId("all");
  }, [canInspectTeamChats, creatorId]);

  const creators = useMemo(() => {
    const creatorById = new Map<string, string>();
    for (const task of tasks) {
      if (task.createdBy) creatorById.set(task.createdBy, task.creatorName ?? task.createdBy);
    }
    return [...creatorById.entries()].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name));
  }, [tasks]);

  // Fix 2: query-independent regex title work runs only when tasks/projects change.
  const views = useMemo(() => buildInboxTaskViews(tasks, projects), [tasks, projects]);
  // Filter + sort runs on every keystroke but skips the heavy title regex.
  const list = useMemo(
    () => filterAndSortInboxList(views, { query, status, projectId, creatorId }),
    [views, query, status, projectId, creatorId],
  );
  const prioritizedList = useMemo(() => prioritizeUnreadInboxList(list, readAt), [list, readAt]);
  // Total unread across all loaded chats — independent of the active search/filters.
  const unreadCount = useMemo(() => views.filter((task) => isTaskUnread(task, readAt)).length, [views, readAt]);
  const visible = useMemo(
    () => (unreadOnly ? prioritizedList.filter((task) => isTaskUnread(task, readAt)) : prioritizedList),
    [prioritizedList, unreadOnly, readAt],
  );
  const hasMoreTasks = nextCursor !== null;

  const loading = tasksLoading || projectsLoading;
  const error = tasksError ?? projectsError;

  // Keep the open chat marked read — including as new activity streams in while it is visible.
  useEffect(() => {
    if (!selectedTaskId) return;
    const task = tasks.find((candidate) => candidate.id === selectedTaskId);
    if (!task) return;
    markRead(selectedTaskId, task.lastActivityAt ?? task.createdAt);
  }, [selectedTaskId, tasks, markRead]);

  const refreshInbox = () => {
    void fetchInbox("replace");
    void fetchProjects();
  };

  const loadMoreInbox = useCallback(() => {
    if (!hasMoreTasks || tasksLoading || tasksLoadingMore) return;
    void fetchInbox("append");
  }, [fetchInbox, hasMoreTasks, tasksLoading, tasksLoadingMore]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !hasMoreTasks) return;

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        loadMoreInbox();
      },
      { root: listScrollRef.current, rootMargin: "320px 0px" },
    );

    observer.observe(target);
    return () => observer.disconnect();
  }, [hasMoreTasks, loadMoreInbox]);

  const handleOpenTask = useCallback(
    (taskId: string) => {
      const task = tasks.find((candidate) => candidate.id === taskId);
      markRead(taskId, task ? (task.lastActivityAt ?? task.createdAt) : undefined);
      // Desktop opens the chat in the split right pane; narrow viewports get the
      // standalone full-page chat (which has its own back/breadcrumb chrome).
      const desktop = typeof window !== "undefined" && window.matchMedia("(min-width: 1024px)").matches;
      navigate(desktop ? `/inbox/${taskId}` : `/tasks/${taskId}`, { viewTransition: true });
    },
    [navigate, tasks, markRead],
  );

  const handleToggleRead = useCallback(
    (task: InboxTaskView) => {
      if (isTaskUnread(task, useInboxReadStore.getState().readAt)) {
        // The toggle never opens the chat, so it owns the server write itself.
        markReadEverywhere(task.id, task.lastActivityAt ?? task.createdAt);
      } else {
        markUnread(task.id);
      }
    },
    [markReadEverywhere, markUnread],
  );

  const handleMarkAllRead = () => {
    markAllRead(list.map((task) => ({ id: task.id, activityAt: task.lastActivityAt ?? task.createdAt })));
  };

  const listColumnClass = cn(
    "flex min-h-0 w-full flex-col bg-background",
    selectedTaskId && "hidden lg:flex lg:w-96 lg:shrink-0 lg:border-r lg:border-border",
  );

  // Full-width list matches the canon page gutter; the narrow split list tightens up.
  const compact = selectedTaskId !== null;
  const gutterClass = compact ? "px-4" : "px-6 sm:px-10";

  return (
    // Same sizing pair as AgentV2Page's root: `h-app-screen` for a standalone
    // mount, `min-h-0 flex-1` so the shell's fixed header row doesn't push the
    // embedded chat composer's bottom edge off-screen.
    <main className="style-mira flex h-app-screen min-h-0 flex-1 px-[var(--app-inset-left)] pt-[var(--app-inset-top)] pr-[var(--app-inset-right)] pb-[var(--app-inset-bottom)] overflow-hidden bg-background text-foreground">
      <section className={listColumnClass} aria-label="Inbox">
        <header className={cn("flex shrink-0 flex-col gap-3 border-b border-border pt-[14px] pb-3", gutterClass)}>
          {/* phone:pl-12 clears the fixed mobile sidebar trigger (top-left) from the title. */}
          <div className="flex items-center justify-between gap-2 phone:pl-12">
            <h2 className="min-w-0 truncate font-heading text-base font-semibold leading-7 text-foreground">Inbox</h2>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button variant="outline" size="icon-sm" onClick={refreshInbox} aria-label="Refresh" title="Refresh">
                <ArrowPathIcon className="size-3.5" />
              </Button>
              {unreadCount > 0 && (
                <Button variant="outline" size="sm" onClick={handleMarkAllRead}>
                  <CheckCheck className="mr-1 size-3.5" />
                  Mark all read
                </Button>
              )}
              <Button
                size="sm"
                onClick={() => navigate(...newChatNavigation(window.location.pathname, window.location.search))}
              >
                <PlusIcon className="mr-1.5 size-3.5" />
                New
              </Button>
            </div>
          </div>

          <InboxFilters
            query={query}
            status={status}
            projectId={projectId}
            creatorId={creatorId}
            projects={projects}
            creators={creators}
            showCreatorFilter={canInspectTeamChats}
            compact={compact}
            toggleSlot={
              <ToggleGroup
                type="single"
                value={unreadOnly ? "unread" : "all"}
                onValueChange={(value) => value && setUnreadOnly(value === "unread")}
                variant="outline"
                spacing={0}
                aria-label="Filter messages"
              >
                <ToggleGroupItem value="all">All</ToggleGroupItem>
                <ToggleGroupItem value="unread" className="border-l-0!">
                  {unreadCount > 0 ? `Unread (${unreadCount})` : "Unread"}
                </ToggleGroupItem>
              </ToggleGroup>
            }
            onQueryChange={setQuery}
            onStatusChange={setStatus}
            onProjectChange={setProjectId}
            onCreatorChange={setCreatorId}
          />
        </header>

        {error && (
          <div
            className={cn(
              "mt-3 flex items-center gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive",
              compact ? "mx-4" : "mx-6 sm:mx-10",
            )}
          >
            <ExclamationTriangleIcon className="size-4 shrink-0" />
            <span className="min-w-0 flex-1 truncate">{error}</span>
            <Button variant="ghost" size="sm" className="text-destructive" onClick={refreshInbox}>
              Retry
            </Button>
          </div>
        )}

        <div ref={listScrollRef} className="min-h-0 flex-1 overflow-y-auto">
          {loading && tasks.length === 0 ? (
            <div className={cn("flex flex-col gap-2 py-3", gutterClass)}>
              <Skeleton className="h-12 w-full rounded-md" />
              <Skeleton className="h-12 w-full rounded-md" />
              <Skeleton className="h-12 w-full rounded-md" />
              <Skeleton className="h-12 w-full rounded-md" />
            </div>
          ) : visible.length > 0 ? (
            <ul className="divide-y divide-border">
              {visible.map((task) => (
                <InboxRow
                  key={task.id}
                  task={task}
                  unread={isTaskUnread(task, readAt)}
                  selected={task.id === selectedTaskId}
                  compact={compact}
                  onOpen={handleOpenTask}
                  onToggleRead={handleToggleRead}
                />
              ))}
              {hasMoreTasks && (
                <li ref={loadMoreRef} className={cn("flex justify-center border-t border-border py-3", gutterClass)}>
                  <Button variant="ghost" size="sm" disabled={tasksLoadingMore} onClick={loadMoreInbox}>
                    {tasksLoadingMore ? "Loading chats..." : "Load more chats"}
                  </Button>
                </li>
              )}
            </ul>
          ) : (
            <InboxEmptyState
              hasTasks={tasks.length > 0}
              unreadOnly={unreadOnly}
              hasMoreTasks={hasMoreTasks}
              loadingMore={tasksLoadingMore}
              onLoadMore={loadMoreInbox}
            />
          )}
        </div>
      </section>

      <section className={cn("min-h-0 min-w-0 flex-1", selectedTaskId ? "flex" : "hidden")} aria-label="Conversation">
        <Outlet />
      </section>
    </main>
  );
}

function InboxEmptyState({
  hasTasks,
  unreadOnly,
  hasMoreTasks,
  loadingMore,
  onLoadMore,
}: {
  hasTasks: boolean;
  unreadOnly: boolean;
  hasMoreTasks: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
}) {
  const message = unreadOnly
    ? "No unread chats."
    : hasTasks
      ? "No chats match these filters."
      : "No chats yet. Start a new one to see it here.";
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-6 py-16 text-center">
      <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <ChatBubbleIcon className="size-5" />
      </span>
      <p className="text-sm text-muted-foreground">{message}</p>
      {hasMoreTasks && (
        <Button variant="ghost" size="sm" disabled={loadingMore} onClick={onLoadMore}>
          {loadingMore ? "Loading chats..." : "Load more chats"}
        </Button>
      )}
    </div>
  );
}
