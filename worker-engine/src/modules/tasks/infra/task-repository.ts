/**
 * The tasks module's SQL. Only the queries its use cases need live here; the rest of the `tasks`
 * SQL stays where it was (MODULE.md). Every read is narrowed to the legacy task kinds
 * (`legacyTaskKindSql`): conversations never reach Operations.
 *
 * Index use (migrations 001, 093, 382 and later): an exact id reads `tasks_pkey`; a project filter
 * reads `idx_tasks_active_project_updated` / `idx_tasks_project_updated`; a team filter reads
 * `idx_tasks_team`; a Human task's chats read `idx_tasks_marketplace_task`. A partial title with
 * neither a project nor a team filter has no index to narrow it (see MODULE.md).
 */

import type { PgPool } from "@/db/pool.ts";
import { DEFAULT_STUCK_THRESHOLD_MINUTES } from "@/marketplace/stuck-talent-task-settings.ts";
import { stuckBriefTaskIdsSql } from "@/marketplace/stuck-talent-tasks.ts";
import { legacyTaskKindSql } from "@/projects/chat-access.ts";
import {
  currentSessionActivitySql,
  failedSessionSql,
  stuckSessionSql,
  TARGET_BUSY_STATUSES,
} from "@/projects/chat-activity.ts";
import { escapeLikePattern } from "@/shared/like-escape.ts";
import { AGENT_INTERRUPT_REASONS } from "@/shared/types/events.ts";
import {
  COST_WINDOW_DAYS,
  DEFAULT_TASK_SORT,
  FAILING_WINDOW_HOURS,
  HIGH_COST_USD,
  isAggregateTaskSort,
  TASK_CHILDREN_LIMIT,
  TASK_LENS_LIST,
  TASK_SESSIONS_LIMIT,
  type TaskHealthFacts,
  type TaskKind,
  type TaskLens,
  type TaskPerson,
  type TaskRelative,
  type TaskSearchFilters,
  type TaskSort,
  type TaskSortKey,
  type TaskSummary,
} from "../domain/task.ts";
import type { TaskCursor } from "../domain/task-cursor.ts";

/** The slice of `pg.Pool` the queries use. */
export type TaskQueryable = Pick<PgPool, "query">;

const KIND_SQL = (alias: string) => `CASE WHEN ${alias}.source = 'human' THEN 'human_task' ELSE 'agent_chat' END`;

interface TaskSummaryRow {
  id: string;
  title: string | null;
  kind: TaskKind;
  status: string;
  project_id: string | null;
  project_name: string | null;
  project_status: string | null;
  team_id: string | null;
  team_name: string | null;
  creator_id: string | null;
  creator_name: string | null;
  creator_email: string | null;
  marketplace_linked: boolean;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  /** Only the list's query reads the usage aggregates. */
  cost_usd?: string | null;
  turn_count?: string | number | null;
  failure_count?: string | number | null;
  /** The row's sort value as text: the next page's cursor boundary. */
  sort_value?: string;
}

const SUMMARY_COLUMNS = `t.id, t.title, ${KIND_SQL("t")} AS kind, t.status,
       p.id AS project_id, p.name AS project_name, p.status AS project_status,
       team.id AS team_id, team.name AS team_name,
       creator.id AS creator_id, creator.name AS creator_name, creator.email AS creator_email,
       (t.marketplace_task_id IS NOT NULL
         OR EXISTS (SELECT 1 FROM marketplace_tasks link WHERE link.task_id = t.id)) AS marketplace_linked,
       t.created_at, t.updated_at, t.archived_at`;

const SUMMARY_FROM = `tasks t
  LEFT JOIN projects p ON p.id = t.project_id
  LEFT JOIN teams team ON team.id = t.team_id
  LEFT JOIN users creator ON creator.id = t.created_by`;

const person = (id: string | null, name: string | null, email: string | null): TaskPerson | null =>
  id && email ? { id, name, email } : null;

