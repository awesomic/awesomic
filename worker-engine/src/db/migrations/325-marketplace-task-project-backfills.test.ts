import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/325-marketplace-task-project-backfills.sql").text();
const down = await Bun.file("src/db/migrations/325-marketplace-task-project-backfills.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `task_backfills_301_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(up);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

describe("325 marketplace task project backfills migration", () => {
  test("drops the table it adds", () => {
    expect(down).toContain("DROP TABLE IF EXISTS marketplace_task_project_backfills");
  });

  test.skipIf(!DB_REACHABLE)("one row per team, counts never negative, gone with the team", async () => {
    await inScratchSchema(async (client) => {
      const team = await client.query<{ id: string }>("INSERT INTO teams DEFAULT VALUES RETURNING id");
      const teamId = team.rows[0]!.id;
      const row = await client.query<{ synced_tasks: number; finished_at: Date | null }>(
        "INSERT INTO marketplace_task_project_backfills (team_id) VALUES ($1) RETURNING synced_tasks, finished_at",
        [teamId],
      );
      expect(row.rows[0]).toEqual({ synced_tasks: 0, finished_at: null });

      await client.query("SAVEPOINT attempt");
      await expect(
        client.query("UPDATE marketplace_task_project_backfills SET failed_tasks = -1 WHERE team_id = $1", [teamId]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT attempt");

      await client.query("DELETE FROM teams WHERE id = $1", [teamId]);
      expect((await client.query("SELECT 1 FROM marketplace_task_project_backfills")).rowCount).toBe(0);
    });
  });
});
