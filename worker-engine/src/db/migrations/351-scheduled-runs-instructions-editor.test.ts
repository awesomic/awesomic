import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/351-scheduled-runs-instructions-editor.sql").text();
const down = await Bun.file("src/db/migrations/351-scheduled-runs-instructions-editor.down.sql").text();
const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("351 scheduled runs instructions editor migration", () => {
  async function inScratchSchema(fn: (client: PgClient) => Promise<void>): Promise<void> {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `sched_351_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query("CREATE TABLE users (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
      await client.query(
        "CREATE TABLE scheduled_runs (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), created_by UUID REFERENCES users(id))",
      );
      await fn(client);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  }

  const editorOf = async (client: PgClient, id: string) =>
    (
      await client.query<{ e: string | null }>(`SELECT instructions_edited_by AS e FROM scheduled_runs WHERE id = $1`, [
        id,
      ])
    ).rows[0]?.e;

  test("attributes existing schedules to their creator, is re-runnable, and the down file drops only the column", async () => {
    await inScratchSchema(async (client) => {
      const user = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      const owned = (
        await client.query<{ id: string }>("INSERT INTO scheduled_runs (created_by) VALUES ($1) RETURNING id", [user])
      ).rows[0]?.id as string;
      const ownerless = (await client.query<{ id: string }>("INSERT INTO scheduled_runs DEFAULT VALUES RETURNING id"))
        .rows[0]?.id as string;
      await client.query(up);
      await client.query(up);
      expect(await editorOf(client, owned)).toBe(user ?? "");
      expect(await editorOf(client, ownerless)).toBeNull();

      // A deleted editor reads as NULL — not the creator, so apps stay off.
      const admin = (await client.query<{ id: string }>("INSERT INTO users DEFAULT VALUES RETURNING id")).rows[0]?.id;
      await client.query(`UPDATE scheduled_runs SET instructions_edited_by = $2 WHERE id = $1`, [owned, admin]);
      await client.query(`DELETE FROM users WHERE id = $1`, [admin]);
      expect(await editorOf(client, owned)).toBeNull();

      await client.query(down);
      const columns = await client.query(
        `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'scheduled_runs'`,
      );
      expect(columns.rows.map((r) => r.column_name).sort()).toEqual(["created_by", "id"]);
    });
  });
});