function toSummary(row: TaskSummaryRow): TaskSummary {
  const usage: TaskSummary["usage"] =
    row.turn_count === undefined
      ? undefined
      : {
          costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : Number(row.cost_usd),
          turnCount: Number(row.turn_count ?? 0),
          failureCount: Number(row.failure_count ?? 0),
        };
  return {
    id: row.id,
    title: row.title,
    kind: row.kind,
    lifecycle: row.archived_at ? "archived" : "active",
    executionStatus: row.status,
    project:
      row.project_id && row.project_name && row.project_status
        ? { id: row.project_id, name: row.project_name, status: row.project_status }
        : null,
    team: row.team_id && row.team_name ? { id: row.team_id, name: row.team_name } : null,
    creator: person(row.creator_id, row.creator_name, row.creator_email),
    marketplaceLinked: row.marketplace_linked,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    ...(usage ? { usage } : {}),
  };
}

/**
 * One lens as a condition on `tasks t` (see `TaskLens`). Each lens that reads sessions is an uncorrelated
 * `t.id IN (SELECT task_id ...)`, so the metrics statement (`countTasksByLens`, one `count(*) FILTER` per lens)
 * evaluates it once as a hashed set instead of probing sessions for every task, and a list asks the planner the
 * same semi-join. The sets read sessions by status (`agent_sessions_status_idx`: queued, running, awaiting_user,
 * error) or, for "failing", by the 24 hours window over `agent_sessions.updated_at`, which no index serves: one
 * pass over the sessions, the same one `readFailingPerDay` makes (EXPLAIN in the PR: about 25 ms over 457k
 * sessions). The cost lens reads the usage window (`idx_usage_records_recorded`).
 */
function lensCondition(lens: TaskLens, bind: (value: unknown) => string, stuckBriefMinutes: number): string {
  switch (lens) {
    case "stuck":
      return `(t.id IN (SELECT ls.task_id FROM agent_sessions ls WHERE ${stuckSessionSql("ls")})
         OR t.id IN (${stuckBriefTaskIdsSql(bind(stuckBriefMinutes))}))`;
    case "failing":
      return `t.id IN (SELECT ls.task_id FROM agent_sessions ls
                WHERE ${failedSessionSql("ls")}
                  AND ls.updated_at > now() - make_interval(hours => ${FAILING_WINDOW_HOURS}))`;
    case "waiting_client":
      return "t.id IN (SELECT ls.task_id FROM agent_sessions ls WHERE ls.status = 'awaiting_user')";
    case "human_no_talent":
      return `t.source = 'human'
         AND t.id IN (SELECT lt.task_id FROM marketplace_tasks lt WHERE lt.primary_talent_user_id IS NULL)`;
    case "high_cost":
      return `t.id IN (SELECT ls.task_id FROM usage_records u JOIN agent_sessions ls ON ls.id = u.session_id
                       WHERE u.recorded_at > now() - make_interval(days => ${COST_WINDOW_DAYS})
                       GROUP BY ls.task_id HAVING sum(u.cost_usd) >= ${HIGH_COST_USD})`;
  }
}

/** The WHERE conditions of a search, with their parameters appended to `params`. */
function searchConditions(filters: TaskSearchFilters, params: unknown[]): string[] {
  const conditions = [legacyTaskKindSql("t")];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filters.query?.kind === "id") conditions.push(`t.id = ${bind(filters.query.id)}::uuid`);
  if (filters.query?.kind === "title") {
    conditions.push(`t.title ILIKE ${bind(`%${escapeLikePattern(filters.query.text)}%`)} ESCAPE '\\'`);
  }
  // `source` is a closed CHECK (migration 269: agent, human): each kind names its own value.
  if (filters.kind === "human_task") conditions.push("t.source = 'human'");
  if (filters.kind === "agent_chat") conditions.push("t.source = 'agent'");
  if (filters.projectId) conditions.push(`t.project_id = ${bind(filters.projectId)}::uuid`);
  if (filters.teamId) conditions.push(`t.team_id = ${bind(filters.teamId)}::uuid`);
  if (filters.lifecycle === "active") conditions.push("t.archived_at IS NULL");
  if (filters.lifecycle === "archived") conditions.push("t.archived_at IS NOT NULL");
  if (filters.lens) {
    conditions.push(lensCondition(filters.lens, bind, filters.stuckBriefMinutes ?? DEFAULT_STUCK_THRESHOLD_MINUTES));
  }
  return conditions;
}

