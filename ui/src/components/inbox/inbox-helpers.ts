import { mergeIdKeyedPages } from "@/lib/merge-id-keyed-pages";
import { TASK_DISPLAY_STATUS, type TaskDisplayStatus } from "../../lib/status";
import { buildShownTaskTitle } from "../../lib/task-title";
import { type InboxReadAtMap, isTaskUnread, parseTime } from "../../stores/inbox-read-store";

export type InboxProject = {
  id: string;
  name: string;
  kind?: string;
};

export type InboxTaskLike = {
  id: string;
  title: string | null;
  brief: string;
  status: TaskDisplayStatus;
  createdAt: string;
  lastActivityAt: string | null;
  /** Newest message instant; what the unread marker compares against. */
  contentAt?: string | null;
  createdBy: string | null;
  creatorName: string | null;
  projectId: string | null;
  hasMultiPage: boolean;
  hasVariations: boolean;
};

export type InboxStatusFilter = "all" | TaskDisplayStatus;
export type InboxProjectFilter = "all" | string;
export type InboxCreatorFilter = "all" | string;

export interface InboxFilters {
  query: string;
  status: InboxStatusFilter;
  projectId: InboxProjectFilter;
  creatorId: InboxCreatorFilter;
}

export interface InboxTaskView extends InboxTaskLike {
  displayTitle: string;
  projectName: string;
  projectKind: string | null;
  activityAt: string;
}

export const INBOX_STATUS_OPTIONS: Array<{ value: InboxStatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: TASK_DISPLAY_STATUS.DRAFT, label: "Draft" },
  { value: TASK_DISPLAY_STATUS.ACCEPTED, label: "Accepted" },
  { value: TASK_DISPLAY_STATUS.QUEUED, label: "Queued" },
  { value: TASK_DISPLAY_STATUS.RUNNING, label: "Running" },
  { value: TASK_DISPLAY_STATUS.COMPACTING, label: "Compacting" },
  { value: TASK_DISPLAY_STATUS.WAITING_REVIEW, label: "Waiting review" },
  { value: TASK_DISPLAY_STATUS.REVIEW, label: "Review" },
  { value: TASK_DISPLAY_STATUS.COMPLETED, label: "Completed" },
  { value: TASK_DISPLAY_STATUS.FAILED, label: "Failed" },
  { value: TASK_DISPLAY_STATUS.STOPPED, label: "Stopped" },
];

/**
 * Stable signature for a list of InboxTaskLike values. Covers every field that
 * any row or filter renders, so a poll returning byte-identical data produces
 * the same string and the caller can skip `setTasks`.
 */
export function inboxTasksSignature(tasks: readonly InboxTaskLike[]): string {
  return JSON.stringify(tasks);
}

/**
 * Query-independent map: converts raw InboxTaskLike → InboxTaskView (resolves
 * display title via heavy regex + project name). Recompute only when tasks or
 * projects change, not on every keystroke.
 */
export function buildInboxTaskViews(
  tasks: readonly InboxTaskLike[],
  projects: readonly InboxProject[],
): InboxTaskView[] {
  const projectById = new Map(projects.map((project) => [project.id, project]));
  return tasks.map((task) => toTaskView(task, projectById));
}

/**
 * Filter + sort a pre-built view list. Cheap: no regex title work, only
 * string comparisons. Safe to rerun on every keystroke.
 */
export function filterAndSortInboxList(views: readonly InboxTaskView[], filters: InboxFilters): InboxTaskView[] {
  const query = normalizeSearch(filters.query);
  return views
    .filter((task) => matchesFilters(task, query, filters))
    .sort((a, b) => (parseTime(b.activityAt) || 0) - (parseTime(a.activityAt) || 0));
}

export function prioritizeUnreadInboxList(views: readonly InboxTaskView[], readAt: InboxReadAtMap): InboxTaskView[] {
  return [...views].sort((a, b) => {
    const unreadDelta = Number(isTaskUnread(b, readAt)) - Number(isTaskUnread(a, readAt));
    if (unreadDelta !== 0) return unreadDelta;
    return (parseTime(b.activityAt) || 0) - (parseTime(a.activityAt) || 0);
  });
}

/**
 * Inbox's name for the shared id-keyed page accumulator. The implementation now
 * lives in `lib/merge-id-keyed-pages.ts` because Recents pages the same way.
 */
export const mergeInboxTaskPages = mergeIdKeyedPages;

/**
 * Flat Gmail-style chat list: filtered, then sorted by most-recent activity
 * first. Pure recency order (the user's "chronological order of last actions");
 * status is surfaced per-row, never by reordering. NaN-guarded so a missing or
 * malformed timestamp sorts last instead of poisoning the comparator.
 *
 * Thin wrapper composing buildInboxTaskViews + filterAndSortInboxList for
 * backward-compatibility with existing tests and any external callers.
 */
export function buildInboxList(
  tasks: readonly InboxTaskLike[],
  projects: readonly InboxProject[],
  filters: InboxFilters,
): InboxTaskView[] {
  return filterAndSortInboxList(buildInboxTaskViews(tasks, projects), filters);
}

function toTaskView(task: InboxTaskLike, projectById: Map<string, InboxProject>): InboxTaskView {
  const project = task.projectId ? projectById.get(task.projectId) : undefined;
  return {
    ...task,
    displayTitle: buildShownTaskTitle(task),
    projectName: project?.name ?? "Inbox",
    projectKind: project?.kind ?? null,
    activityAt: task.lastActivityAt ?? task.createdAt,
  };
}

function matchesFilters(task: InboxTaskView, query: string, filters: InboxFilters): boolean {
  if (filters.status !== "all" && task.status !== filters.status) return false;
  if (filters.projectId !== "all" && task.projectId !== filters.projectId) return false;
  if (filters.creatorId !== "all" && task.createdBy !== filters.creatorId) return false;
  if (!query) return true;

  const haystack = [task.displayTitle, task.brief, task.projectName, task.creatorName ?? ""].join(" ").toLowerCase();
  return haystack.includes(query);
}

function normalizeSearch(query: string): string {
  return query.trim().toLowerCase();
}
