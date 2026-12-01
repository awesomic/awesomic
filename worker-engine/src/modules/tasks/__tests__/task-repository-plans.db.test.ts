/**
 * Pins the admin task reads to existing indexes. Each read's real SQL is captured and EXPLAINed
 * inside a rolled-back transaction that first seeds thousands of tasks across teams and projects
 * and analyzes them, so the planner sees a table worth indexing (an empty table is always cheapest
 * to scan; the database-performance guide, step 2). The seed goes into temporary copies of
 * those tables, so the shared database later suites plan against keeps its statistics. The
 * filtered column must appear as an index condition on `tasks t`. A partial title across teams is
 * not pinned: no index serves it (MODULE.md).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { shadowWithTempCopies } from "../../../__tests__/query-plan.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import type { TaskSearchFilters } from "../domain/task.ts";
import {
  countTasks,
  countTasksByLens,
  findMarketplaceChildren,
  findTaskDetail,
  searchTasks,
} from "../infra/task-repository.ts";

const DB_REACHABLE = await isDbReachable();

/** The plan narrows by `column = 'value'` through an index, not a filter over every row. */
function indexCondition(column: string, value: string): RegExp {
  return new RegExp(`(?:Index|Recheck) Cond: \\(+(?:t\\.|child\\.)?${column} = '${value}'`);
}

function recorder() {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  return {
    statements,
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params });
        return { rows: [] };
      },
    } as never,
  };
}