/**
 * The turn-settlement rule of `api/routes/admin-error-turn-units.ts` (`TURN_UNITS_CTE`), repeated here because that
 * file is Awesomic-only and the tasks module is core; `admin-task-failures-parity.db.test.ts` pins the two together.
 *
 *   - A turn settles with a `lifecycle` row of status `idle` or `error`, or with a reply Studio cut off: status
 *     `interrupted` with a Studio `interrupt_reason` (`AGENT_INTERRUPT_REASONS`). Any other `interrupted` is the
 *     person's Stop and no failure.
 *   - A settlement counts as a turn only when the session did non-lifecycle work since its previous settlement, so
 *     a Stop's resync re-broadcast of the same status is not another turn.
 *   - A turn failed when it settled `error`, or was cut and never continued: the cut's next user message carries
 *     that `interrupt_reason` as its `continuation` when Studio continued it, and then the continuation's own
 *     settlement is the outcome.
 *
 * An `error` row is not a failure on its own (a successful turn can carry one: a compaction note, the file
 * organizer's no-op notice), and `agent_sessions.failure_count` is the consecutive-failure retry counter that
 * returns to zero after a success. The rows are read by the session (`agent_messages_session_seq_idx`).
 */
const TURN_FAILURE_STATUS = "error";
const STUDIO_CUT_REASONS_SQL = AGENT_INTERRUPT_REASONS.map((reason) => `'${reason}'`).join(", ");
const studioCutSql = (m: string) =>
  `(${m}.content->>'status' = 'interrupted' AND ${m}.content->>'interrupt_reason' IN (${STUDIO_CUT_REASONS_SQL}))`;
const settlementSql = (m: string) =>
  `(${m}.content->>'status' IN ('idle', '${TURN_FAILURE_STATUS}') OR ${studioCutSql(m)})`;

/**
 * The failed-turn count of one task, as a scalar subquery over its id expression (`t.id`, a bound parameter): the
 * rule above. The list's `failure_count` column and `readTaskFailureCount` both read it.
 */
const failedTurnsSql = (taskId: string): string => `(SELECT count(*) FROM agent_messages m
                  WHERE m.message_type = 'lifecycle'
                    AND (m.content->>'status' = '${TURN_FAILURE_STATUS}' OR ${studioCutSql("m")})
                    AND m.session_id IN (SELECT id FROM agent_sessions WHERE task_id = ${taskId})
                    AND EXISTS (
                      SELECT 1 FROM agent_messages w
                       WHERE w.session_id = m.session_id AND w.message_type <> 'lifecycle' AND w.seq < m.seq
                         AND w.seq > COALESCE((SELECT max(p.seq) FROM agent_messages p
                                                WHERE p.session_id = m.session_id AND p.message_type = 'lifecycle'
                                                  AND ${settlementSql("p")} AND p.seq < m.seq), 0))
                    AND NOT (
                      ${studioCutSql("m")}
                      AND (SELECT n.content->>'continuation' FROM agent_messages n
                            WHERE n.session_id = m.session_id AND n.seq > m.seq
                              AND n.role = 'user' AND n.message_type = 'message'
                            ORDER BY n.seq ASC LIMIT 1) IS NOT DISTINCT FROM m.content->>'interrupt_reason'))`;

/**
 * What a task's sessions did, as a lateral join (`agent_sessions_task_id_created_idx`; the cost reads
 * `idx_usage_records_session`). `cost_usd` stays null for a task with no recorded usage; `failure_count` is the
 * failed turns by the rule above.
 */
const USAGE_JOIN = `LEFT JOIN LATERAL (
         SELECT COALESCE(sum(s.turn_count), 0) AS turn_count,
                ${failedTurnsSql("t.id")} AS failure_count,
                (SELECT sum(u.cost_usd) FROM usage_records u
                  WHERE u.session_id IN (SELECT id FROM agent_sessions WHERE task_id = t.id)) AS cost_usd
           FROM agent_sessions s WHERE s.task_id = t.id) agg ON TRUE`;

/**
 * How many characters of a title the title sort compares. The sort value travels in the page cursor, so it
 * is bounded: ties past this many characters fall to the task id, still a total order. A cursor for a
 * title sort stays under 1,000 characters whatever the titles are (CJK, quotes, control characters
 * included): the UI accepts cursors up to that.
 */
const TITLE_SORT_CHARS = 100;

/** The value a sort orders by, over `tasks t` (and `agg` for the aggregates). Never user text: a closed switch. */
function sortKeySql(key: TaskSortKey): string {
  switch (key) {
    case "updated":
      return "t.updated_at";
    case "created":
      return "t.created_at";
    case "title":
      return `left(lower(COALESCE(t.title, '')), ${TITLE_SORT_CHARS})`;
    case "cost":
      return "COALESCE(agg.cost_usd, 0)";
    case "turns":
      return "agg.turn_count";
    case "failures":
      return "agg.failure_count";
  }
}

