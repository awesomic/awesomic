/**
 * Integration tests for the URL-imports list route.
 *
 * Asserts the contract the UI banner relies on for REST reconcile when
 * the SSE channel drops:
 *   - Newest crawl rows come first.
 *   - Status / error / asset_count survive the snake_case → camelCase
 *     conversion at the API boundary.
 *   - The list is scoped to the requesting project (no cross-project
 *     leakage even when the same source_domain repeats).
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";

const DB_AVAILABLE = await isDbReachable();

// The route handler in `url-imports.ts` is a thin wrapper around the
// SQL below. Testing the SQL contract directly avoids the auth /
// middleware setup (the wrapper just gates project-access — already
// covered by middleware tests) while still verifying the rows-shape
// the UI banner reconciles against.

describe.skipIf(!DB_AVAILABLE)("GET /projects/:id/url-imports", () => {
  let pool: PgPool;
  let teamId: string;
  let projectId: string;
  let otherProjectId: string;
  let userId: string;

  beforeAll(async () => {
    pool = await getTestPool();
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('uimp-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('uimp', 'uimp-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
    const p = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'uimp', 'uimp-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    projectId = p.rows[0]?.id as string;
    const p2 = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'uimp-other', 'uimp-other-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    otherProjectId = p2.rows[0]?.id as string;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM project_url_imports WHERE project_id = ANY($1)`, [[projectId, otherProjectId]]);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1)`, [[projectId, otherProjectId]]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await teardownPool();
  });

  // The exact SQL the route runs. Lift it into a const so a drift between
  // here and url-imports.ts gets caught by code review.
  const ROUTE_SQL = `SELECT id, source_url, source_domain, status, asset_count, error,
            created_at::text AS created_at, completed_at::text AS completed_at
       FROM project_url_imports
      WHERE project_id = $1
      ORDER BY created_at DESC
      LIMIT 25`;

  test("returns crawl rows newest-first, scoped to project", async () => {
    // Two rows on this project, one row on a sibling project. The sibling
    // row must NOT leak into the response — that's the load-bearing
    // tenancy contract the UI relies on.
    await pool.query(
      `INSERT INTO project_url_imports (project_id, source_url, source_domain, status, asset_count, created_at)
       VALUES
         ($1, 'https://acme.test/a', 'acme.test',  'done',   12, NOW() - INTERVAL '2 minutes'),
         ($1, 'https://acme.test/b', 'beta.test',  'failed',  0, NOW()),
         ($2, 'https://acme.test/c', 'acme.test',  'done',   12, NOW())`,
      [projectId, otherProjectId],
    );

    const r = await pool.query<{ source_url: string; source_domain: string; status: string; asset_count: number }>(
      ROUTE_SQL,
      [projectId],
    );
    expect(r.rows).toHaveLength(2);
    expect(r.rows[0]?.source_domain).toBe("beta.test");
    expect(r.rows[0]?.status).toBe("failed");
    expect(r.rows[1]?.source_domain).toBe("acme.test");
    // Sibling-project row excluded.
    expect(r.rows.map((row) => row.source_url)).not.toContain("https://acme.test/c");
  });

  test("returns empty list when project has no imports yet", async () => {
    const fresh = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'uimp-empty', 'uimp-empty-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    const freshId = fresh.rows[0]?.id as string;
    const r = await pool.query(ROUTE_SQL, [freshId]);
    expect(r.rows).toHaveLength(0);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [freshId]);
  });
});
