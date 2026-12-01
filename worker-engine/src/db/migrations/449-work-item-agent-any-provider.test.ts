import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/449-work-item-agent-any-provider.sql").text();
const down = await Bun.file("src/db/migrations/449-work-item-agent-any-provider.down.sql").text();
const available = await isDbReachable();

describe("agent assignee without a provider migration", () => {
  test.skipIf(!available)("accepts a bare Agent, keeps other shapes strict, and rolls back to claude", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `agent443_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(
        "CREATE TABLE work_items (id UUID PRIMARY KEY, assignee_kind TEXT, assignee_user_id UUID, agent_provider TEXT, preferred_talent_id TEXT)",
      );
      await client.query(up);
      await client.query(up);
      const bare = randomUUID();
      await client.query("INSERT INTO work_items(id, assignee_kind) VALUES($1,'agent')", [bare]);
      await client.query("INSERT INTO work_items(id, assignee_kind, agent_provider) VALUES($1,'agent','codex')", [
        randomUUID(),
      ]);
      await client.query("SAVEPOINT bad");
      await expect(
        client.query("INSERT INTO work_items(id, assignee_kind, assignee_user_id) VALUES($1,'agent',$2)", [
          randomUUID(),
          randomUUID(),
        ]),
      ).rejects.toThrow(/assignee_shape/);
      await client.query("ROLLBACK TO SAVEPOINT bad");
      await client.query("SAVEPOINT bad2");
      await expect(
        client.query("INSERT INTO work_items(id, assignee_kind, agent_provider) VALUES($1,'person','codex')", [
          randomUUID(),
        ]),
      ).rejects.toThrow(/assignee_shape/);
      await client.query("ROLLBACK TO SAVEPOINT bad2");
      await client.query(down);
      await client.query(down);
      expect((await client.query("SELECT agent_provider FROM work_items WHERE id=$1", [bare])).rows).toEqual([
        { agent_provider: "claude" },
      ]);
      await client.query("SAVEPOINT bad3");
      await expect(
        client.query("INSERT INTO work_items(id, assignee_kind) VALUES($1,'agent')", [randomUUID()]),
      ).rejects.toThrow(/assignee_shape/);
      await client.query("ROLLBACK TO SAVEPOINT bad3");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
