/**
 * The projects module's SQL. Only the queries its use cases need live here; the rest of the
 * `projects` SQL stays where it was (MODULE.md). `updateProjectRow` and
 * `insertProjectWithFreeSlug` are the only writers of a project row's own fields and of a new
 * project, for the customer routes and Operations alike.
 *
 * Index use (migrations 056, 252, 104): an exact id reads `projects_pkey`; a team filter reads the
 * `(team_id, slug)` unique index; an owner filter reads `idx_projects_created_by`; counts read
 * `idx_tasks_project_updated`; the published site reads `idx_sites_project_updated`. A partial
 * name with neither a team nor an owner filter has no index to narrow it (see MODULE.md).
 */

import type { PgPool } from "@/db/pool.ts";
import { DEFAULT_STUCK_THRESHOLD_MINUTES } from "@/marketplace/stuck-talent-task-settings.ts";
import { stuckBriefTaskIdsSql } from "@/marketplace/stuck-talent-tasks.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import { failedSessionSql, stuckSessionSql } from "@/projects/chat-activity.ts";
import { ValidationError } from "@/shared/errors.ts";
import { escapeLikePattern } from "@/shared/like-escape.ts";
import {
  DEFAULT_PROJECT_SORT,
  isAggregateProjectSort,
  PROJECT_COST_WINDOW_DAYS,
  PROJECT_FAILING_WINDOW_HOURS,
  PROJECT_HIGH_COST_USD,
  PROJECT_LENS_LIST,
  PROJECT_NO_ACTIVITY_DAYS,
  type ProjectKind,
  type ProjectLens,
  type ProjectOwnerCandidate,
  type ProjectSearchFilters,
  type ProjectSort,
  type ProjectSortKey,
  type ProjectStatus,
  type ProjectSummary,
  slugifyProjectName,
} from "../domain/project.ts";
import type { ProjectCursor } from "../domain/project-cursor.ts";

/** The slice of `pg.Pool` the reads use. */
export type ProjectQueryable = Pick<PgPool, "query">;

interface ProjectSummaryRow {
  id: string;
  name: string;
  kind: ProjectKind;
  status: ProjectStatus;
  team_id: string;
  team_name: string;
  owner_id: string | null;
  owner_name: string | null;
  owner_email: string | null;
  team_owner_id: string | null;
  team_owner_name: string | null;
  team_owner_email: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  /** Only the list's query reads the aggregates. */
  members?: string | number | null;
  active_tasks?: string | number | null;
  total_tasks?: string | number | null;
  files?: string | number | null;
  sites?: string | number | null;
  cost_usd?: string | null;
  /** The row's sort value as text: the next page's cursor boundary. */
  sort_value?: string;
}

const SUMMARY_COLUMNS = `p.id, p.name, p.kind, p.status, p.team_id, t.name AS team_name,
       owner_user.id AS owner_id, owner_user.name AS owner_name, owner_user.email AS owner_email,
       team_owner_user.id AS team_owner_id, team_owner_user.name AS team_owner_name,
       team_owner_user.email AS team_owner_email,
       p.created_at, p.updated_at, p.archived_at`;

const SUMMARY_JOINS = `JOIN teams t ON t.id = p.team_id
  LEFT JOIN users owner_user ON owner_user.id = p.created_by
  LEFT JOIN users team_owner_user ON owner_user.id IS NULL AND team_owner_user.id = (
    SELECT owner_m.user_id FROM memberships owner_m
     WHERE owner_m.team_id = p.team_id AND owner_m.role = 'owner'
     ORDER BY owner_m.created_at, owner_m.id
     LIMIT 1)`;

const SUMMARY_FROM = `projects p
  ${SUMMARY_JOINS}`;

function toSummary(row: ProjectSummaryRow): ProjectSummary {
  const usage: ProjectSummary["usage"] =
    row.members === undefined
      ? undefined
      : {
          members: Number(row.members ?? 0),
          activeTasks: Number(row.active_tasks ?? 0),
          totalTasks: Number(row.total_tasks ?? 0),
          files: Number(row.files ?? 0),
          sites: Number(row.sites ?? 0),
          costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
        };
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    status: row.status,
    team: { id: row.team_id, name: row.team_name },
    owner: row.owner_id && row.owner_email ? { id: row.owner_id, name: row.owner_name, email: row.owner_email } : null,
    teamOwner:
      row.team_owner_id && row.team_owner_email
        ? { id: row.team_owner_id, name: row.team_owner_name, email: row.team_owner_email }
        : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    ...(usage ? { usage } : {}),
  };
}

