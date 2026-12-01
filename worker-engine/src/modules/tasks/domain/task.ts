/**
 * What a task is to the admin reads, independent of storage and HTTP.
 *
 * Operations sees the legacy task kinds only (`legacyTaskKindSql`): agent chats and Human tasks.
 * Conversations (DMs, group chats and their threads) stay with their members: the product refuses
 * them to an administrator who is not a member (`guardLegacyTaskRoute`), and so does Operations.
 */

import type { ProjectChatActivity } from "@/projects/chat-activity.ts";
import { isValidUUID } from "@/shared/validation.ts";

/**
 * A Human task is a Marketplace task synced into Studio (`tasks.source = 'human'`, migration 269);
 * every other legacy task is an agent chat. The same split `admin-profiles/activity-sql.ts` reads.
 */
export const TASK_KINDS = ["agent_chat", "human_task"] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

const TASK_KIND_FILTERS = ["all", ...TASK_KINDS] as const;
export type TaskKindFilter = (typeof TASK_KIND_FILTERS)[number];

export function isTaskKindFilter(value: string): value is TaskKindFilter {
  return (TASK_KIND_FILTERS as readonly string[]).includes(value);
}

/** Archived means `tasks.archived_at` is set; nothing else archives a task. */
export type TaskLifecycle = "active" | "archived";

/** The search's lifecycle filter: active only unless the caller asks for archived ones too. */
const TASK_LIFECYCLE_FILTERS = ["active", "archived", "all"] as const;
export type TaskLifecycleFilter = (typeof TASK_LIFECYCLE_FILTERS)[number];

export function isTaskLifecycleFilter(value: string): value is TaskLifecycleFilter {
  return (TASK_LIFECYCLE_FILTERS as readonly string[]).includes(value);
}

/** Longest search text. */
export const MAX_TASK_QUERY_LENGTH = 200;

/** A search text is an exact task id when it is a UUID, a partial title otherwise. */
export type TaskQuery = { kind: "id"; id: string } | { kind: "title"; text: string };

export function parseTaskQuery(raw: string | null): TaskQuery | null {
  const text = raw?.trim() ?? "";
  if (!text) return null;
  return isValidUUID(text) ? { kind: "id", id: text.toLowerCase() } : { kind: "title", text };
}

/**
 * The saved views of the Tasks list. Each is one filter the list route can apply (`lens=`), so a chip's
 * count and the list it opens always agree: they read the same condition.
 *
 * - `stuck`: a run that is mid-turn and untouched for 30 minutes (the user profile's rule), or a Talent
 *   task whose brief never reached a talent (the Stuck tasks page's rule and threshold).
 * - `failing`: a session failed in the last 24 hours (the user profile's failed-chats rule).
 * - `waiting_client`: the agent asked its person a question and waits for the answer.
 * - `human_no_talent`: a Human task linked in the Marketplace that has no talent yet.
 * - `high_cost`: the task spent at least `HIGH_COST_USD` in the last 7 days.
 */
const TASK_LENSES = ["stuck", "failing", "waiting_client", "human_no_talent", "high_cost"] as const;
export type TaskLens = (typeof TASK_LENSES)[number];

export function isTaskLens(value: string): value is TaskLens {
  return (TASK_LENSES as readonly string[]).includes(value);
}

export const TASK_LENS_LIST: readonly TaskLens[] = TASK_LENSES;
export const FAILING_WINDOW_HOURS = 24;
export const HIGH_COST_USD = 10;
export const COST_WINDOW_DAYS = 7;

export interface TaskSearchFilters {
  query: TaskQuery | null;
  kind: TaskKindFilter;
  projectId: string | null;
  teamId: string | null;
  lifecycle: TaskLifecycleFilter;
  /** A saved view on top of the other filters; none when omitted. */
  lens?: TaskLens | null;
  /** The Stuck tasks threshold, read for the `stuck` lens only (the Marketplace setting). */
  stuckBriefMinutes?: number;
}

/**
 * The columns a list can be ordered by. `updated`, `created` and `title` read the task row; `cost`,
 * `turns` and `failures` sum its sessions, so ordering by them needs a narrowing filter (below).
 */
const TASK_SORT_KEYS = ["updated", "created", "title", "cost", "turns", "failures"] as const;
export type TaskSortKey = (typeof TASK_SORT_KEYS)[number];

export function isTaskSortKey(value: string): value is TaskSortKey {
  return (TASK_SORT_KEYS as readonly string[]).includes(value);
}

export type TaskSortDirection = "asc" | "desc";

