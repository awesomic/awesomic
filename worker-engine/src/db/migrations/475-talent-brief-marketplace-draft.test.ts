import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const before = await Bun.file("src/db/migrations/435-talent-brief-source.sql").text();
const up = await Bun.file("src/db/migrations/475-talent-brief-marketplace-draft.sql").text();
const down = await Bun.file("src/db/migrations/475-talent-brief-marketplace-draft.down.sql").text();
const available = await isDbReachable();

describe("talent brief Marketplace draft migration", () => {
  test.skipIf(!available)(
    "records a Marketplace-drafted brief, keeps the draft, and rolls it back to the form",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `briefdraft475_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query("CREATE TABLE marketplace_human_briefs (task_id UUID PRIMARY KEY)");
        await client.query(before);
        const agent = randomUUID();
        await client.query("INSERT INTO marketplace_human_briefs (task_id, brief_source) VALUES ($1, 'agent')", [
          agent,
        ]);
        await client.query(up);
        await client.query(up);

        const drafted = randomUUID();
        const draft = { from_message_id: randomUUID(), draft: null };
        await client.query(
          "INSERT INTO marketplace_human_briefs (task_id, brief_source, form_draft) VALUES ($1, 'marketplace', $2::jsonb)",
          [drafted, JSON.stringify(draft)],
        );
        const read = await client.query<{ task_id: string; brief_source: string; form_draft: unknown }>(
          "SELECT task_id, brief_source, form_draft FROM marketplace_human_briefs ORDER BY brief_source",
        );
        expect(read.rows).toEqual([
          { task_id: agent, brief_source: "agent", form_draft: null },
          { task_id: drafted, brief_source: "marketplace", form_draft: draft },
        ]);
        await client.query("SAVEPOINT refused");
        await expect(
          client.query("INSERT INTO marketplace_human_briefs (task_id, brief_source) VALUES ($1, 'chat')", [
            randomUUID(),
          ]),
        ).rejects.toThrow(/marketplace_human_briefs_brief_source_check/);
        await client.query("ROLLBACK TO SAVEPOINT refused");

        await client.query(down);
        await client.query(down);
        const rolledBack = await client.query<{ brief_source: string }>(
          "SELECT brief_source FROM marketplace_human_briefs WHERE task_id = $1",
          [drafted],
        );
        expect(rolledBack.rows[0]?.brief_source).toBe("form");
        const columns = await client.query(
          `SELECT 1 FROM information_schema.columns
          WHERE table_schema = $1 AND table_name = 'marketplace_human_briefs' AND column_name = 'form_draft'`,
          [schema],
        );
        expect(columns.rowCount).toBe(0);
        await client.query("SAVEPOINT narrowed");
        await expect(
          client.query("INSERT INTO marketplace_human_briefs (task_id, brief_source) VALUES ($1, 'marketplace')", [
            randomUUID(),
          ]),
        ).rejects.toThrow(/marketplace_human_briefs_brief_source_check/);
        await client.query("ROLLBACK TO SAVEPOINT narrowed");
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    },
  );
});
