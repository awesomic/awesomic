import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/397-work-item-preferred-talent.sql").text();
const down = await Bun.file("src/db/migrations/397-work-item-preferred-talent.down.sql").text();
const available = await isDbReachable();
describe("preferred Talent migration", () => {
  test.skipIf(!available)(
    "preserves external preferences and rolls back to matching without losing tasks",
    async () => {
      const pool = await getTestPool();
      const client = await pool.connect();
      const schema = `talent388_${randomUUID().replaceAll("-", "")}`;
      try {
        await client.query("BEGIN");
        await client.query(`CREATE SCHEMA ${schema}`);
        await client.query(`SET LOCAL search_path TO ${schema}`);
        await client.query(
          `CREATE TABLE work_items (id UUID PRIMARY KEY, assignee_kind TEXT, assignee_user_id UUID, agent_provider TEXT, CONSTRAINT work_items_assignee_shape_check CHECK (true))`,
        );
        await client.query(up);
        await client.query(up);
        const id = randomUUID();
        await client.query(
          "INSERT INTO work_items(id, assignee_kind, preferred_talent_id) VALUES($1,'talent','66157')",
          [id],
        );
        await client.query("SAVEPOINT bad");
        await expect(
          client.query("INSERT INTO work_items(id, assignee_kind, preferred_talent_id) VALUES($1,'person','66157')", [
            randomUUID(),
          ]),
        ).rejects.toThrow(/assignee_shape/);
        await client.query("ROLLBACK TO SAVEPOINT bad");
        await client.query("SAVEPOINT badid");
        await expect(client.query("UPDATE work_items SET preferred_talent_id='not-a-number'")).rejects.toThrow(
          /preferred_talent_id_check/,
        );
        await client.query("ROLLBACK TO SAVEPOINT badid");
        await client.query(down);
        await client.query(down);
        expect((await client.query("SELECT id,assignee_kind FROM work_items")).rows).toEqual([
          { id, assignee_kind: "match" },
        ]);
        await client.query(up);
        await client.query(up);
        expect((await client.query("SELECT preferred_talent_id FROM work_items")).rows).toEqual([
          { preferred_talent_id: null },
        ]);
      } finally {
        await client.query("ROLLBACK");
        client.release();
      }
    },
  );
});
