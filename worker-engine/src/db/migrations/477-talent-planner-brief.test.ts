import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/477-talent-planner-brief.sql").text();
const down = await Bun.file("src/db/migrations/477-talent-planner-brief.down.sql").text();
const available = await isDbReachable();

describe("talent planner brief migration", () => {
  test.skipIf(!available)("adds a nullable planner description, re-runs cleanly, and rolls back", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `planner477_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query("CREATE TABLE marketplace_human_briefs (task_id UUID PRIMARY KEY)");
      const existing = randomUUID();
      await client.query("INSERT INTO marketplace_human_briefs (task_id) VALUES ($1)", [existing]);
      await client.query(up);
      await client.query(up);
      const planner = randomUUID();
      await client.query("INSERT INTO marketplace_human_briefs (task_id, planner_description) VALUES ($1, $2)", [
        planner,
        "A landing page.\n\n- Deadline: ",
      ]);
      const read = await client.query<{ task_id: string; planner_description: string | null }>(
        "SELECT task_id, planner_description FROM marketplace_human_briefs WHERE task_id = ANY($1::uuid[])",
        [[existing, planner]],
      );
      expect(new Map(read.rows.map((row) => [row.task_id, row.planner_description]))).toEqual(
        new Map([
          [existing, null],
          [planner, "A landing page.\n\n- Deadline: "],
        ]),
      );
      await client.query(down);
      const columns = await client.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND column_name = 'planner_description'",
        [schema],
      );
      expect(columns.rows).toHaveLength(0);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