/** The cast the cursor's boundary value takes, by sort, so the keyset comparison is typed like the column. */
const SORT_CAST: Record<TaskSortKey, string> = {
  updated: "timestamptz",
  created: "timestamptz",
  title: "text",
  cost: "numeric",
  turns: "numeric",
  failures: "numeric",
};

/**
 * One page of matching tasks in the sort's order (default: last updated first), always broken by
 * the task id, so pages are stable. The page after one starts past the cursor's own boundary (its sort
 * value and id, as they were when that page was read), so a row changed in between cannot move the
 * boundary. The page is cut first and its usage read for those rows only; an aggregate sort sums usage
 * for every match, which the route allows only over a narrowed list. `hasMore` comes from reading one row
 * past the page, and `lastValue` is the last row's sort value for the next cursor.
 */
export async function searchTasks(
  db: TaskQueryable,
  filters: TaskSearchFilters,
  page: { after: TaskCursor | null; limit: number; sort?: TaskSort },
): Promise<{ tasks: TaskSummary[]; hasMore: boolean; lastValue: string | null }> {
  const sort = page.sort ?? DEFAULT_TASK_SORT;
  const usageJoin = isAggregateTaskSort(sort.key) ? USAGE_JOIN : "";
  const dir = sort.direction === "asc" ? "ASC" : "DESC";
  const cmp = sort.direction === "asc" ? ">" : "<";
  const key = sortKeySql(sort.key);
  const params: unknown[] = [];
  const conditions = searchConditions(filters, params);
  if (page.after) {
    params.push(page.after.value, page.after.id);
    conditions.push(`(${key}, t.id) ${cmp} ($${params.length - 1}::${SORT_CAST[sort.key]}, $${params.length}::uuid)`);
  }
  params.push(page.limit + 1);
  const { rows } = await db.query<TaskSummaryRow>(
    `WITH page AS (
       SELECT t.id, ${key} AS sort_key
         FROM tasks t ${usageJoin}
        WHERE ${conditions.join(" AND ")}
        ORDER BY ${key} ${dir}, t.id ${dir}
        LIMIT $${params.length}
     )
     SELECT ${SUMMARY_COLUMNS}, agg.cost_usd, agg.turn_count, agg.failure_count, page.sort_key::text AS sort_value
       FROM page
       JOIN ${SUMMARY_FROM} ON t.id = page.id
       ${USAGE_JOIN}
      WHERE ${legacyTaskKindSql("t")}
      ORDER BY page.sort_key ${dir}, page.id ${dir}`,
    params,
  );
  const shown = rows.slice(0, page.limit);
  return {
    tasks: shown.map(toSummary),
    hasMore: rows.length > page.limit,
    lastValue: shown.at(-1)?.sort_value ?? null,
  };
}

/** How many tasks match the filters, whatever the page. */
export async function countTasks(db: TaskQueryable, filters: TaskSearchFilters): Promise<number> {
  const params: unknown[] = [];
  const conditions = searchConditions(filters, params);
  const { rows } = await db.query<{ total: number }>(
    `SELECT COUNT(*)::int AS total FROM tasks t WHERE ${conditions.join(" AND ")}`,
    params,
  );
  return rows[0]?.total ?? 0;
}

/** How many turns of the task failed (the rule above), for a view that shows it next to the Tasks list's Failures column. */
export async function readTaskFailureCount(db: TaskQueryable, taskId: string): Promise<number> {
  const { rows } = await db.query<{ failures: string }>(`SELECT ${failedTurnsSql("$1::uuid")} AS failures`, [taskId]);
  return Number(rows[0]?.failures ?? 0);
}

/**
 * How many tasks match the filters, and how many of those each lens holds, in ONE statement: the lens counts are
 * `count(*) FILTER (WHERE <the lens's own condition>)` over the same rows, the very conditions `searchTasks`
 * applies for `lens=<id>`, so a chip and its list still agree while a request holds one connection for them all.
 * `filters.lens` is ignored.
 */