export function isTaskSortDirection(value: string): value is TaskSortDirection {
  return value === "asc" || value === "desc";
}

export interface TaskSort {
  key: TaskSortKey;
  direction: TaskSortDirection;
}

/** The order of a list that names none: last touched first. */
export const DEFAULT_TASK_SORT: TaskSort = { key: "updated", direction: "desc" };

/** The sorts that sum a task's sessions and usage: bounded only over a narrowed list. */
export function isAggregateTaskSort(key: TaskSortKey): boolean {
  return key === "cost" || key === "turns" || key === "failures";
}

/** The shortest title search that narrows a list: a fragment of one or two characters matches most titles. */
export const MIN_NARROWING_TITLE_LENGTH = 3;

/**
 * True when the search names a project, a team, an exact id or a title of at least `MIN_NARROWING_TITLE_LENGTH`
 * characters, so the aggregates cover a bounded set.
 */
export function isNarrowedTaskSearch(filters: TaskSearchFilters): boolean {
  if (filters.projectId !== null || filters.teamId !== null) return true;
  if (filters.query?.kind === "id") return true;
  return filters.query?.kind === "title" && filters.query.text.length >= MIN_NARROWING_TITLE_LENGTH;
}

export interface TaskPerson {
  id: string;
  name: string | null;
  email: string;
}

/** What a task's sessions spent: summed over every session of the task. */
interface TaskUsage {
  /** Lifetime AI cost in USD; null when no usage was recorded (a Human task, or a chat that never ran). */
  costUsd: number | null;
  turnCount: number;
  /** Failed runs. */
  failureCount: number;
}

export interface TaskSummary {
  id: string;
  title: string | null;
  kind: TaskKind;
  lifecycle: TaskLifecycle;
  /** `tasks.status`, the task's own execution state; never the Marketplace status. */
  executionStatus: string;
  project: { id: string; name: string; status: string } | null;
  team: { id: string; name: string } | null;
  creator: TaskPerson | null;
  marketplaceLinked: boolean;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  /** Read by the list only; the detail leaves it out. */
  usage?: TaskUsage;
}

/**
 * What the agent is doing in the task's current session (`projects/chat-activity.ts`): `working`
 * (a turn is queued, running or compacting, or a post still owes its turn), `needs_user` (it asked
 * its person a question) or `idle`. A Human task has no session and is always idle.
 */
export type TaskActivity = ProjectChatActivity;

export interface TaskRelative {
  id: string;
  title: string | null;
  kind: TaskKind;
  lifecycle: TaskLifecycle;
}

export interface TaskParticipant extends TaskPerson {
  role: "creator" | "assignee" | "talent";
}

export interface TaskDetail extends TaskSummary {
  execution: { status: string; sessionStatus: string | null; activity: TaskActivity };
  /** The Marketplace side, kept apart from `execution`: its own id and status, as last synced. */
  marketplace: { linked: boolean; marketplaceTaskId: string | null; status: string | null; archived: boolean | null };
  /** An agent chat a talent started for a Human task names that task. */
  parent: TaskRelative | null;
  /** A Human task's chats started for it, newest first, at most `TASK_CHILDREN_LIMIT`. */
  children: TaskRelative[];
  participants: TaskParticipant[];
  /** Facts the server could not determine, by wire name: shown as unavailable, never guessed. */
  unavailable: string[];
}

export const TASK_CHILDREN_LIMIT = 50;

/** One agent session of a task, as the health checks and the debug context see it: ids, states and counts, never content. */
interface TaskSessionSummary {
  id: string;
  status: string;
  provider: string;
  purpose: string | null;
  createdAt: Date;
  updatedAt: Date;
  idleMinutes: number;
  turnCount: number;
  failureCount: number;
  operationalFailureKind: string | null;
  /** Mid-turn and untouched for 30 minutes (`stuckSessionSql`). */
  stuck: boolean;
  /** Ended in error or counted a failed run (`failedSessionSql`). */
  failed: boolean;
}

/** What the task page's health checks read: the task's own clock and state, and its sessions. */
export interface TaskHealthFacts {
  /** The database's clock, so a "future" date is judged against the clock that wrote it. */
  now: Date;
  status: string;
  source: "agent" | "human";
  holdReason: string | null;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  /** The Marketplace task's hash (the client app's URL key), when the task is linked. */
  marketplaceHash: string | null;
  sessionCounts: { total: number; inFlight: number; stuck: number; failed: number };
  /** The newest sessions first, at most `TASK_SESSIONS_LIMIT`. */
  recentSessions: TaskSessionSummary[];
}

export const TASK_SESSIONS_LIMIT = 10;