/**
 * One lens as a condition on `projects p` (see `ProjectLens`). Sessions are found by their status
 * (`agent_sessions_status_idx`) and walked up to their task's project; a project's own tasks by
 * `idx_tasks_project_updated`, its sites by `idx_sites_project_updated`, the cost lens by the usage window
 * (`idx_usage_records_recorded`). A task counts when it is active (not archived).
 */
function lensCondition(
  lens: ProjectLens,
  bind: (value: unknown) => string,
  stuckBriefMinutes: number,
  /** The placeholder of one project's id: every walk up to a project is narrowed to it (one project's page, not the list). */
  scope?: string,
): string {
  const inProject = scope ? ` AND t.project_id = ${scope}::uuid` : "";
  switch (lens) {
    case "stuck":
      return `p.id IN (
         SELECT t.project_id FROM agent_sessions ls JOIN tasks t ON t.id = ls.task_id
          WHERE ${stuckSessionSql("ls")} AND t.project_id IS NOT NULL AND t.archived_at IS NULL
            AND ${legacyTaskKindSql("t")}${inProject}
         UNION
         SELECT t.project_id FROM tasks t
          WHERE t.id IN (${stuckBriefTaskIdsSql(bind(stuckBriefMinutes))}) AND t.project_id IS NOT NULL
            AND t.archived_at IS NULL AND ${legacyTaskKindSql("t")}${inProject})`;
    case "failing":
      return `p.id IN (
         SELECT t.project_id FROM agent_sessions ls JOIN tasks t ON t.id = ls.task_id
          WHERE ${failedSessionSql("ls")}
            AND ls.updated_at > now() - make_interval(hours => ${PROJECT_FAILING_WINDOW_HOURS}) AND t.project_id IS NOT NULL
            AND t.archived_at IS NULL AND ${legacyTaskKindSql("t")}${inProject})`;
    case "no_activity":
      return `p.updated_at < now() - make_interval(days => ${PROJECT_NO_ACTIVITY_DAYS})
         AND NOT EXISTS (SELECT 1 FROM tasks t
                          WHERE t.project_id = p.id AND ${legacyTaskKindSql("t")}
                            AND t.updated_at >= now() - make_interval(days => ${PROJECT_NO_ACTIVITY_DAYS}))`;
    case "high_cost":
      return `p.id IN (SELECT t.project_id FROM usage_records u
                         JOIN agent_sessions ls ON ls.id = u.session_id JOIN tasks t ON t.id = ls.task_id
                        WHERE u.recorded_at > now() - make_interval(days => ${PROJECT_COST_WINDOW_DAYS})
                          AND t.project_id IS NOT NULL AND ${legacyTaskKindSql("t")}${inProject}
                        GROUP BY t.project_id HAVING sum(u.cost_usd) >= ${PROJECT_HIGH_COST_USD})`;
    case "published_sites":
      return "EXISTS (SELECT 1 FROM sites ls WHERE ls.project_id = p.id AND ls.status = 'published')";
  }
}

/** The WHERE conditions of a search, with their parameters appended to `params`. */
function searchConditions(filters: ProjectSearchFilters, params: unknown[]): string[] {
  const conditions: string[] = [];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filters.query?.kind === "id") conditions.push(`p.id = ${bind(filters.query.id)}::uuid`);
  if (filters.query?.kind === "name") {
    conditions.push(`p.name ILIKE ${bind(`%${escapeLikePattern(filters.query.text)}%`)} ESCAPE '\\'`);
  }
  if (filters.teamId) conditions.push(`p.team_id = ${bind(filters.teamId)}::uuid`);
  if (filters.ownerUserId) conditions.push(`p.created_by = ${bind(filters.ownerUserId)}::uuid`);
  if (filters.status !== "all") conditions.push(`p.status = ${bind(filters.status)}`);
  if (filters.lens) {
    conditions.push(lensCondition(filters.lens, bind, filters.stuckBriefMinutes ?? DEFAULT_STUCK_THRESHOLD_MINUTES));
  }
  return conditions;
}

