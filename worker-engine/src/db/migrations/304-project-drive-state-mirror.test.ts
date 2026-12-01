import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const base = await Bun.file("src/db/migrations/303-project-drive-state.sql").text();
const up = await Bun.file("src/db/migrations/304-project-drive-state-mirror.sql").text();
const down = await Bun.file("src/db/migrations/304-project-drive-state-mirror.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("304 project drive state mirror migration", () => {
  test("adds the mirror columns forward, without editing the applied 303 table", () => {
    expect(base).not.toContain("files_refresh_pending");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS files_refresh_pending BOOLEAN NOT NULL DEFAULT FALSE");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS files_mirror_incomplete BOOLEAN NOT NULL DEFAULT FALSE");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS left_drive_at TIMESTAMPTZ NULL");
    expect(down).toContain("DROP COLUMN IF EXISTS files_refresh_pending");
  });

  test.skipIf(!DB_REACHABLE)("upgrades a table 303 already created, keeps its rows, and rolls back", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `project_drive_state_304_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(base);
      const project = await client.query<{ id: string }>("INSERT INTO projects DEFAULT VALUES RETURNING id");
      const projectId = project.rows[0]?.id;
      await client.query("INSERT INTO project_drive_state (project_id, bootstrapped_drive_id) VALUES ($1, 'drive_1')", [
        projectId,
      ]);

      await client.query(up);
      await client.query(up);
      const row = await client.query<{
        bootstrapped_drive_id: string | null;
        files_refresh_pending: boolean;
        files_mirror_incomplete: boolean;
        left_drive_at: Date | null;
      }>(
        `SELECT bootstrapped_drive_id, files_refresh_pending, files_mirror_incomplete, left_drive_at
           FROM project_drive_state WHERE project_id = $1`,
        [projectId],
      );
      expect(row.rows[0]).toEqual({
        bootstrapped_drive_id: "drive_1",
        files_refresh_pending: false,
        files_mirror_incomplete: false,
        left_drive_at: null,
      });

      await client.query(down);
      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'project_drive_state' AND column_name = 'files_refresh_pending'`,
        [schema],
      );
      expect(columns.rowCount).toBe(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
