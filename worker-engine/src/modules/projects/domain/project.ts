/**
 * What a project is to the admin reads, independent of storage and HTTP.
 */

import { ValidationError } from "@/shared/errors.ts";

/** Mirrors the `projects.status` CHECK (migration 056). */
export const PROJECT_STATUSES = ["active", "archived"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** The longest project name the product accepts. */
const MAX_PROJECT_NAME_LENGTH = 200;

/** A project name as the product stores it: trimmed, non-empty, at most 200 characters. */
export function normalizeProjectName(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("name must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("name must be non-empty");
  if (trimmed.length > MAX_PROJECT_NAME_LENGTH) {
    throw new ValidationError(`name must be ≤${MAX_PROJECT_NAME_LENGTH} characters`);
  }
  return trimmed;
}

/** Slug-ify a project name — lowercase, alphanumerics + hyphens, ≤60 chars. */
export function slugifyProjectName(name: string): string {
  const slug = name
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);
  if (!slug) throw new ValidationError("name must contain at least one alphanumeric character");
  return slug;
}

/** Mirrors the `projects.kind` CHECK (migration 056). The Inbox is the team's protected default project. */
export type ProjectKind = "standard" | "inbox";

/** The search's status filter: active only unless the caller asks for archived ones too. */
const PROJECT_STATUS_FILTERS = ["active", "archived", "all"] as const;
export type ProjectStatusFilter = (typeof PROJECT_STATUS_FILTERS)[number];

export function isProjectStatusFilter(value: string): value is ProjectStatusFilter {
  return (PROJECT_STATUS_FILTERS as readonly string[]).includes(value);
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID.test(value);
}

/** Longest search text: no project name is longer. */
export const MAX_PROJECT_QUERY_LENGTH = MAX_PROJECT_NAME_LENGTH;

/** A search text is an exact project id when it is a UUID, a partial name otherwise. */
export type ProjectQuery = { kind: "id"; id: string } | { kind: "name"; text: string };

export function parseProjectQuery(raw: string | null): ProjectQuery | null {
  const text = raw?.trim() ?? "";
  if (!text) return null;
  return isUuid(text) ? { kind: "id", id: text.toLowerCase() } : { kind: "name", text };
}

/**
 * A saved view on the list: one condition on `projects p`, so a lens chip's count and the list for
 * `lens=<id>` are the same query. Tasks are the active legacy-kind ones (`legacyTaskKindSql`).
 */
const PROJECT_LENSES = ["stuck", "failing", "no_activity", "high_cost", "published_sites"] as const;
export type ProjectLens = (typeof PROJECT_LENSES)[number];

export function isProjectLens(value: string): value is ProjectLens {
  return (PROJECT_LENSES as readonly string[]).includes(value);
}

export const PROJECT_LENS_LIST: readonly ProjectLens[] = PROJECT_LENSES;
/** A run that failed within this many hours makes its project "failing". */
export const PROJECT_FAILING_WINDOW_HOURS = 24;
/** A project with no task touched and no change of its own for this many days has no activity. */
export const PROJECT_NO_ACTIVITY_DAYS = 30;
/** The AI cost window of the High cost lens and the cost card. */
export const PROJECT_COST_WINDOW_DAYS = 7;
/** A project that spent at least this much (USD) in the window is high cost: the Tasks lens's threshold. */
export const PROJECT_HIGH_COST_USD = 10;

export interface ProjectSearchFilters {
  query: ProjectQuery | null;
  teamId: string | null;
  ownerUserId: string | null;
  status: ProjectStatusFilter;
  /** A saved view on top of the other filters; none when omitted. */
  lens?: ProjectLens | null;
  /** The Stuck tasks threshold, read for the `stuck` lens only (the Marketplace setting). */
  stuckBriefMinutes?: number;
}

/**
 * The columns a list can be ordered by. `updated`, `created` and `name` read the project row; the rest
 * count or sum what hangs off it, so ordering by them needs a narrowing filter (below).
 */
const PROJECT_SORT_KEYS = ["updated", "created", "name", "members", "tasks", "files", "sites", "cost"] as const;
export type ProjectSortKey = (typeof PROJECT_SORT_KEYS)[number];

export function isProjectSortKey(value: string): value is ProjectSortKey {
  return (PROJECT_SORT_KEYS as readonly string[]).includes(value);
}

export type ProjectSortDirection = "asc" | "desc";

export function isProjectSortDirection(value: string): value is ProjectSortDirection {
  return value === "asc" || value === "desc";
}

export interface ProjectSort {
  key: ProjectSortKey;
  direction: ProjectSortDirection;
}

/** The order of a list that names none: last updated first. */
export const DEFAULT_PROJECT_SORT: ProjectSort = { key: "updated", direction: "desc" };

/** The sorts that count or sum what hangs off every project: bounded only over a narrowed list. */
export function isAggregateProjectSort(key: ProjectSortKey): boolean {
  return key !== "updated" && key !== "created" && key !== "name";
}

/** The shortest name search that narrows a list: a fragment of one or two characters matches most names. */
export const MIN_NARROWING_NAME_LENGTH = 3;

/**
 * True when the search names a team, an owner, an exact id or a name of at least `MIN_NARROWING_NAME_LENGTH`
 * characters, so the aggregates cover a bounded set.
 */
export function isNarrowedProjectSearch(filters: ProjectSearchFilters): boolean {
  if (filters.teamId !== null || filters.ownerUserId !== null) return true;
  if (filters.query?.kind === "id") return true;
  return filters.query?.kind === "name" && filters.query.text.length >= MIN_NARROWING_NAME_LENGTH;
}

/** What hangs off a project: read for the rows of a list page only. */
export interface ProjectUsage {
  /** People with their own access to the project: its collaborators. */
  members: number;
  activeTasks: number;
  totalTasks: number;
  /** Files that finished uploading and were not deleted. */
  files: number;
  /** Sites that are not archived. */
  sites: number;
  /** Lifetime AI cost in USD; null when no usage was recorded. */
  costUsd: number | null;
}

export interface ProjectPerson {
  id: string;
  name: string | null;
  email: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  kind: ProjectKind;
  status: ProjectStatus;
  team: { id: string; name: string };
  /** The creator (`projects.created_by`), who owns the project; null when unknown. */
  owner: ProjectPerson | null;
  /**
   * Display-only fallback for a project without a known owner (the team's Inbox, or a creator whose
   * account is gone): the team's oldest owner membership, the same rule as Admin → Teams. It never
   * changes ownership and the owner filter ignores it; null whenever `owner` is set.
   */
  teamOwner: ProjectPerson | null;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  /** Read by the list only; the detail leaves it out. */
  usage?: ProjectUsage;
}

/** Someone the team's owner filter can match: a creator of one of its projects, or a current member. */
export interface ProjectOwnerCandidate extends ProjectPerson {
  /** False for a creator who has since left the team; their projects still list them as owner. */
  member: boolean;
}

/** How many owner suggestions one lookup returns; typing more narrows it. */
export const PROJECT_OWNER_SUGGESTION_LIMIT = 20;

export interface ProjectDetail extends ProjectSummary {
  slug: string;
  visibility: "private" | "team";
  /** Agent tasks (every kind but the conversation kinds), archived ones included. */
  taskCount: number;
  /** Conversations: direct messages, group chats and threads. */
  chatCount: number;
  /** The most recently updated published site, if the project has one. */
  publishedSite: { id: string; name: string; hostname: string | null; updatedAt: Date } | null;
  marketplaceLinked: boolean;
  /** Facts the server could not determine, by wire name: shown as unavailable, never guessed. */
  unavailable: string[];
}