const whereClause = (conditions: string[]) => (conditions.length ? `WHERE ${conditions.join(" AND ")}` : "");

/**
 * What hangs off each project, as a lateral join: collaborators (`idx_project_collaborators_project`), tasks
 * (`idx_tasks_project_updated`), files (`idx_project_files_project_updated`), sites (`idx_sites_project_updated`)
 * and usage (`agent_sessions_task_id_created_idx`, `idx_usage_records_session`). `cost_usd` stays null for a
 * project with no recorded usage.
 */
const USAGE_JOIN = `LEFT JOIN LATERAL (
         SELECT (SELECT count(*) FROM project_collaborators c WHERE c.project_id = p.id) AS members,
                (SELECT count(*) FROM tasks ta WHERE ta.project_id = p.id AND ta.archived_at IS NULL
                    AND ${legacyTaskKindSql("ta")}) AS active_tasks,
                (SELECT count(*) FROM tasks tt WHERE tt.project_id = p.id AND ${legacyTaskKindSql("tt")}) AS total_tasks,
                (SELECT count(*) FROM project_files f
                  WHERE f.project_id = p.id AND f.deleted_at IS NULL AND f.upload_status = 'active') AS files,
                (SELECT count(*) FROM sites s WHERE s.project_id = p.id AND s.status <> 'archived') AS sites,
                (SELECT sum(u.cost_usd) FROM usage_records u
                  WHERE u.session_id IN (SELECT ss.id FROM agent_sessions ss JOIN tasks st ON st.id = ss.task_id
                                          WHERE st.project_id = p.id AND ${legacyTaskKindSql("st")})) AS cost_usd
       ) agg ON TRUE`;

/** How many characters of a name the name sort compares: its value travels in the page cursor, so it is bounded (ties fall to the id). */
const NAME_SORT_CHARS = 100;

/** The value a sort orders by, over `projects p` (and `agg` for the aggregates). Never user text: a closed switch. */
function sortKeySql(key: ProjectSortKey): string {
  switch (key) {
    case "updated":
      return "p.updated_at";
    case "created":
      return "p.created_at";
    case "name":
      return `left(lower(p.name), ${NAME_SORT_CHARS})`;
    case "members":
      return "agg.members";
    case "tasks":
      return "agg.active_tasks";
    case "files":
      return "agg.files";
    case "sites":
      return "agg.sites";
    case "cost":
      return "COALESCE(agg.cost_usd, 0)";
  }
}

/** The cast the cursor's boundary value takes, by sort, so the keyset comparison is typed like the column. */
const SORT_CAST: Record<ProjectSortKey, string> = {
  updated: "timestamptz",
  created: "timestamptz",
  name: "text",
  members: "numeric",
  tasks: "numeric",
  files: "numeric",
  sites: "numeric",
  cost: "numeric",
};

/**
 * One page of matching projects in the sort's order (default: last updated first), always broken by the
 * project id, so pages are stable. The page after one starts past the cursor's own boundary (its sort value
 * and id, as they were when that page was read), so a row changed in between cannot move the boundary. The
 * page is cut first and what hangs off its rows read for those rows only; an aggregate sort counts for every
 * match, which the route allows only over a narrowed list. `hasMore` comes from reading one row past the
 * page, and `lastValue` is the last row's sort value for the next cursor.
 */
