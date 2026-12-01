import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/435-talent-brief-source.sql").text();
const down = await Bun.file("src/db/migrations/435-talent-brief-source.down.sql").text();
const available = await isDbReachable();

describe("talent brief source migration", () => {
  test.skipIf(!available)(
    "records agent or form, leaves older briefs empty, refuses anything else, and rolls back",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `briefsrc435_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE marketplace_human_briefs (task_id UUID PRIMARY KEY)");
        const older = randomUUID();
        await client.query("INSERT INTO marketplace_human_briefs (task_id) VALUES ($1)", [older]);
        await client.query(up);

        const read = await client.query<{ brief_source: string | null }>(
          "SELECT brief_source FROM marketplace_human_briefs WHERE task_id = $1",
          [older],
        );
        expect(read.rows[0]?.brief_source).toBeNull();
        for (const source of ["agent", "form"]) {
          await client.query("INSERT INTO marketplace_human_briefs (task_id, brief_source) VALUES ($1, $2)", [
            randomUUID(),
            source,
          ]);
        }
        await client.query("SAVEPOINT refused");
        await expect(
          client.query("INSERT INTO marketplace_human_briefs (task_id, brief_source) VALUES ($1, 'chat')", [
            randomUUID(),
          ]),
        ).rejects.toThrow(/marketplace_human_briefs_brief_source_check/);
        await client.query("ROLLBACK TO SAVEPOINT refused");

        await client.query(down);
        await client.query(down);
        const columns = await client.query(
          `SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'marketplace_human_briefs' AND column_name = 'brief_source'`,
          [schema],
        );
        expect(columns.rowCount).toBe(0);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
