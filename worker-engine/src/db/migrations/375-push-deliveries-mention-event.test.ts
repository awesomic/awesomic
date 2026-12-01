import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const { Pool } = pg;

const BASE_SQL = await Bun.file("src/db/migrations/216-push-deliveries.sql").text();
// Only the push ledger part of 374: its users/tasks columns are not in this isolated schema.
const PRIOR_EVENT_CHECK = `ALTER TABLE push_deliveries DROP CONSTRAINT IF EXISTS push_deliveries_event_check;
ALTER TABLE push_deliveries ADD CONSTRAINT push_deliveries_event_check
  CHECK (event IN ('needs_input', 'failed', 'finished', 'assigned', 'message'));`;
const UP = await Bun.file("src/db/migrations/375-push-deliveries-mention-event.sql").text();
const DOWN = await Bun.file("src/db/migrations/375-push-deliveries-mention-event.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("migration 375 — push_deliveries 'mention' event", () => {
  test("widens only the event check, and the rollback clears mention rows before narrowing", () => {
    expect(UP).toContain("CHECK (event IN ('needs_input', 'failed', 'finished', 'assigned', 'message', 'mention'))");
    expect(DOWN.indexOf("DELETE FROM push_deliveries WHERE event = 'mention'")).toBeLessThan(
      DOWN.indexOf("ADD CONSTRAINT push_deliveries_event_check"),
    );
    expect(DOWN).toContain("CHECK (event IN ('needs_input', 'failed', 'finished', 'assigned', 'message'))");
  });

  test.skipIf(!DB_REACHABLE)(
    "admits 'mention', still rejects unknown events, and rolls back cleanly",
    async () => {
      const admin = await getTestPool();
      const schema = `push_deliveries_375_${randomUUID().replaceAll("-", "")}`;
      const connectionString =
        process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
      await admin.query(`CREATE SCHEMA ${schema}`);
      const isolated = new Pool({ connectionString, max: 1, options: `-c search_path=${schema}` });
      const userId = randomUUID();
      const taskId = randomUUID();
      try {
        await isolated.query("CREATE TABLE users (id UUID PRIMARY KEY)");
        await isolated.query("CREATE TABLE tasks (id UUID PRIMARY KEY)");
        await isolated.query("INSERT INTO users (id) VALUES ($1)", [userId]);
        await isolated.query("INSERT INTO tasks (id) VALUES ($1)", [taskId]);
        await isolated.query(BASE_SQL);
        await isolated.query(PRIOR_EVENT_CHECK);
        const insert = (event: string, transitionKey: string) =>
          isolated.query(
            `INSERT INTO push_deliveries (user_id, task_id, event, transition_key, endpoint_hash, outcome)
             VALUES ($1, $2, $3, $4, NULL, 'suppressed_prefs')`,
            [userId, taskId, event, transitionKey],
          );

        await expect(insert("mention", "mention:before")).rejects.toMatchObject({ code: "23514" });
        await isolated.query(UP);
        await insert("mention", `mention:${randomUUID()}`);
        await insert("finished", "settled");
        await insert("assigned", "assigned:1");
        await expect(insert("bogus", "bogus")).rejects.toMatchObject({ code: "23514" });

        await isolated.query(DOWN);
        const events = await isolated.query<{ event: string }>("SELECT event FROM push_deliveries ORDER BY event");
        expect(events.rows).toEqual([{ event: "assigned" }, { event: "finished" }]);
        await expect(insert("mention", "mention:after")).rejects.toMatchObject({ code: "23514" });
      } finally {
        await isolated.end();
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      }
    },
    20_000,
  );
});
