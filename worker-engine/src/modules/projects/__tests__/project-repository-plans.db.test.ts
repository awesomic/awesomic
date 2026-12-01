/**
 * Pins the admin project reads to existing indexes. Each read's real SQL is captured and
 * EXPLAINed inside a rolled-back transaction that first seeds a few thousand projects (and a
 * task and a site in each) and analyzes them, so the planner sees a table worth indexing (an
 * empty table is always cheapest to scan; the database-performance guide, step 2). The seed
 * goes into temporary copies of those tables, so the shared database later suites plan against
 * keeps its statistics. The filtered column must appear as an index condition on `projects p`.
 * The unfiltered list and a partial name across teams are not pinned: no index serves them
 * (MODULE.md).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { shadowWithTempCopies } from "../../../__tests__/query-plan.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import type { ProjectSearchFilters } from "../domain/project.ts";
import { countProjects, findProjectDetail, searchProjects } from "../infra/project-repository.ts";

const DB_REACHABLE = await isDbReachable();

/** The plan narrows by `column = 'value'` through an index, not a filter over every row. */
function indexCondition(column: string, value: string): RegExp {
  return new RegExp(`(?:Index|Recheck) Cond: \\(+(?:p\\.)?${column} = '${value}'`);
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
    await shadowWithTempCopies(client, ["teams", "projects", "tasks", "sites"]);
    // 200 teams holding 4,000 projects, one task and one site each (the copies have no triggers,
    // so the activity clock a new task gets is written here).
    await client.query(
      `INSERT INTO teams (id, name, slug)
       SELECT gen_random_uuid(), 'plan team ' || n, 'plan-team-' || n || '-' || gen_random_uuid()
         FROM generate_series(1, 200) n`,
    );
    await client.query(
      `INSERT INTO projects (team_id, name, slug, created_at)
       SELECT t.id, 'Plan project ' || n, 'plan-' || n, NOW() - make_interval(secs => n)
         FROM (SELECT id, row_number() OVER () AS r FROM teams WHERE name LIKE 'plan team %') t
         JOIN generate_series(1, 4000) n ON n % 200 = t.r - 1`,
    );
    await client.query(
      `INSERT INTO tasks (id, title, team_id, project_id, last_activity_at)
       SELECT gen_random_uuid(), 'Plan task', p.team_id, p.id, NOW() FROM projects p WHERE p.name LIKE 'Plan project %'`,
    );
    await client.query(
      `INSERT INTO sites (project_id, name, slug, status)
       SELECT p.id, 'Plan site', 'plan-site', 'published' FROM projects p WHERE p.name LIKE 'Plan project %'`,
    );
    for (const table of ["projects", "tasks", "sites"]) await client.query(`ANALYZE ${table}`);
    await client.query("ANALYZE teams");
    const { rows } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`, params);
    return rows.map((row) => row["QUERY PLAN"]).join("\n");
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

const filters = (overrides: Partial<ProjectSearchFilters>): ProjectSearchFilters => ({
  query: null,
  teamId: null,
  ownerUserId: null,
  status: "active",
  ...overrides,
});

describe.skipIf(!DB_REACHABLE)("admin project reads use existing indexes", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  const id = randomUUID();
  const cases: Array<[string, ProjectSearchFilters, RegExp]> = [
    ["exact id", filters({ query: { kind: "id", id }, status: "all" }), indexCondition("id", id)],
    [
      "team filter with a partial name",
      filters({ teamId: id, query: { kind: "name", text: "brand" } }),
      indexCondition("team_id", id),
    ],
    ["owner filter", filters({ ownerUserId: id, status: "all" }), indexCondition("created_by", id)],
  ];

  for (const [label, input, index] of cases) {
    test(`search and total by ${label}`, async () => {
      const { db, statements } = recorder();
      await searchProjects(db, input, {
        after: { sort: "updated", value: "2026-11-28 17:48:50.162123+00", id: randomUUID() },
        limit: 50,
      });
      await countProjects(db, input);
      for (const { sql, params } of statements) {
        const text = await plan(pool, sql, params);
        expect(text).not.toMatch(/Seq Scan on projects p\b/);
        expect(text).toMatch(index);
      }
    });
  }

  test("a page reads each row's tasks and sites through their project indexes", async () => {
    const { db, statements } = recorder();
    await searchProjects(db, filters({ teamId: id }), {
      after: null,
      limit: 50,
      sort: { key: "tasks", direction: "desc" },
    });
    const [statement] = statements;
    if (!statement) throw new Error("no statement captured");
    const text = await plan(pool, statement.sql, statement.params);
    expect(text).not.toMatch(/Seq Scan on (projects|tasks|sites)\b/);
    expect(text).toMatch(indexCondition("team_id", id));
  });

  test("detail reads tasks and sites through their project indexes", async () => {
    const { db, statements } = recorder();
    await findProjectDetail(db, id);
    const [statement] = statements;
    if (!statement) throw new Error("no statement captured");
    const text = await plan(pool, statement.sql, statement.params);
    expect(text).not.toMatch(/Seq Scan on (projects|tasks|sites)\b/);
    expect(text).toMatch(indexCondition("id", id));
  });
});
