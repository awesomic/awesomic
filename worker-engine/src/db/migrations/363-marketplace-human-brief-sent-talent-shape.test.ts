import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const briefs = await Bun.file("src/db/migrations/270-marketplace-human-briefing.sql").text();
const talent = await Bun.file("src/db/migrations/359-marketplace-human-brief-preferred-talent.sql").text();
const up = await Bun.file("src/db/migrations/363-marketplace-human-brief-sent-talent-shape.sql").text();
const down = await Bun.file("src/db/migrations/363-marketplace-human-brief-sent-talent-shape.down.sql").text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `sent_talent_shape_360_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    for (const table of ["users", "tasks", "agent_sessions", "marketplace_connections"]) {
      await client.query(`CREATE TABLE ${table} (id UUID PRIMARY KEY DEFAULT gen_random_uuid())`);
    }
    await client.query(briefs);
    await client.query(talent);
    await client.query(up);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
  }
}

async function insertBrief(client: PgClient, talentId: string | null): Promise<string> {
  const task = await client.query<{ id: string }>("INSERT INTO tasks DEFAULT VALUES RETURNING id");
  const session = await client.query<{ id: string }>("INSERT INTO agent_sessions DEFAULT VALUES RETURNING id");
  const connection = await client.query<{ id: string }>(
    "INSERT INTO marketplace_connections DEFAULT VALUES RETURNING id",
  );
  const brief = await client.query<{ task_id: string }>(
    `INSERT INTO marketplace_human_briefs (
       task_id, session_id, connection_id, marketplace_project_id,
       preferred_talent_marketplace_user_id, preferred_talent_name
     ) VALUES ($1, $2, $3, 7, $4::bigint, $5) RETURNING task_id`,
    [task.rows[0]?.id, session.rows[0]?.id, connection.rows[0]?.id, talentId, talentId ? "Lucas Ferreira" : null],
  );
  return brief.rows[0]!.task_id;
}

async function sentShape(client: PgClient, taskId: string): Promise<boolean | null> {
  const result = await client.query<{ preferred_talent_id_sent: boolean | null }>(
    "SELECT preferred_talent_id_sent FROM marketplace_human_briefs WHERE task_id = $1",
    [taskId],
  );
  return result.rows[0]?.preferred_talent_id_sent ?? null;
}

describe("360 the outbound shape a Talent brief's first send used", () => {
  test.skipIf(!DB_REACHABLE)("a fresh brief records no shape until an attempt decides one", async () => {
    await inScratchSchema(async (client) => {
      const withTalent = await insertBrief(client, "66157");
      const bestMatch = await insertBrief(client, null);
      // NULL means "this revision has not been sent yet", which is what distinguishes it from a
      // recorded FALSE. Without that third value a Best match brief could not be told apart from
      // one whose first attempt deliberately omitted the key.
      expect(await sentShape(client, withTalent)).toBeNull();
      expect(await sentShape(client, bestMatch)).toBeNull();
    });
  });

  test.skipIf(!DB_REACHABLE)("true and false are distinguishable from each other and from null", async () => {
    await inScratchSchema(async (client) => {
      for (const shape of [true, false, null]) {
        const taskId = await insertBrief(client, "66157");
        await client.query("UPDATE marketplace_human_briefs SET preferred_talent_id_sent=$2 WHERE task_id=$1", [
          taskId,
          shape,
        ]);
        expect(await sentShape(client, taskId)).toBe(shape);
      }
    });
  });

  test.skipIf(!DB_REACHABLE)("a Best match brief records false, never true", async () => {
    await inScratchSchema(async (client) => {
      const taskId = await insertBrief(client, null);
      await client.query(
        "UPDATE marketplace_human_briefs SET preferred_talent_id_sent=(preferred_talent_marketplace_user_id IS NOT NULL) WHERE task_id=$1",
        [taskId],
      );
      expect(await sentShape(client, taskId)).toBe(false);
    });
  });

  test.skipIf(!DB_REACHABLE)("the rollback drops exactly that column", async () => {
    await inScratchSchema(async (client) => {
      await client.query(down);
      const columns = await client.query<{ column_name: string }>(
        `SELECT column_name FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'marketplace_human_briefs'`,
      );
      const names = columns.rows.map((row) => row.column_name);
      expect(names).not.toContain("preferred_talent_id_sent");
      expect(names).toContain("preferred_talent_marketplace_user_id");
      expect(names).toContain("brief");
    });
  });
});
