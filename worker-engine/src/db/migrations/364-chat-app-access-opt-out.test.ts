import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/364-chat-app-access-opt-out.sql").text();
const down = await Bun.file("src/db/migrations/364-chat-app-access-opt-out.down.sql").text();
const DB_REACHABLE = await isDbReachable();

/** One chat with one person's switch row in it. */
async function seedAccessRow(client: PgClient): Promise<string> {
  const id = randomUUID();
  await client.query("INSERT INTO users (id, email) VALUES ($1, $2)", [id, `opt-out-${id}@t.local`]);
  await client.query("INSERT INTO tasks (id, title, created_by) VALUES ($1, 'apps', $1)", [id]);
  await client.query("INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $1, 'claude', '/tmp')", [
    id,
  ]);
  await client.query("INSERT INTO chat_app_access (agent_session_id, user_id) VALUES ($1, $1)", [id]);
  return id;
}

describe("364 chat app access opt-out migration", () => {
  test("an existing row stays on; the rollback drops opt-outs before the column", () => {
    expect(up).toContain("ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE");
    expect(down.indexOf("DELETE FROM chat_app_access WHERE NOT enabled")).toBeLessThan(
      down.indexOf("DROP COLUMN IF EXISTS enabled"),
    );
  });

  test.skipIf(!DB_REACHABLE)("rolls back to row-means-on and re-applies idempotently", async () => {
    await withTx(await getTestPool(), async (client) => {
      const on = await seedAccessRow(client);
      const off = await seedAccessRow(client);
      await client.query("UPDATE chat_app_access SET enabled = FALSE WHERE agent_session_id = $1", [off]);
      await client.query(down);
      const left = await client.query(
        "SELECT agent_session_id::text AS id FROM chat_app_access WHERE agent_session_id = ANY($1::uuid[])",
        [[on, off]],
      );
      expect(left.rows).toEqual([{ id: on }]);
      await client.query(up);
      await client.query(up);
      const row = await client.query("SELECT enabled FROM chat_app_access WHERE agent_session_id = $1", [on]);
      expect(row.rows).toEqual([{ enabled: true }]);
    });
  });
});