export async function countTasksByLens(
  db: TaskQueryable,
  filters: TaskSearchFilters,
  stuckBriefMinutes: number,
): Promise<{ total: number; lenses: Record<TaskLens, number> }> {
  const params: unknown[] = [];
  const conditions = searchConditions({ ...filters, lens: null }, params);
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  // Lens ids are a closed set (`TASK_LENS_LIST`): safe as column aliases.
  const columns = TASK_LENS_LIST.map(
    (lens) => `count(*) FILTER (WHERE ${lensCondition(lens, bind, stuckBriefMinutes)})::int AS ${lens}`,
  );
  const { rows } = await db.query<Record<string, number>>(
    `SELECT count(*)::int AS total, ${columns.join(", ")} FROM tasks t WHERE ${conditions.join(" AND ")}`,
    params,
  );
  const row = rows[0] ?? {};
  return {
    total: row.total ?? 0,
    lenses: Object.fromEntries(TASK_LENS_LIST.map((lens) => [lens, row[lens] ?? 0])) as Record<TaskLens, number>,
  };
}

export interface TaskDetailRow extends TaskSummaryRow {
  assignee_id: string | null;
  assignee_name: string | null;
  assignee_email: string | null;
  marketplace_task_id: string | null;
  marketplace_status: string | null;
  marketplace_archived: boolean | null;
  talent_id: string | null;
  talent_name: string | null;
  talent_email: string | null;
  parent_id: string | null;
  parent_title: string | null;
  parent_archived_at: Date | null;
  session_status: string | null;
  delivery_pending: boolean | null;
}

/**
 * One task's own facts, its Marketplace link, its parent Human task and its current session's
 * activity; null when there is no such legacy task. A Human task owns its `marketplace_tasks` row;
 * an agent chat a talent started for one carries `tasks.marketplace_task_id` (migration 382).
 */
export async function findTaskDetail(
  db: TaskQueryable,
  taskId: string,
): Promise<{ summary: TaskSummary; row: TaskDetailRow } | null> {
  const { rows } = await db.query<TaskDetailRow>(
    `SELECT ${SUMMARY_COLUMNS},
            assignee.id AS assignee_id, assignee.name AS assignee_name, assignee.email AS assignee_email,
            link.marketplace_task_id::text AS marketplace_task_id,
            link.status_title AS marketplace_status, link.archive AS marketplace_archived,
            talent.id AS talent_id, talent.name AS talent_name, talent.email AS talent_email,
            parent.id AS parent_id, parent.title AS parent_title, parent.archived_at AS parent_archived_at,
            activity.status AS session_status, activity.delivery_pending
       FROM ${SUMMARY_FROM}
       LEFT JOIN users assignee ON assignee.id = t.assigned_to
       LEFT JOIN marketplace_tasks link
         ON link.task_id = t.id OR (t.source = 'agent' AND link.marketplace_task_id = t.marketplace_task_id)
       LEFT JOIN users talent ON talent.id = link.primary_talent_user_id
       LEFT JOIN tasks parent ON parent.id = link.task_id AND parent.id <> t.id AND ${legacyTaskKindSql("parent")}
       LEFT JOIN LATERAL (${currentSessionActivitySql("t.id")}) activity ON TRUE
      WHERE t.id = $1::uuid AND ${legacyTaskKindSql("t")}`,
    [taskId],
  );
  const row = rows[0];
  return row ? { summary: toSummary(row), row } : null;
}

/** A Human task's chats, started for it by its talent (`tasks.marketplace_task_id`), newest first. */
export async function findMarketplaceChildren(
  db: TaskQueryable,
  marketplaceTaskId: string,
  parentId: string,
): Promise<TaskRelative[]> {
  const { rows } = await db.query<{ id: string; title: string | null; kind: TaskKind; archived_at: Date | null }>(
    `SELECT child.id, child.title, ${KIND_SQL("child")} AS kind, child.archived_at
       FROM tasks child
      WHERE child.marketplace_task_id = $1::bigint AND child.id <> $2::uuid AND ${legacyTaskKindSql("child")}
      ORDER BY child.created_at DESC, child.id DESC
      LIMIT ${TASK_CHILDREN_LIMIT}`,
    [marketplaceTaskId, parentId],
  );
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    kind: row.kind,
    lifecycle: row.archived_at ? "archived" : "active",
  }));
}

// ────────────────────────────────────────────────────────────────────
// Lifecycle: the facts an action decides on, and the one writer of a task's archive stamp
// ────────────────────────────────────────────────────────────────────

