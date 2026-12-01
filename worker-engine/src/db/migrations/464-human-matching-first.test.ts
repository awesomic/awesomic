import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const briefs = await Bun.file("src/db/migrations/270-marketplace-human-briefing.sql").text();
const up = await Bun.file("src/db/migrations/464-human-matching-first.sql").text();
const down = await Bun.file("src/db/migrations/464-human-matching-first.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `matching_first_464_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    for (const table of ["users", "tasks", "agent_sessions", "marketplace_connections"]) {
      await client.query(`CREATE TABLE ${table} (id UUID PRIMARY KEY DEFAULT gen_random_uuid())`);
    }
    await client.query(briefs);
    await client.query(up);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

describe("464 Talent matching at the first prompt: the brief columns", () => {
  test.skipIf(!DB_REACHABLE)(
    "keeps every existing brief on today's flow, bites its CHECKs, and re-runs cleanly",
    async () => {
      await inScratchSchema(async (client) => {
        await client.query(up);
        const task = await client.query<{ id: string }>("INSERT INTO tasks DEFAULT VALUES RETURNING id");
        const session = await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id");
        const connection = await client.query<{ id: string }>(
          "INSERT INTO marketplace_connections DEFAULT VALUES RETURNING id",
        );
        // The insert code that does not know the new columns yet (expand-only).
        await client.query(
          `INSERT INTO marketplace_human_briefs (task_id, session_id, connection_id, marketplace_project_id)
         VALUES ($1, $2, $3, 7)`,
          [task.rows[0]?.id, session.rows[0]?.id, connection.rows[0]?.id],
        );
        const row = await client.query(
          "SELECT matching_first, send_attempts, initial_send, delivered_revision FROM marketplace_human_briefs",
        );
        expect(row.rows).toEqual([
          { matching_first: false, send_attempts: 0, initial_send: null, delivered_revision: null },
        ]);
        await client.query("SAVEPOINT bad_reason");
        await expect(client.query("UPDATE marketplace_human_briefs SET matching_reason_code = 'nope'")).rejects.toThrow(
          /matching_reason_code_check/,
        );
        await client.query("ROLLBACK TO SAVEPOINT bad_reason");
        await client.query("SAVEPOINT half_delivered");
        await expect(client.query("UPDATE marketplace_human_briefs SET delivered_revision = 1")).rejects.toThrow(
          /delivered_check/,
        );
        await client.query("ROLLBACK TO SAVEPOINT half_delivered");
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("rolls back", async () => {
    await inScratchSchema(async (client) => {
      await client.query(down);
      const column = await client.query(
        "SELECT 1 FROM information_schema.columns WHERE table_name = 'marketplace_human_briefs' AND column_name = 'matching_first' AND table_schema = current_schema()",
      );
      expect(column.rows).toEqual([]);
    });
  });
});