async function plan(pool: PgPool, sql: string, params: unknown[]): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await shadowWithTempCopies(client, [
      "teams",
      "projects",
      "tasks",
      "agent_sessions",
      "agent_messages",
      "usage_records",
    ]);
    // 100 teams and one project each, holding 20,000 tasks (the copies have no triggers, so the
    // activity clock a new task gets is written here).
    await client.query(
      `INSERT INTO teams (id, name, slug)
       SELECT gen_random_uuid(), 'plan team ' || n, 'plan-team-' || n || '-' || gen_random_uuid()
         FROM generate_series(1, 100) n`,
    );
    await client.query(
      `INSERT INTO projects (team_id, name, slug)
       SELECT id, 'Plan project', 'plan-project' FROM teams WHERE name LIKE 'plan team %'`,
    );
    await client.query(
      `INSERT INTO tasks (title, team_id, project_id, created_at, last_activity_at, archived_at)
       SELECT 'Plan task ' || n, p.team_id, p.id, NOW() - make_interval(secs => n), NOW() - make_interval(secs => n),
              CASE WHEN n % 10 = 0 THEN NOW() END
         FROM (SELECT id, team_id, row_number() OVER () AS r FROM projects WHERE name = 'Plan project') p
         JOIN generate_series(1, 20000) n ON n % 100 = p.r - 1`,
    );
    // One session per task, a usage row on each, and a failed-turn settlement on every fifth: the sessions, usage and
    // errors the aggregate sorts read, in a volume where the planner has a real choice (a small shared
    // table is cheapest to scan, and the plan would then depend on what other suites left behind).
    await client.query(
      `INSERT INTO agent_sessions (id, task_id, cwd_path, status, turn_count)
       SELECT gen_random_uuid(), id, '/tmp/plan', 'idle', 1 FROM tasks WHERE title LIKE 'Plan task %'`,
    );
    await client.query(
      `INSERT INTO usage_records (id, session_id, type, model, cost_usd)
       SELECT gen_random_uuid(), id, 'token', 'plan-model', 0.5 FROM agent_sessions WHERE cwd_path = '/tmp/plan'`,
    );
    await client.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       SELECT gen_random_uuid(), id, 1, 'system', 'lifecycle', '{"type":"lifecycle","status":"error"}'::jsonb
         FROM (SELECT id, row_number() OVER () AS r FROM agent_sessions WHERE cwd_path = '/tmp/plan') s WHERE r % 5 = 0`,
    );
    for (const table of ["agent_sessions", "usage_records", "agent_messages"]) await client.query(`ANALYZE ${table}`);
    await client.query("ANALYZE tasks");
    await client.query("ANALYZE projects");
    await client.query("ANALYZE teams");
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, params);
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const filters = (overrides: Partial<TaskSearchFilters>): TaskSearchFilters => ({
  query: null,
  kind: "all",
  projectId: null,
  teamId: null,
  lifecycle: "active",
  ...overrides,
});

describe.skipIf(!DB_REACHABLE)("admin task reads use existing indexes", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  const id = randomUUID();
  const cases: Array<[string, TaskSearchFilters, RegExp]> = [
    ["exact id", filters({ query: { kind: "id", id }, lifecycle: "all" }), indexCondition("id", id)],
    [
      "project filter with a partial title",
      filters({ projectId: id, query: { kind: "title", text: "logo" } }),
      indexCondition("project_id", id),
    ],
    ["team filter, any lifecycle", filters({ teamId: id, lifecycle: "all" }), indexCondition("team_id", id)],
  ];

  for (const [label, input, index] of cases) {
    test(`search and total by ${label}`, async () => {
      const { db, statements } = recorder();
      await searchTasks(db, input, {
        after: { sort: "updated", value: "2026-11-01 00:00:00+00", id: randomUUID() },
        limit: 50,
      });
      await countTasks(db, input);
      for (const { sql, params } of statements) {
        const text = await plan(pool, sql, params);
        expect(text).not.toMatch(/Seq Scan on tasks t(?:_1)?\b/);
        expect(text).toMatch(index);
      }
    });
  }

  test("the unfiltered page ordered by creation walks the created_at index", async () => {
    const { db, statements } = recorder();
    await searchTasks(db, filters({}), { after: null, limit: 50, sort: { key: "created", direction: "desc" } });
    const [statement] = statements;
    if (!statement) throw new Error("no statement captured");
    const text = await plan(pool, statement.sql, statement.params);
    expect(text).not.toMatch(/Seq Scan on tasks t(?:_1)?\b/);
    expect(text).toMatch(/Index Scan(?: Backward)? using idx_tasks_(?:active_)?created on tasks t(?:_1)?\b/);
  });

  // The default order (last update) has no global index: an unfiltered page reads the task rows
  // once, like the total beside it, and keeps the newest 51. Any filter narrows it by index (above).
  for (const key of ["cost", "turns", "failures"] as const) {
    test(`ordering by ${key} over a team reads the team's tasks, their sessions and usage by index`, async () => {
      const { db, statements } = recorder();
      await searchTasks(db, filters({ teamId: id }), {
        after: { sort: key, value: "0", id: randomUUID() },
        limit: 50,
        sort: { key, direction: "desc" },
      });
      const [statement] = statements;
      if (!statement) throw new Error("no statement captured");
      const text = await plan(pool, statement.sql, statement.params);
      expect(text).toMatch(indexCondition("team_id", id));
      expect(text).not.toMatch(/Seq Scan on (?:agent_sessions|usage_records)\b/);
      expect(text).toMatch(/agent_sessions_task_id_created_idx/);
    });
  }

  test("the lens counts are one statement that evaluates each session set once, not a probe per task", async () => {
    const { db, statements } = recorder();
    await countTasksByLens(db, filters({}), 30);
    expect(statements).toHaveLength(1);
    const [statement] = statements;
    if (!statement) throw new Error("no statement captured");
    const text = await plan(pool, statement.sql, statement.params);
    // Each lens's set is read once, whole: no subplan probes sessions or links by the outer task's id.
    expect(text).toMatch(/SubPlan 6/);
    expect(text).not.toMatch(/(?:task_id|id) = t\.id/);
  });

  test("detail and a Human task's chats read by key", async () => {
    const { db, statements } = recorder();
    await findTaskDetail(db, id);
    await findMarketplaceChildren(db, "123456789", id);
    const [detail, children] = statements;
    if (!detail || !children) throw new Error("no statement captured");
    const detailPlan = await plan(pool, detail.sql, detail.params);
    expect(detailPlan).not.toMatch(/Seq Scan on tasks\b/);
    expect(detailPlan).toMatch(indexCondition("id", id));
    const childrenPlan = await plan(pool, children.sql, children.params);
    expect(childrenPlan).not.toMatch(/Seq Scan on tasks child\b/);
    expect(childrenPlan).toMatch(/idx_tasks_marketplace_task/);
  });
});
