/**
 * Migration 094 — v2 task-scoped comments + file usage.
 *
 * Proves compatibility is additive: legacy rows remain in place while the v2
 * tables receive an idempotent task-scoped backfill.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool, withTx } from "../../__tests__/setup.ts";
import { getColumnsByName } from "./migration-test-helpers.ts";

const DB_AVAILABLE = await isDbReachable();
const MIGRATION_SQL = readFileSync(join(import.meta.dir, "094-v2-task-comments-file-usage.sql"), "utf-8");

describe.skipIf(!DB_AVAILABLE)("migration 094 — v2 comments + file usage", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  let projectId: string;
  let taskId: string;
  let runId: string;
  let fileId: string;

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    userId = randomUUID();
    projectId = randomUUID();
    taskId = randomUUID();
    runId = randomUUID();
    fileId = randomUUID();

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'm094', $2)`, [teamId, `m094-${teamId}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'm094', $3)`, [
      userId,
      `m094-${userId}@test.local`,
      teamId,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug)
       VALUES ($1, $2, 'm094 project', $3)`,
      [projectId, teamId, `m094-${projectId}`],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES ($1, 'm094 task', $2, $3, $4)`,
      [taskId, teamId, userId, projectId],
    );
    await pool.query(
      `INSERT INTO runs (id, task_id, idempotency_key, role)
       VALUES ($1, $2, $3, 'agentic')`,
      [runId, taskId, `m094-${runId}`],
    );
    await pool.query(
      `INSERT INTO project_files (id, project_id, kind, name, storage_path, size_bytes)
       VALUES ($1, $2, 'file', 'brand-logo.svg', '/tmp/brand-logo.svg', 1)`,
      [fileId, projectId],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("tables exist with task-scoped columns", async () => {
    const comments = await getColumnsByName(pool, "agent_task_comments");
    expect(comments.get("task_id")?.is_nullable).toBe("NO");
    expect(comments.get("session_id")?.is_nullable).toBe("YES");
    expect(comments.get("source_comment_id")?.is_nullable).toBe("YES");
    expect(comments.get("target_path")?.is_nullable).toBe("NO");

    const usage = await getColumnsByName(pool, "agent_file_usage");
    expect(usage.get("task_id")?.is_nullable).toBe("NO");
    expect(usage.get("session_id")?.is_nullable).toBe("YES");
    expect(usage.get("source_usage_id")?.is_nullable).toBe("YES");
    expect(usage.get("file_id")?.is_nullable).toBe("NO");
  });

  test("backfills legacy rows idempotently without deleting source data", async () => {
    // The backfill rewrites every legacy row in the database, not only this test's,
    // so it runs inside a transaction that rolls back.
    await withTx(pool, async (client) => {
      const commentId = randomUUID();
      const usageId = randomUUID();
      await client.query(
        `INSERT INTO element_comments (
           id, run_id, step_id, text, x, y, viewport, target_artifact_run_id,
           target_artifact_phase, page_slug, scope
         )
         VALUES ($1, $2, 'ui_design', 'tighten hero copy', 12.5, 30.25, 'desktop', $2, 'ui_design', 'pricing', 'page')`,
        [commentId, runId],
      );
      await client.query(
        `INSERT INTO project_file_usage (id, run_id, file_id, phase, role, usage_type)
         VALUES ($1, $2, $3, 'ui_design', 'ui_designer', 'reference_only')`,
        [usageId, runId, fileId],
      );

      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);

      const comments = await client.query<{ count: string; task_id: string; target_path: string; text: string }>(
        `SELECT COUNT(*) OVER ()::text AS count, task_id::text, target_path, text
           FROM agent_task_comments
          WHERE source_comment_id = $1`,
        [commentId],
      );
      expect(comments.rows[0]).toMatchObject({
        count: "1",
        task_id: taskId,
        target_path: "pricing.html",
        text: "tighten hero copy",
      });

      const usage = await client.query<{ count: string; task_id: string; file_id: string; usage_type: string }>(
        `SELECT COUNT(*) OVER ()::text AS count, task_id::text, file_id::text, usage_type
           FROM agent_file_usage
          WHERE source_usage_id = $1`,
        [usageId],
      );
      expect(usage.rows[0]).toMatchObject({
        count: "1",
        task_id: taskId,
        file_id: fileId,
        usage_type: "reference_only",
      });

      const legacy = await client.query<{ comments: string; usage: string }>(
        `SELECT
           (SELECT COUNT(*)::text FROM element_comments WHERE id = $1) AS comments,
           (SELECT COUNT(*)::text FROM project_file_usage WHERE id = $2) AS usage`,
        [commentId, usageId],
      );
      expect(legacy.rows[0]).toEqual({ comments: "1", usage: "1" });
    });
  });
});
