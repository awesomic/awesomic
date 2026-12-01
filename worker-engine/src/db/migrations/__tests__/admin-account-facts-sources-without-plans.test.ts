/**
 * `admin_account_facts` rows may hold a person's sources alone (#4920): the
 * plans and their read time are NULL together, and a row always carries one of
 * the two reads. Applied in a private schema, rolled back afterwards.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import type { PgClient } from "../../../__tests__/setup.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";

const dir = "src/db/migrations";
const file = (slug: string, suffix: string): string => {
  const name = readdirSync(dir).find((entry) => new RegExp(`^\\d{3}-${slug}${suffix}$`).test(entry));
  if (!name) throw new Error(`${slug}${suffix} not found in ${dir}`);
  return `${dir}/${name}`;
};
const FOUNDATIONS = await Bun.file(file("admin-profiles-foundations", "\\.sql")).text();
const UP = await Bun.file(file("admin-account-facts-sources-without-plans", "\\.sql")).text();
const DOWN = await Bun.file(file("admin-account-facts-sources-without-plans", "\\.down\\.sql")).text();
const DB_REACHABLE = await isDbReachable();

async function inScratchSchema(run: (client: PgClient) => Promise<void>): Promise<void> {
  const pool = await getTestPool();
  const client = await pool.connect();
  const schema = `facts_sources_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}`);
    await client.query("CREATE TABLE teams (id UUID PRIMARY KEY DEFAULT gen_random_uuid())");
    await client.query(`CREATE TABLE users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      email TEXT NOT NULL,
      email_verified BOOLEAN NOT NULL DEFAULT FALSE,
      team_id UUID REFERENCES teams(id) ON DELETE SET NULL
    )`);
    await client.query(FOUNDATIONS);
    await client.query(UP);
    await client.query(UP); // replay-safe
    await run(client);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
}

/** Runs one insert in a savepoint and says whether the table took it. */
async function accepts(client: PgClient, plans: string | null, sources: string | null, read: boolean) {
  await client.query("SAVEPOINT attempt");
  try {
    await client.query(
      `INSERT INTO admin_account_facts (subject_type, subject_id, plans, sources, fetched_at)
       VALUES ('user', gen_random_uuid(), $1::jsonb, $2::jsonb, CASE WHEN $3 THEN now() END)`,
      [plans, sources, read],
    );
    await client.query("RELEASE SAVEPOINT attempt");
    return true;
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT attempt");
    return false;
  }
}

describe.skipIf(!DB_REACHABLE)("admin_account_facts sources without plans", () => {
  test("a row holds sources alone, plans with their read time, or both; never neither or half a plans read", async () => {
    await inScratchSchema(async (client) => {
      const plans = '{"items":[]}';
      const sources = '{"fetched_at":"2026-11-17T00:00:00Z"}';
      expect(await accepts(client, null, sources, false)).toBe(true);
      expect(await accepts(client, plans, null, true)).toBe(true);
      expect(await accepts(client, plans, sources, true)).toBe(true);
      expect(await accepts(client, null, null, false)).toBe(false);
      expect(await accepts(client, plans, sources, false)).toBe(false);
      expect(await accepts(client, null, sources, true)).toBe(false);
    });
  });

  test("the down migration drops sources-only rows and restores the plans columns", async () => {
    await inScratchSchema(async (client) => {
      await accepts(client, null, '{"fetched_at":"2026-11-17T00:00:00Z"}', false);
      await accepts(client, '{"items":[]}', null, true);
      await client.query(DOWN);
      const { rows } = await client.query<{ n: number }>("SELECT count(*)::int AS n FROM admin_account_facts");
      expect(rows[0]?.n).toBe(1);
      const nullable = await client.query<{ column_name: string; is_nullable: string }>(
        `SELECT column_name, is_nullable FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'admin_account_facts'
            AND column_name IN ('plans', 'fetched_at') ORDER BY column_name`,
      );
      expect(nullable.rows).toEqual([
        { column_name: "fetched_at", is_nullable: "NO" },
        { column_name: "plans", is_nullable: "NO" },
      ]);
    });
  });
});
