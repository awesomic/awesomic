import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/315-tasks-status-on-hold.sql").text();
const DOWN = await Bun.file("src/db/migrations/315-tasks-status-on-hold.down.sql").text();
const DB_REACHABLE = await isDbReachable();

const PRIOR_STATUSES = `'draft', 'running', 'review', 'completed', 'failed',
    'waiting_selection', 'waiting_review', 'awaiting_direction'`;

describe("315 tasks.status on_hold migration", () => {
  test("re-adds the canonical constraint with on_hold and keeps the eight existing members", () => {
    expect(UP).toContain("DROP CONSTRAINT IF EXISTS chk_tasks_status");
    expect(UP).toContain(PRIOR_STATUSES);
    expect(UP).toContain("'on_hold'");
    // A superset needs no validating scan under the table lock.
    expect(UP).toContain(") NOT VALID;");
  });

  test("rollback parks on_hold rows as draft before the narrower check returns", () => {
    expect(DOWN).toContain(PRIOR_STATUSES);
    expect(DOWN).not.toContain("'on_hold'\n");
    expect(DOWN.indexOf("SET status = 'draft'")).toBeLessThan(DOWN.indexOf("ADD CONSTRAINT chk_tasks_status"));
  });

  test.skipIf(!DB_REACHABLE)("admits on_hold after up, and down leaves no row the old check rejects", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `tasks_on_hold_315_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE tasks (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        status TEXT NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        CONSTRAINT chk_tasks_status CHECK (status IN (${PRIOR_STATUSES}))
      )`);
      await client.query(`INSERT INTO tasks (status) VALUES ('completed')`);

      await client.query("SAVEPOINT before_up");
      await expect(client.query(`INSERT INTO tasks (status) VALUES ('on_hold')`)).rejects.toThrow(/chk_tasks_status/);
      await client.query("ROLLBACK TO SAVEPOINT before_up");

      await client.query(UP);
      await client.query(`INSERT INTO tasks (status) VALUES ('on_hold')`);
      await client.query("SAVEPOINT unknown_member");
      await expect(client.query(`INSERT INTO tasks (status) VALUES ('parked')`)).rejects.toThrow(/chk_tasks_status/);
      await client.query("ROLLBACK TO SAVEPOINT unknown_member");

      await client.query(DOWN);
      const statuses = await client.query<{ status: string }>(`SELECT status FROM tasks ORDER BY status`);
      expect(statuses.rows.map((row) => row.status)).toEqual(["completed", "draft"]);
      await client.query("SAVEPOINT after_down");
      await expect(client.query(`INSERT INTO tasks (status) VALUES ('on_hold')`)).rejects.toThrow(/chk_tasks_status/);
      await client.query("ROLLBACK TO SAVEPOINT after_down");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