export async function searchProjects(
  db: ProjectQueryable,
  filters: ProjectSearchFilters,
  page: { after: ProjectCursor | null; limit: number; sort?: ProjectSort },
): Promise<{ projects: ProjectSummary[]; hasMore: boolean; lastValue: string | null }> {
  const sort = page.sort ?? DEFAULT_PROJECT_SORT;
  const sortJoin = isAggregateProjectSort(sort.key) ? USAGE_JOIN : "";
  const dir = sort.direction === "asc" ? "ASC" : "DESC";
  const cmp = sort.direction === "asc" ? ">" : "<";
  const key = sortKeySql(sort.key);
  const params: unknown[] = [];
  const conditions = searchConditions(filters, params);
  if (page.after) {
    params.push(page.after.value, page.after.id);
    conditions.push(`(${key}, p.id) ${cmp} ($${params.length - 1}::${SORT_CAST[sort.key]}, $${params.length}::uuid)`);
  }
  params.push(page.limit + 1);
  const { rows } = await db.query<ProjectSummaryRow>(
    `WITH page AS (
       SELECT p.id, ${key} AS sort_key
         FROM projects p ${sortJoin}
         ${whereClause(conditions)}
        ORDER BY ${key} ${dir}, p.id ${dir}
        LIMIT $${params.length}
     )
     SELECT ${SUMMARY_COLUMNS}, agg.members, agg.active_tasks, agg.total_tasks, agg.files, agg.sites, agg.cost_usd,
            page.sort_key::text AS sort_value
       FROM page
       JOIN projects p ON p.id = page.id
       ${SUMMARY_JOINS}
       ${USAGE_JOIN}
      ORDER BY page.sort_key ${dir}, page.id ${dir}`,
    params,
  );
  const shown = rows.slice(0, page.limit);
  return {
    projects: shown.map(toSummary),
    hasMore: rows.length > page.limit,
    lastValue: shown.at(-1)?.sort_value ?? null,
  };
}

