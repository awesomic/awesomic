import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { STUDIO_DIRECT_SPEND_SOURCES } from "@/monitoring/studio-provider-spend.ts";
import type { PgClient } from "../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/467-human-task-type-spend-source.sql").text();
// The next-step source (`next_steps`) is the ledger's other widening; the code writes it too.
const nextStepsUp = await Bun.file("src/db/migrations/483-studio-spend-next-steps-source.sql").text();
const DB_REACHABLE = await isDbReachable();

/** The ledger's CHECK exactly as migration 442 created it. */
const LEDGER_442 = `CREATE TABLE studio_provider_spend (
  source TEXT NOT NULL CHECK (source IN (
    'brief_planner', 'memory_refresh', 'safety_screen',
    'chat_title', 'chat_recap', 'compaction', 'video_review', 'design_md'
  ))
)`;

async function inScratchSchema(ledger: string, run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `task_type_spend_467_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query(ledger);
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

describe("467 the task-type inference spend source", () => {
  test.skipIf(!DB_REACHABLE)("after 442, 467 and 483, the ledger accepts every source the code writes", async () => {
    await inScratchSchema(LEDGER_442, async (client) => {
      await client.query(up);
      await client.query(nextStepsUp);
      for (const source of [...STUDIO_DIRECT_SPEND_SOURCES, "brief_planner", "memory_refresh", "safety_screen"]) {
        await client.query("INSERT INTO studio_provider_spend (source) VALUES ($1)", [source]);
      }
    });
  });

  test.skipIf(!DB_REACHABLE)("widens by one source, keeps a sibling's value, and re-runs cleanly", async () => {
    // A sibling migration may have widened the ledger already (next_steps).
    const sibling = `CREATE TABLE studio_provider_spend (
      source TEXT NOT NULL CONSTRAINT studio_provider_spend_source_check
        CHECK (source IN ('chat_title', 'chat_recap', 'next_steps'))
    )`;
    await inScratchSchema(sibling, async (client) => {
      await client.query("INSERT INTO studio_provider_spend (source) VALUES ('chat_recap')");
      await client.query(up);
      await client.query(up);
      for (const source of ["chat_title", "next_steps", "human_task_type"]) {
        await client.query("INSERT INTO studio_provider_spend (source) VALUES ($1)", [source]);
      }
      await client.query("SAVEPOINT unknown_source");
      await expect(client.query("INSERT INTO studio_provider_spend (source) VALUES ('other')")).rejects.toThrow(
        /studio_provider_spend_source_check/,
      );
      await client.query("ROLLBACK TO SAVEPOINT unknown_source");
      const count = await client.query<{ n: string }>("SELECT count(*)::text AS n FROM studio_provider_spend");
      expect(count.rows[0]?.n).toBe("4");
    });
  });

  test.skipIf(!DB_REACHABLE)("refuses to rebuild a CHECK holding a value it cannot read back", async () => {
    const unreadable = `CREATE TABLE studio_provider_spend (
      source TEXT NOT NULL CONSTRAINT studio_provider_spend_source_check
        CHECK (source IN ('chat_title', 'next-steps'))
    )`;
    await inScratchSchema(unreadable, async (client) => {
      await expect(client.query(up)).rejects.toThrow(/cannot rebuild/);
    });
  });
});
