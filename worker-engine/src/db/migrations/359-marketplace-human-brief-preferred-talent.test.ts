import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const briefs = await Bun.file("src/db/migrations/270-marketplace-human-briefing.sql").text();
const up = await Bun.file("src/db/migrations/359-marketplace-human-brief-preferred-talent.sql").text();
const down = await Bun.file("src/db/migrations/359-marketplace-human-brief-preferred-talent.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `preferred_talent_359_${randomUUID().replaceAll("-", "")}`;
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
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

async function insertBrief(client: PgClient, talentId: string | null, talentName: string | null): Promise<boolean> {
  await client.query("SAVEPOINT attempt");
  try {
    const task = await client.query<{ id: string }>("INSERT INTO tasks DEFAULT VALUES RETURNING id");
    const session = await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id");
    const connection = await client.query<{ id: string }>(
      "INSERT INTO marketplace_connections DEFAULT VALUES RETURNING id",
    );
    await client.query(
      `INSERT INTO marketplace_human_briefs (
         task_id, session_id, connection_id, marketplace_project_id,
         preferred_talent_marketplace_user_id, preferred_talent_name
       ) VALUES ($1, $2, $3, 7, $4::bigint, $5)`,
      [task.rows[0]?.id, session.rows[0]?.id, connection.rows[0]?.id, talentId, talentName],
    );
    await client.query("RELEASE SAVEPOINT attempt");
    return true;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return false;
  }
}

describe("359 preferred talent on a Talent brief", () => {
  test.skipIf(!DB_REACHABLE)(
    "a brief is Best match (both null) or one talent (both set), never half of one",
    async () => {
      await inScratchSchema(async (client) => {
        expect(await insertBrief(client, null, null)).toBe(true);
        expect(await insertBrief(client, "66157", "Lucas Ferreira")).toBe(true);
        expect(await insertBrief(client, "66157", null)).toBe(false);
        expect(await insertBrief(client, null, "Lucas Ferreira")).toBe(false);
        expect(await insertBrief(client, "0", "Nobody")).toBe(false);
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("the rollback drops both columns and nothing else", async () => {
    await inScratchSchema(async (client) => {
      await client.query(down);
      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'marketplace_human_briefs'`,
      );
      const names = columns.rows.map((row) => row.column_name);
      expect(names).not.toContain("preferred_talent_marketplace_user_id");
      expect(names).not.toContain("preferred_talent_name");
      expect(names).toContain("brief");
    });
  });
});