/** How many projects match the filters, whatever the page. */
export async function countProjects(db: ProjectQueryable, filters: ProjectSearchFilters): Promise<number> {
  const params: unknown[] = [];
  const conditions = searchConditions(filters, params);
  const { rows } = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM projects p ${whereClause(conditions)}`,
    params,
  );
  return rows[0]?.total ?? 0;
}

/**
 * How many projects match the filters, and how many of those each lens holds, in ONE statement: the lens counts
 * are `count(*) FILTER (WHERE <the lens's own condition>)` over the same rows, the very conditions `searchProjects`
 * applies for `lens=<id>`, so a chip and its list agree while a request holds one connection for them all.
 * `filters.lens` is ignored.
 */
export async function countProjectsByLens(
  db: ProjectQueryable,
  filters: ProjectSearchFilters,
  stuckBriefMinutes: number,
): Promise<{ total: number; lenses: Record<ProjectLens, number> }> {
  const params: unknown[] = [];
  const conditions = searchConditions({ ...filters, lens: null }, params);
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  // Lens ids are a closed set (`PROJECT_LENS_LIST`): safe as column aliases.
  const columns = PROJECT_LENS_LIST.map(
    (lens) => `count(*) FILTER (WHERE ${lensCondition(lens, bind, stuckBriefMinutes)})::int AS ${lens}`,
  );
  const { rows } = await db.query<Record<string, number>>(
    `SELECT count(*)::int AS total, ${columns.join(", ")} FROM projects p ${whereClause(conditions)}`,
    params,
  );
  const row = rows[0] ?? {};
  return {
    total: row.total ?? 0,
    lenses: Object.fromEntries(PROJECT_LENS_LIST.map((lens) => [lens, row[lens] ?? 0])) as Record<ProjectLens, number>,
  };
}

/**
 * Which lenses one project is in, each the very condition `searchProjectsPage` applies for `lens=<id>`, narrowed
 * to this project's own tasks so the read never walks the platform's sessions. One statement: the project page's
 * health checks cannot disagree with the list's chips. A project that does not exist is null.
 */
export async function readProjectLensFlags(
  db: ProjectQueryable,
  projectId: string,
  stuckBriefMinutes: number,
): Promise<Record<ProjectLens, boolean> | null> {
  const params: unknown[] = [projectId];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  // Lens ids are a closed set (`PROJECT_LENS_LIST`): safe as column aliases.
  const columns = PROJECT_LENS_LIST.map((lens) => `(${lensCondition(lens, bind, stuckBriefMinutes, "$1")}) AS ${lens}`);
  const { rows } = await db.query<Record<string, boolean>>(
    `SELECT ${columns.join(", ")} FROM projects p WHERE p.id = $1::uuid`,
    params,
  );
  const row = rows[0];
  if (!row) return null;
  return Object.fromEntries(PROJECT_LENS_LIST.map((lens) => [lens, row[lens] === true])) as Record<
    ProjectLens,
    boolean
  >;
}

// ────────────────────────────────────────────────────────────────────
// The Projects page's metric cards: daily series over the last week (UTC days)
// ────────────────────────────────────────────────────────────────────

/** Per UTC day since `from`, as `YYYY-MM-DD` → value; days with nothing are absent. */
export type DailySeries = Map<string, number>;

const seriesOf = (rows: Array<{ day: string; value: string | number }>): DailySeries =>
  new Map(rows.map((row) => [row.day, Number(row.value)]));

/** Active projects created per UTC day since `from`. */
export async function readProjectsCreatedPerDay(db: ProjectQueryable, from: Date): Promise<DailySeries> {
  const { rows } = await db.query<{ day: string; value: string }>(
    `SELECT to_char(p.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS value
       FROM projects p WHERE p.created_at >= $1 AND p.status = 'active' GROUP BY 1`,
    [from],
  );
  return seriesOf(rows);
}

/** Projects with a failed session touched that UTC day, since `from`: the failing lens's rule, per day. */
export async function readProjectsFailingPerDay(db: ProjectQueryable, from: Date): Promise<DailySeries> {
  const { rows } = await db.query<{ day: string; value: string }>(
    `SELECT to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(DISTINCT t.project_id) AS value
       FROM agent_sessions s JOIN tasks t ON t.id = s.task_id JOIN projects p ON p.id = t.project_id
      WHERE s.updated_at >= $1 AND ${failedSessionSql("s")} AND ${legacyTaskKindSql("t")}
        AND t.archived_at IS NULL AND p.status = 'active'
      GROUP BY 1`,
    [from],
  );
  return seriesOf(rows);
}

/** AI cost per UTC day since `from`, over the sessions of tasks that sit in an active project (`idx_usage_records_recorded`). */
export async function readProjectsCostPerDay(db: ProjectQueryable, from: Date): Promise<DailySeries> {
  const { rows } = await db.query<{ day: string; value: string }>(
    `SELECT to_char(u.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sum(u.cost_usd) AS value
       FROM usage_records u
       JOIN agent_sessions s ON s.id = u.session_id
       JOIN tasks t ON t.id = s.task_id
       JOIN projects p ON p.id = t.project_id
      WHERE u.recorded_at >= $1 AND p.status = 'active' AND ${legacyTaskKindSql("t")}
      GROUP BY 1`,
    [from],
  );
  return seriesOf(rows);
}

/**
 * The people a team's owner filter can match, by name or email: everyone who created one of the
 * team's projects (any status; the filter matches `projects.created_by`, so a creator who has left
 * the team still owns their projects) together with the team's current members. A creator whose
 * account is gone has no user row and no label, so it is not offered.
 */
export async function searchTeamProjectOwners(
  db: ProjectQueryable,
  input: { teamId: string; text: string | null; limit: number },
): Promise<ProjectOwnerCandidate[]> {
  const pattern = input.text ? `%${escapeLikePattern(input.text)}%` : null;
  const { rows } = await db.query<{ id: string; name: string | null; email: string; member: boolean }>(
    `WITH candidates AS (
       SELECT p.created_by AS user_id FROM projects p WHERE p.team_id = $1::uuid AND p.created_by IS NOT NULL
       UNION
       SELECT m.user_id FROM memberships m WHERE m.team_id = $1::uuid
     )
     SELECT u.id, u.name, u.email,
            EXISTS (SELECT 1 FROM memberships m WHERE m.team_id = $1::uuid AND m.user_id = u.id) AS member
       FROM candidates c
       JOIN users u ON u.id = c.user_id
      WHERE $2::text IS NULL OR u.name ILIKE $2 ESCAPE '\\' OR u.email ILIKE $2 ESCAPE '\\'
      ORDER BY lower(COALESCE(NULLIF(btrim(u.name), ''), u.email)), u.id
      LIMIT $3`,
    [input.teamId, pattern, input.limit],
  );
  return rows.map((row) => ({ id: row.id, name: row.name, email: row.email, member: row.member }));
}

interface ProjectDetailRow extends ProjectSummaryRow {
  slug: string;
  visibility: "private" | "team";
  marketplace_linked: boolean;
  task_count: number;
  chat_count: number;
  site_id: string | null;
  site_name: string | null;
  site_hostname: string | null;
  site_updated_at: Date | null;
}

/** One project's own facts, counts, latest published site and Marketplace link; null when it does not exist. */
export async function findProjectDetail(
  db: ProjectQueryable,
  projectId: string,
): Promise<{ summary: ProjectSummary; row: ProjectDetailRow } | null> {
  const { rows } = await db.query<ProjectDetailRow>(
    `SELECT ${SUMMARY_COLUMNS}, p.slug, p.visibility,
            (p.marketplace_project_id IS NOT NULL) AS marketplace_linked,
            counts.task_count, counts.chat_count,
            site.id AS site_id, site.name AS site_name, site.hostname AS site_hostname,
            site.updated_at AS site_updated_at
       FROM ${SUMMARY_FROM}
       CROSS JOIN LATERAL (
         SELECT COUNT(*) FILTER (WHERE ${legacyTaskKindSql("project_task")})::int AS task_count,
                COUNT(*) FILTER (WHERE NOT (${legacyTaskKindSql("project_task")}))::int AS chat_count
           FROM tasks project_task
          WHERE project_task.project_id = p.id
       ) counts
       LEFT JOIN LATERAL (
         SELECT s.id, s.name, s.updated_at,
                (SELECT sd.hostname FROM site_domains sd
                  WHERE sd.site_id = s.id AND sd.status = 'active'
                  ORDER BY sd.is_primary DESC, sd.created_at ASC
                  LIMIT 1) AS hostname
           FROM sites s
          WHERE s.project_id = p.id AND s.status = 'published'
          ORDER BY s.updated_at DESC
          LIMIT 1
       ) site ON TRUE
      WHERE p.id = $1::uuid`,
    [projectId],
  );
  const row = rows[0];
  return row ? { summary: toSummary(row), row } : null;
}

// ────────────────────────────────────────────────────────────────────
// Writes: one writer of a project row for the product and Operations alike
// ────────────────────────────────────────────────────────────────────

/** The project's own fields an update may change, already validated. */
export interface ProjectRowPatch {
  workspaceModelEnabled?: boolean;
  name?: string;
  description?: string | null;
  visibility?: "private" | "team";
  defaultAccess?: "view" | "edit";
  status?: ProjectStatus;
  coverImagePath?: string | null;
}

/** Status is a closed enum, so it is written as a literal with its `archived_at` stamp. */
const STATUS_SETS: Record<ProjectStatus, string> = {
  archived: "status = 'archived', archived_at = NOW()",
  active: "status = 'active', archived_at = NULL",
};

/** Applies a validated patch in one UPDATE. An empty patch is a programming error. */
export async function updateProjectRow(db: ProjectQueryable, projectId: string, patch: ProjectRowPatch): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  const set = (column: string, value: unknown) => {
    params.push(value);
    sets.push(`${column} = $${params.length}`);
  };
  if (patch.workspaceModelEnabled !== undefined) set("workspace_model_enabled", patch.workspaceModelEnabled);
  if (patch.name !== undefined) set("name", patch.name);
  if (patch.description !== undefined) set("description", patch.description);
  if (patch.visibility !== undefined) set("visibility", patch.visibility);
  if (patch.defaultAccess !== undefined) set("default_access", patch.defaultAccess);
  if (patch.status !== undefined) sets.push(STATUS_SETS[patch.status]);
  if (patch.coverImagePath !== undefined) set("cover_image_path", patch.coverImagePath);
  if (sets.length === 0) throw new Error("updateProjectRow needs at least one field");
  params.push(projectId);
  await db.query(`UPDATE projects SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
}

/** The facts a lifecycle action decides on. */
interface ProjectLifecycleRow {
  id: string;
  team_id: string;
  name: string;
  kind: ProjectKind;
  status: ProjectStatus;
}

const LIFECYCLE_SELECT = "SELECT p.id, p.team_id, p.name, p.kind, p.status FROM projects p WHERE p.id = $1";

/** The project's lifecycle facts; `forUpdate` holds its row until the caller's transaction ends. */
export async function findProjectLifecycleRow(
  db: ProjectQueryable,
  projectId: string,
  options: { forUpdate: boolean },
): Promise<ProjectLifecycleRow | null> {
  const { rows } = await db.query<ProjectLifecycleRow>(
    options.forUpdate ? `${LIFECYCLE_SELECT} FOR UPDATE` : LIFECYCLE_SELECT,
    [projectId],
  );
  return rows[0] ?? null;
}

/** The free subdomains an archive turns off: the set `disableProjectFreeSubdomains` updates. */
export async function countLiveFreeSubdomains(db: ProjectQueryable, projectId: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count
       FROM site_domains sd
       JOIN sites s ON s.id = sd.site_id
      WHERE s.project_id = $1 AND sd.kind = 'free_subdomain' AND sd.status <> 'disabled'`,
    [projectId],
  );
  return rows[0]?.count ?? 0;
}

export interface NewProjectRow {
  teamId: string;
  name: string;
  description: string | null;
  visibility: "private" | "team";
  defaultAccess: "view" | "edit";
  createdBy: string | null;
}

/**
 * Inserts the project at the first free slug: the base slug, then `-2`, `-3`… A plain
 * read-then-insert races (two creates with one name both see the base slug free), so each
 * attempt is an INSERT under a savepoint that a `UNIQUE (team_id, slug)` violation rolls back.
 * Runs inside the caller's transaction; capped at 50 attempts.
 */
export async function insertProjectWithFreeSlug(db: ProjectQueryable, project: NewProjectRow): Promise<string> {
  const baseSlug = slugifyProjectName(project.name);
  for (let i = 0; i < 50; i++) {
    const candidate = i === 0 ? baseSlug : `${baseSlug}-${i + 1}`;
    await db.query("SAVEPOINT project_slug_attempt");
    try {
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO projects (team_id, name, slug, description, visibility, default_access, workspace_model_enabled, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7)
         RETURNING id`,
        [
          project.teamId,
          project.name,
          candidate,
          project.description,
          project.visibility,
          project.defaultAccess,
          project.createdBy,
        ],
      );
      const projectId = inserted.rows[0]?.id;
      if (!projectId) throw new ValidationError("project insert returned no id");
      await db.query("RELEASE SAVEPOINT project_slug_attempt");
      return projectId;
    } catch (err) {
      await db.query("ROLLBACK TO SAVEPOINT project_slug_attempt");
      if (err && typeof err === "object" && "code" in err && (err as { code: string }).code === "23505") {
        continue; // slug collision — try the next suffix.
      }
      throw err;
    }
  }
  throw new ValidationError(`unable to allocate unique slug for "${baseSlug}" after 50 attempts`);
}

interface CreateFactsRow {
  team_name: string | null;
  owner_name: string | null;
  owner_email: string | null;
  owner_is_member: boolean;
}

/** Whether the team and the person exist, and whether the person belongs to the team. */
export async function findCreateFacts(
  db: ProjectQueryable,
  teamId: string,
  ownerUserId: string,
): Promise<CreateFactsRow> {
  const { rows } = await db.query<CreateFactsRow>(
    `SELECT (SELECT t.name FROM teams t WHERE t.id = $1) AS team_name,
            owner_user.name AS owner_name, owner_user.email AS owner_email,
            EXISTS (SELECT 1 FROM memberships m WHERE m.team_id = $1 AND m.user_id = $2) AS owner_is_member
       FROM (SELECT 1) one
       LEFT JOIN users owner_user ON owner_user.id = $2`,
    [teamId, ownerUserId],
  );
  return rows[0] ?? { team_name: null, owner_name: null, owner_email: null, owner_is_member: false };
}

/** Holds the person's membership of the team until the caller's transaction ends; false when there is none. */
export async function lockMembership(db: ProjectQueryable, teamId: string, userId: string): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM memberships WHERE team_id = $1 AND user_id = $2 FOR SHARE", [
    teamId,
    userId,
  ]);
  return rows.length > 0;
}