export interface TaskLifecycleRow {
  id: string;
  title: string | null;
  kind: TaskKind;
  archived: boolean;
  project_id: string | null;
  project_name: string | null;
  project_status: string | null;
  session_status: string | null;
  delivery_pending: boolean | null;
}

/** Holds the task's row until the caller's transaction ends; false when there is no such legacy task. */
export async function lockTaskRow(db: TaskQueryable, taskId: string): Promise<boolean> {
  const { rows } = await db.query(`SELECT t.id FROM tasks t WHERE t.id = $1 AND ${legacyTaskKindSql("t")} FOR UPDATE`, [
    taskId,
  ]);
  return rows.length > 0;
}

/** The task's lifecycle facts with its project and its current session's activity; null when there is none. */
export async function findTaskLifecycleRow(db: TaskQueryable, taskId: string): Promise<TaskLifecycleRow | null> {
  const { rows } = await db.query<TaskLifecycleRow>(
    `SELECT t.id, t.title, ${KIND_SQL("t")} AS kind, (t.archived_at IS NOT NULL) AS archived,
            p.id AS project_id, p.name AS project_name, p.status AS project_status,
            activity.status AS session_status, activity.delivery_pending
       FROM tasks t
       LEFT JOIN projects p ON p.id = t.project_id
       LEFT JOIN LATERAL (${currentSessionActivitySql("t.id")}) activity ON TRUE
      WHERE t.id = $1 AND ${legacyTaskKindSql("t")}`,
    [taskId],
  );
  return rows[0] ?? null;
}

/**
 * Archives a task: the one write for the chat page's archive (`api/routes/task-archive.ts`), the
 * agent's `archive_chats` (`archiveProjectChats`) and Operations. An archived task keeps its stamp.
 */
export async function archiveTaskRow(db: TaskQueryable, taskId: string): Promise<void> {
  await db.query(`UPDATE tasks SET archived_at = now() WHERE id = $1 AND archived_at IS NULL`, [taskId]);
}

/** Restores an archived task: the one write for the chat page's unarchive and Operations. */
export async function restoreTaskRow(db: TaskQueryable, taskId: string): Promise<void> {
  await db.query(`UPDATE tasks SET archived_at = NULL WHERE id = $1`, [taskId]);
}

/**
 * A rename by a person, as PATCH /tasks/:id (`api/task-db.ts` `update`) writes it: the title, and
 * `title_locked` so the auto-titler (`agent/title-updater.ts`) never replaces it.
 */
export async function writeTaskTitle(db: TaskQueryable, taskId: string, title: string): Promise<void> {
  await db.query(`UPDATE tasks SET title = $1, title_locked = TRUE WHERE id = $2`, [title, taskId]);
}

// ────────────────────────────────────────────────────────────────────
// The Tasks page's metric cards: daily series over the last week (UTC days)
// ────────────────────────────────────────────────────────────────────

/** Per UTC day since `from`, as `YYYY-MM-DD` → value; days with nothing are absent. */
export type DailySeries = Map<string, number>;

const seriesOf = (rows: Array<{ day: string; value: string | number }>): DailySeries =>
  new Map(rows.map((row) => [row.day, Number(row.value)]));

/** Tasks created per UTC day since `from` (`idx_tasks_created`). */
export async function readCreatedPerDay(db: TaskQueryable, from: Date): Promise<DailySeries> {
  const { rows } = await db.query<{ day: string; value: string }>(
    `SELECT to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(*) AS value
       FROM tasks t WHERE t.created_at >= $1 AND ${legacyTaskKindSql("t")} AND t.archived_at IS NULL GROUP BY 1`,
    [from],
  );
  return seriesOf(rows);
}

/** Tasks with a failed session touched that UTC day, since `from`: the failing lens's rule, per day. */
export async function readFailingPerDay(db: TaskQueryable, from: Date): Promise<DailySeries> {
  const { rows } = await db.query<{ day: string; value: string }>(
    `SELECT to_char(s.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, count(DISTINCT s.task_id) AS value
       FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
      WHERE s.updated_at >= $1 AND ${failedSessionSql("s")} AND ${legacyTaskKindSql("t")} AND t.archived_at IS NULL
      GROUP BY 1`,
    [from],
  );
  return seriesOf(rows);
}

