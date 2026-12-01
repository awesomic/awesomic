import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/303-project-drive-state.sql").text();
const down = await Bun.file("src/db/migrations/303-project-drive-state.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("303 project drive state migration", () => {
  test("is a side table keyed by project, so writing it never bumps projects.updated_at", () => {
    expect(up).toContain("project_id            UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE");
    expect(up).toContain("last_turn_ended_at    TIMESTAMPTZ NULL");
    expect(up).toContain("bootstrapped_drive_id TEXT NULL");
    expect(up).toContain("last_detached_session_id UUID NULL");
    expect(up).toContain("last_detached_task_id    UUID NULL");
    expect(up).not.toMatch(/ALTER TABLE\s+projects/i);
    expect(down).toContain("DROP TABLE IF EXISTS project_drive_state");
  });

  test.skipIf(!DB_REACHABLE)(
    "applies, keeps the latest turn end, cascades with the project, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `project_drive_state_303_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        await client.query("CREATE TABLE projects (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
        await client.query(up);
        await client.query(up);
        const project = await client.query<{ id: string }>("INSERT INTO projects DEFAULT VALUES RETURNING id");
        const projectId = project.rows[0]?.id;
        const touch = (at: string) =>
          client.query(
            `INSERT INTO project_drive_state (project_id, last_turn_ended_at) VALUES ($1, $2::timestamptz)
           ON CONFLICT (project_id) DO UPDATE
             SET last_turn_ended_at = GREATEST(project_drive_state.last_turn_ended_at, EXCLUDED.last_turn_ended_at)`,
            [projectId, at],
          );
        await touch("2026-10-02T10:00:00Z");
        await touch("2026-10-02T09:00:00Z");
        const latest = await client.query<{
          last_turn_ended_at: Date;
          bootstrapped_drive_id: string | null;
          last_detached_session_id: string | null;
        }>(
          "SELECT last_turn_ended_at, bootstrapped_drive_id, last_detached_session_id FROM project_drive_state WHERE project_id = $1",
          [projectId],
        );
        expect(latest.rows[0]?.last_turn_ended_at.toISOString()).toBe("2026-10-02T10:00:00.000Z");
        expect(latest.rows[0]?.bootstrapped_drive_id).toBeNull();
        expect(latest.rows[0]?.last_detached_session_id).toBeNull();

        await client.query("DELETE FROM projects WHERE id = $1", [projectId]);
        const left = await client.query("SELECT 1 FROM project_drive_state WHERE project_id = $1", [projectId]);
        expect(left.rowCount).toBe(0);

        await client.query(down);
        const table = await client.query("SELECT to_regclass($1) AS name", [`${schema}.project_drive_state`]);
        expect((table.rows[0] as { name: string | null }).name).toBeNull();
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
        client.release();
      }
    },
  );
});
