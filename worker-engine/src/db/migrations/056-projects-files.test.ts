/**
 * Migration 056 — projects + folders + files + versions + canvas + chat_scopes.
 *
 * Exercises the forward migration (run implicitly by `getTestPool()`) and
 * asserts schema, constraints, triggers, and backfill behaviour.
 *
 * Tests gracefully skip when DATABASE_URL is unreachable, matching the pattern
 * used by other worker-engine DB tests (teams.test.ts).
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../__tests__/setup.ts";
import { assertTablesExist, getColumnsByName } from "./migration-test-helpers.ts";

const DB_AVAILABLE = await isDbReachable();

async function seedProject(client: PgClient, label: string): Promise<string> {
  const teamId = randomUUID();
  const projectId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $3)`, [
    teamId,
    `Migration 056 ${label}`,
    `migration-056-${label}-${teamId}`,
  ]);
  await client.query(`INSERT INTO projects (id, team_id, name, slug) VALUES ($1, $2, $3, $4)`, [
    projectId,
    teamId,
    `Migration 056 ${label}`,
    `migration-056-${label}-${projectId}`,
  ]);
  return projectId;
}

describe.skipIf(!DB_AVAILABLE)("migration 056 — projects + files schema", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  // ──────────────────────────────────────────────────────────────────
  // Schema presence
  // ──────────────────────────────────────────────────────────────────

  test("all new tables exist", async () => {
    const expected = [
      "chat_scopes",
      "project_canvas_items",
      "project_file_versions",
      "project_files",
      "project_folders",
      "projects",
    ];
    const found = await assertTablesExist(pool, expected);
    expect(found).toEqual(expected);
  });

  test("tasks.project_id column added (and is NULLABLE)", async () => {
    const cols = await getColumnsByName(pool, "tasks");
    const projectId = cols.get("project_id");
    expect(projectId).toBeDefined();
    expect(projectId?.is_nullable).toBe("YES");
    expect(projectId?.data_type).toBe("uuid");
  });

  test("teams gained design_md + feature_flags columns", async () => {
    const cols = await getColumnsByName(pool, "teams");
    expect(cols.get("design_md")?.data_type).toBe("text");
    expect(cols.get("feature_flags")?.data_type).toBe("jsonb");
  });

  // ──────────────────────────────────────────────────────────────────
  // Inbox backfill per team
  // ──────────────────────────────────────────────────────────────────

  test("a self-seeded team can have exactly one Inbox project", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Migration 056 Inbox', $2)`, [
        teamId,
        `migration-056-inbox-${teamId}`,
      ]);
      const { rows } = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM projects WHERE team_id = $1 AND kind = 'inbox'`,
        [teamId],
      );
      expect(rows[0]?.n).toBe("1");
    });
  });

  test("second Inbox insert for the same team is rejected by uq_projects_team_inbox", async () => {
    await withTx(pool, async (client) => {
      const teamId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Migration 056 Inbox', $2)`, [
        teamId,
        `migration-056-inbox-${teamId}`,
      ]);
      await expect(
        client.query(`INSERT INTO projects (team_id, name, slug, kind) VALUES ($1, 'Inbox 2', $2, 'inbox')`, [
          teamId,
          `migration-056-inbox-2-${teamId}`,
        ]),
      ).rejects.toThrow();
    });
  });

  // ──────────────────────────────────────────────────────────────────
  // Constraints + triggers
  // ──────────────────────────────────────────────────────────────────

  test("folder cycle guard blocks A→B→A", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "cycle");
      const a = await client.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, name) VALUES ($1, 'A') RETURNING id`,
        [projectId],
      );
      const b = await client.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'B') RETURNING id`,
        [projectId, a.rows[0]?.id],
      );
      await expect(
        client.query(`UPDATE project_folders SET parent_folder_id = $1 WHERE id = $2`, [b.rows[0]?.id, a.rows[0]?.id]),
      ).rejects.toThrow(/cycle/i);
    });
  });

  test("polymorphic address CHECK: link kind needs external_url, file kind needs storage_path", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "address-check");
      // link without external_url → CHECK violation
      await client.query("SAVEPOINT invalid_link");
      await expect(
        client.query(`INSERT INTO project_files (project_id, kind, name) VALUES ($1, 'link', 'bad.link')`, [projectId]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT invalid_link");
      // file without storage_path → CHECK violation
      await client.query("SAVEPOINT invalid_file");
      await expect(
        client.query(`INSERT INTO project_files (project_id, kind, name) VALUES ($1, 'file', 'bad.file')`, [projectId]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT invalid_file");
      // valid link
      await client.query(
        `INSERT INTO project_files (project_id, kind, name, external_url)
         VALUES ($1, 'link', 'good.link', 'https://example.com')`,
        [projectId],
      );
      // valid legacy generated artifact pointer; size may be unknown until copied
      await client.query(
        `INSERT INTO project_files (project_id, kind, name, storage_path)
         VALUES ($1, 'generated_artifact', 'generated.html', 'run/ui_design/index.html')`,
        [projectId],
      );
    });
  });

  test("one design_md per (project, folder) scope (partial unique index)", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "design-md");
      await client.query(
        `INSERT INTO project_files (project_id, kind, name, storage_path, size_bytes)
         VALUES ($1, 'design_md', 'DESIGN.md', 'teams/x/projects/y/design.md', 12)`,
        [projectId],
      );
      // Second design_md in same (project, null-folder) → reject
      await expect(
        client.query(
          `INSERT INTO project_files (project_id, kind, name, storage_path, size_bytes)
           VALUES ($1, 'design_md', 'DESIGN.md.2', 'teams/x/projects/y/design2.md', 12)`,
          [projectId],
        ),
      ).rejects.toThrow();
    });
  });

  test("trg_cleanup_canvas_on_file_delete removes canvas items on hard file delete", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "orphan-cleanup");
      const file = await client.query<{ id: string }>(
        `INSERT INTO project_files (project_id, kind, name, storage_path, size_bytes)
         VALUES ($1, 'file', 'o.png', 'teams/x/projects/y/o.png', 12) RETURNING id`,
        [projectId],
      );
      await client.query(`INSERT INTO project_canvas_items (project_id, item_kind, item_id) VALUES ($1, 'file', $2)`, [
        projectId,
        file.rows[0]?.id,
      ]);
      await client.query(`DELETE FROM project_files WHERE id = $1`, [file.rows[0]?.id]);
      const { rows } = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM project_canvas_items WHERE item_id = $1`,
        [file.rows[0]?.id],
      );
      expect(rows[0]?.n).toBe("0");
    });
  });

  test("trg_cleanup_canvas_on_file_soft_delete removes canvas items when deleted_at is set", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "file-soft-delete");
      const file = await client.query<{ id: string }>(
        `INSERT INTO project_files (project_id, kind, name, storage_path, size_bytes)
         VALUES ($1, 'file', 'soft.png', 'teams/x/projects/y/soft.png', 12) RETURNING id`,
        [projectId],
      );
      await client.query(`INSERT INTO project_canvas_items (project_id, item_kind, item_id) VALUES ($1, 'file', $2)`, [
        projectId,
        file.rows[0]?.id,
      ]);
      await client.query(`UPDATE project_files SET deleted_at = now() WHERE id = $1`, [file.rows[0]?.id]);
      const { rows } = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM project_canvas_items WHERE item_id = $1`,
        [file.rows[0]?.id],
      );
      expect(rows[0]?.n).toBe("0");
    });
  });

  test("trg_cleanup_canvas_on_folder_delete removes canvas items on hard folder delete", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "folder-delete");
      const folder = await client.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, name) VALUES ($1, 'Hard delete') RETURNING id`,
        [projectId],
      );
      await client.query(
        `INSERT INTO project_canvas_items (project_id, item_kind, item_id) VALUES ($1, 'folder', $2)`,
        [projectId, folder.rows[0]?.id],
      );
      await client.query(`DELETE FROM project_folders WHERE id = $1`, [folder.rows[0]?.id]);
      const { rows } = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM project_canvas_items WHERE item_id = $1`,
        [folder.rows[0]?.id],
      );
      expect(rows[0]?.n).toBe("0");
    });
  });

  test("trg_cleanup_canvas_on_folder_soft_delete removes canvas items when deleted_at is set", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "folder-soft-delete");
      const folder = await client.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, name) VALUES ($1, 'Soft delete') RETURNING id`,
        [projectId],
      );
      await client.query(
        `INSERT INTO project_canvas_items (project_id, item_kind, item_id) VALUES ($1, 'folder', $2)`,
        [projectId, folder.rows[0]?.id],
      );
      await client.query(`UPDATE project_folders SET deleted_at = now() WHERE id = $1`, [folder.rows[0]?.id]);
      const { rows } = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM project_canvas_items WHERE item_id = $1`,
        [folder.rows[0]?.id],
      );
      expect(rows[0]?.n).toBe("0");
    });
  });

  test("trg_cleanup_canvas_on_run_delete removes task artifact canvas items", async () => {
    await withTx(pool, async (client) => {
      const projectId = await seedProject(client, "run-delete");
      const taskId = randomUUID();
      await client.query(`INSERT INTO tasks (id, title, project_id) VALUES ($1, 'Migration 056 run delete', $2)`, [
        taskId,
        projectId,
      ]);
      const run = await client.query<{ id: string }>(
        `INSERT INTO runs (task_id, idempotency_key, role)
         VALUES ($1, $2, 'ui_designer') RETURNING id`,
        [taskId, `migration-056-run-delete-${taskId}`],
      );
      await client.query(
        `INSERT INTO project_canvas_items (project_id, item_kind, item_id) VALUES ($1, 'task_artifact', $2)`,
        [projectId, run.rows[0]?.id],
      );
      await client.query(`DELETE FROM runs WHERE id = $1`, [run.rows[0]?.id]);
      const { rows } = await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM project_canvas_items WHERE item_id = $1`,
        [run.rows[0]?.id],
      );
      expect(rows[0]?.n).toBe("0");
    });
  });
});
