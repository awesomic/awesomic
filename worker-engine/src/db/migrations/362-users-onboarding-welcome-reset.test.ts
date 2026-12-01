import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { isDbReachable } from "../../__tests__/setup.ts";
import { parseStoredOnboarding } from "../../onboarding/onboarding-state.ts";

const up = await Bun.file("src/db/migrations/362-users-onboarding-welcome-reset.sql").text();
const down = await Bun.file("src/db/migrations/362-users-onboarding-welcome-reset.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

const DONE = { status: "done", at: "2026-10-09T09:00:00.000Z" };
const SKIPPED = { status: "skipped", at: "2026-10-11T09:00:00.000Z" };
const REPLAYED = { status: "done", at: "2026-10-20T09:00:00.000Z" };

type Onboarding = Record<string, unknown>;

/** Runs the migration against a throwaway `users` table holding only the onboarding column. */
async function withFixture(run: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
  const client = await pool.connect();
  const schema = `users_welcome_reset_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query(
      `CREATE TABLE users (
         id UUID PRIMARY KEY,
         onboarding JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(onboarding) = 'object')
       )`,
    );
    await run(client);
    await client.query("ROLLBACK");
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
    client.release();
    await pool.end();
  }
}

async function addUser(client: pg.PoolClient, onboarding: Onboarding): Promise<string> {
  const id = randomUUID();
  await client.query("INSERT INTO users (id, onboarding) VALUES ($1, $2::jsonb)", [id, JSON.stringify(onboarding)]);
  return id;
}

async function onboardingOf(client: pg.PoolClient, id: string): Promise<Onboarding> {
  const { rows } = await client.query<{ onboarding: Onboarding }>("SELECT onboarding FROM users WHERE id = $1", [id]);
  return rows[0]?.onboarding ?? {};
}

describe("362 users onboarding welcome reset migration", () => {
  test("the stored copy of a cleared welcome is invisible to the API", () => {
    expect(parseStoredOnboarding({ welcome_before_reset: DONE })).toEqual({});
  });

  test.skipIf(!DB_REACHABLE)("clears every recorded welcome and keeps a copy and other keys", async () => {
    await withFixture(async (client) => {
      const backfilled = await addUser(client, { welcome: DONE });
      const skipped = await addUser(client, { welcome: SKIPPED, legacy: true });
      const pending = await addUser(client, {});

      await client.query(up);

      expect(await onboardingOf(client, backfilled)).toEqual({ welcome_before_reset: DONE });
      expect(await onboardingOf(client, skipped)).toEqual({ welcome_before_reset: SKIPPED, legacy: true });
      expect(await onboardingOf(client, pending)).toEqual({});
    });
  });

  test.skipIf(!DB_REACHABLE)("re-applying keeps a welcome answered after the reset", async () => {
    await withFixture(async (client) => {
      const id = await addUser(client, { welcome: DONE });
      await client.query(up);
      await client.query("UPDATE users SET onboarding = onboarding || $2::jsonb WHERE id = $1", [
        id,
        JSON.stringify({ welcome: REPLAYED }),
      ]);

      await client.query(up);

      expect(await onboardingOf(client, id)).toEqual({ welcome: REPLAYED, welcome_before_reset: DONE });
    });
  });

  test.skipIf(!DB_REACHABLE)("rollback restores the cleared welcome unless the user answered again", async () => {
    await withFixture(async (client) => {
      const untouched = await addUser(client, { welcome: SKIPPED });
      const answeredAgain = await addUser(client, { welcome: DONE });
      const neverAnswered = await addUser(client, {});
      await client.query(up);
      await client.query("UPDATE users SET onboarding = onboarding || $2::jsonb WHERE id = $1", [
        answeredAgain,
        JSON.stringify({ welcome: REPLAYED }),
      ]);

      await client.query(down);

      expect(await onboardingOf(client, untouched)).toEqual({ welcome: SKIPPED });
      expect(await onboardingOf(client, answeredAgain)).toEqual({ welcome: REPLAYED });
      expect(await onboardingOf(client, neverAnswered)).toEqual({});
    });
  });
});
