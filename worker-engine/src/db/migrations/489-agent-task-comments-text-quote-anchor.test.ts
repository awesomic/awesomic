import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/489-agent-task-comments-text-quote-anchor.sql").text();
const down = await Bun.file("src/db/migrations/489-agent-task-comments-text-quote-anchor.down.sql").text();
const DB_REACHABLE = await isDbReachable();

/** The point and thread columns the constraint reads, as migrations 094 and 129 left them. */
const COMMENTS_TABLE = `CREATE TABLE agent_task_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  text TEXT NOT NULL,
  node_id TEXT,
  x DOUBLE PRECISION,
  y DOUBLE PRECISION,
  parent_comment_id UUID
)`;

const INSERT_QUOTE = `INSERT INTO agent_task_comments (text, anchor_quote, anchor_prefix, anchor_suffix, node_id, x, y, parent_comment_id)
  VALUES ('tighten this', $1, $2, $3, $4, $5, $6, $7)`;

describe("489 agent task comments text quote anchor migration", () => {
  test("adds three nullable columns and one check, and the down drops both", () => {
    expect(up).toContain("ADD COLUMN IF NOT EXISTS anchor_quote TEXT");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS anchor_prefix TEXT");
    expect(up).toContain("ADD COLUMN IF NOT EXISTS anchor_suffix TEXT");
    expect(up).toContain("NOT VALID");
    // The runner wraps the file in one transaction: a VALIDATE would scan the table under the ALTER's lock.
    expect(up).not.toContain("VALIDATE CONSTRAINT");
    expect(down).toContain("DROP CONSTRAINT IF EXISTS agent_task_comments_text_quote_check");
    expect(down).toContain("DROP COLUMN IF EXISTS anchor_quote");
  });

  test.skipIf(!DB_REACHABLE)(
    "keeps point comments, accepts a passage, refuses a broken one, and round-trips",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `quote_489_${randomUUID().replaceAll("-", "")}`;
      const refuses = async (params: unknown[]): Promise<void> => {
        await client.query("SAVEPOINT probe");
        await expect(client.query(INSERT_QUOTE, params)).rejects.toThrow(/agent_task_comments_text_quote_check/);
        await client.query("ROLLBACK TO SAVEPOINT probe");
      };
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}, public`);
        await client.query(COMMENTS_TABLE);
        // A point comment written before the migration survives its validation.
        await client.query("INSERT INTO agent_task_comments (text, x, y) VALUES ('old pin', 10, 20)");

        await client.query(up);
        await client.query(up); // idempotent

        await client.query("INSERT INTO agent_task_comments (text, x, y) VALUES ('new pin', 1, 2)");
        await client.query(INSERT_QUOTE, ["the passage", "before ", " after", null, null, null, null]);
        await client.query(INSERT_QUOTE, ["q".repeat(2000), "p".repeat(64), "s".repeat(64), null, null, null, null]);

        await refuses(["   ", "", "", null, null, null, null]);
        await refuses(["q".repeat(2001), "", "", null, null, null, null]);
        await refuses(["quote", "p".repeat(65), "", null, null, null, null]);
        await refuses(["quote", null, "", null, null, null, null]);
        await refuses(["quote", "", "", null, 10, 20, null]);
        await refuses(["quote", "", "", "#hero", null, null, null]);
        await refuses(["quote", "", "", null, null, null, randomUUID()]);
        // Context without a quote is neither shape.
        await refuses([null, "before", "", null, null, null, null]);
        await refuses([null, null, " after", null, null, null, null]);

        await client.query(down);
        const columns = await client.query(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = $1 AND table_name = 'agent_task_comments' AND column_name LIKE 'anchor_%'`,
          [schema],
        );
        expect(columns.rowCount).toBe(0);
        expect((await client.query("SELECT text FROM agent_task_comments ORDER BY text")).rows.length).toBe(4);
        await client.query(up);
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