/** AI cost per UTC day since `from`, over the sessions of Operations' tasks (`idx_usage_records_recorded`). */
export async function readCostPerDay(db: TaskQueryable, from: Date): Promise<DailySeries> {
  const { rows } = await db.query<{ day: string; value: string }>(
    `SELECT to_char(u.recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, sum(u.cost_usd) AS value
       FROM usage_records u
       JOIN agent_sessions s ON s.id = u.session_id
       JOIN tasks t ON t.id = s.task_id
      WHERE u.recorded_at >= $1 AND ${legacyTaskKindSql("t")}
      GROUP BY 1`,
    [from],
  );
  return seriesOf(rows);
}

// ────────────────────────────────────────────────────────────────────
// The task page's health checks and debug context
// ────────────────────────────────────────────────────────────────────

const IN_FLIGHT_SQL = [...TARGET_BUSY_STATUSES].map((status) => `'${status}'`).join(", ");

/**
 * One task's own state and clock, its link's hash and its sessions (counts over all of them by
 * `agent_sessions_task_id_created_idx`, the newest few in full); null when there is no such legacy task.
 */
export async function findTaskHealthFacts(db: TaskQueryable, taskId: string): Promise<TaskHealthFacts | null> {
  // In sequence, not in parallel: a request holds at most two pool connections (the hub pool is small).
  const task = await db.query<{
    now: Date;
    status: string;
    source: "agent" | "human";
    hold_reason: string | null;
    created_at: Date;
    updated_at: Date;
    archived_at: Date | null;
    hash: string | null;
  }>(
    `SELECT now() AS now, t.status, t.source, t.hold_reason, t.created_at, t.updated_at, t.archived_at, link.hash
       FROM tasks t
       LEFT JOIN LATERAL (
         SELECT l.hash FROM marketplace_tasks l
          WHERE l.task_id = t.id OR (t.source = 'agent' AND l.marketplace_task_id = t.marketplace_task_id)
          ORDER BY (l.task_id = t.id) DESC LIMIT 1) link ON TRUE
      WHERE t.id = $1::uuid AND ${legacyTaskKindSql("t")}`,
    [taskId],
  );
  const row = task.rows[0];
  if (!row) return null;
  const counts = await db.query<{ total: string; in_flight: string; stuck: string; failed: string }>(
    `SELECT count(*) AS total,
            count(*) FILTER (WHERE s.status IN (${IN_FLIGHT_SQL})) AS in_flight,
            count(*) FILTER (WHERE ${stuckSessionSql("s")}) AS stuck,
            count(*) FILTER (WHERE ${failedSessionSql("s")}) AS failed
       FROM agent_sessions s WHERE s.task_id = $1::uuid`,
    [taskId],
  );
  const recent = await db.query<{
    id: string;
    status: string;
    provider: string;
    purpose: string | null;
    created_at: Date;
    updated_at: Date;
    idle_minutes: number;
    turn_count: number;
    failure_count: number;
    provider_operational_failure_kind: string | null;
    stuck: boolean;
    failed: boolean;
  }>(
    `SELECT s.id, s.status, s.provider, s.purpose, s.created_at, s.updated_at,
            floor(extract(epoch FROM now() - s.updated_at) / 60)::int AS idle_minutes,
            s.turn_count, s.failure_count, s.provider_operational_failure_kind,
            ${stuckSessionSql("s")} AS stuck, ${failedSessionSql("s")} AS failed
       FROM agent_sessions s WHERE s.task_id = $1::uuid
      ORDER BY s.created_at DESC, s.id DESC LIMIT ${TASK_SESSIONS_LIMIT}`,
    [taskId],
  );
  const count = counts.rows[0];
  return {
    now: row.now,
    status: row.status,
    source: row.source,
    holdReason: row.hold_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
    marketplaceHash: row.hash,
    sessionCounts: {
      total: Number(count?.total ?? 0),
      inFlight: Number(count?.in_flight ?? 0),
      stuck: Number(count?.stuck ?? 0),
      failed: Number(count?.failed ?? 0),
    },
    recentSessions: recent.rows.map((s) => ({
      id: s.id,
      status: s.status,
      provider: s.provider,
      purpose: s.purpose,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
      idleMinutes: s.idle_minutes,
      turnCount: s.turn_count,
      failureCount: s.failure_count,
      operationalFailureKind: s.provider_operational_failure_kind,
      stuck: s.stuck,
      failed: s.failed,
    })),
  };
}
