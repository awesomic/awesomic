import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { getTestPool, isDbReachable, withTx } from "../../__tests__/setup.ts";

const up = await Bun.file("src/db/migrations/331-users-onboarding.sql").text();
const down = await Bun.file("src/db/migrations/331-users-onboarding.down.sql").text();
if (!process.env.DATABASE_URL && process.env.REQUIRE_DB === "1") {
  throw new Error("REQUIRE_DB=1 requires DATABASE_URL for the migration fixture");
}
const DB_REACHABLE = process.env.DATABASE_URL ? await isDbReachable() : false;

const RECORDED_AT = "2026-09-01T09:00:00.000Z";

type Onboarding = Record<string, unknown>;

/**
 * Runs the migration inside a throwaway schema holding just the columns it reads,
 * so the backfill is exercised against chosen accounts rather than the shared
 * test database.
 */
async function withFixture(run: (client: pg.PoolClient) => Promise<void>): Promise<void> {
  const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 3_000 });
  const client = await pool.connect();
  const schema = `users_onboarding_${randomUUID().replaceAll("-", "")}`;
  try {
    await client.query("BEGIN");
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET LOCAL search_path TO ${schema}, public`);
    await client.query("CREATE TABLE users (id UUID PRIMARY KEY, email TEXT NOT NULL, password_hash TEXT)");
    await client.query(
      `CREATE TABLE marketplace_identities (
         user_id UUID PRIMARY KEY REFERENCES users(id),
         link_source TEXT NOT NULL DEFAULT 'email_match'
       )`,
    );
    await client.query(
      `CREATE TABLE user_oauth_identities (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         user_id UUID NOT NULL REFERENCES users(id),
         provider TEXT NOT NULL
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

interface AccountShape {
  /** Has a Studio password (signed up with one, or set one through reset). */
  password?: boolean;
  /** The Marketplace identity link, when there is one. */
  link?: "migration" | "email_match";
  /** Has signed in through an OAuth provider, the Marketplace broker included. */
  oauth?: boolean;
}

async function addUser(
  client: pg.PoolClient,
  email: string,
  shape: AccountShape = { password: true },
): Promise<string> {
  const id = randomUUID();
  await client.query("INSERT INTO users (id, email, password_hash) VALUES ($1, $2, $3)", [
    id,
    email,
    shape.password ? "hash" : null,
  ]);
  if (shape.link) {
    await client.query("INSERT INTO marketplace_identities (user_id, link_source) VALUES ($1, $2)", [id, shape.link]);
  }
  if (shape.oauth) {
    await client.query("INSERT INTO user_oauth_identities (user_id, provider) VALUES ($1, 'marketplace')", [id]);
  }
  return id;
}

async function onboardingOf(client: pg.PoolClient, id: string): Promise<Onboarding> {
  const { rows } = await client.query<{ onboarding: Onboarding }>("SELECT onboarding FROM users WHERE id = $1", [id]);
  return rows[0]?.onboarding ?? {};
}

describe("331 users onboarding migration", () => {
  test("adds the column with an empty default and keeps only never-entered migrated accounts pending", () => {
    expect(up).toContain("ADD COLUMN IF NOT EXISTS onboarding JSONB NOT NULL DEFAULT '{}'::jsonb");
    expect(up).toContain("mi.link_source = 'migration'");
    expect(up).toContain("u.onboarding -> 'welcome' IS NULL");
    expect(down).toContain("ALTER TABLE users DROP COLUMN IF EXISTS onboarding");
  });

  test.skipIf(!DB_REACHABLE)(
    "marks every existing account welcomed except pre-created Marketplace accounts nobody has entered",
    async () => {
      await withFixture(async (client) => {
        const studioUser = await addUser(client, "studio@example.test");
        // Invited teammates, talents and admins may never create a task of their own.
        const teammate = await addUser(client, "teammate@example.test");
        const socialOnly = await addUser(client, "google@example.test", { oauth: true });
        // A Marketplace client who signed up to Studio and imported their work by email.
        const importedClient = await addUser(client, "imported@example.test", { password: true, link: "email_match" });
        // Pre-created by the customer migration, then entered through Marketplace sign-in,
        const migratedSignedIn = await addUser(client, "migrated-in@example.test", { link: "migration", oauth: true });
        // or with a password the customer set through reset.
        const migratedPassword = await addUser(client, "migrated-pw@example.test", {
          link: "migration",
          password: true,
        });
        const preCreated = await addUser(client, "pre-created@example.test", { link: "migration" });

        await client.query(up);

        for (const id of [studioUser, teammate, socialOnly, importedClient, migratedSignedIn, migratedPassword]) {
          const welcome = (await onboardingOf(client, id)).welcome as { status: string; at: unknown };
          expect(welcome.status).toBe("done");
          expect(typeof welcome.at).toBe("string");
        }
        // Never signed in: the welcome still opens on its first entry into Studio.
        expect(await onboardingOf(client, preCreated)).toEqual({});
      });
    },
  );

  test.skipIf(!DB_REACHABLE)("re-applying keeps every recorded welcome and other stored keys", async () => {
    await withFixture(async (client) => {
      const skipped = await addUser(client, "skipped@example.test");
      const done = await addUser(client, "done@example.test");
      const legacyKeys = await addUser(client, "legacy@example.test");
      await client.query(up);

      // A database that applied an earlier draft of this change already holds
      // user-recorded welcomes; the migration must leave them as they are.
      await client.query("UPDATE users SET onboarding = $2::jsonb WHERE id = $1", [
        skipped,
        JSON.stringify({ welcome: { status: "skipped", at: RECORDED_AT }, legacy: true }),
      ]);
      await client.query("UPDATE users SET onboarding = $2::jsonb WHERE id = $1", [
        done,
        JSON.stringify({ welcome: { status: "done", at: RECORDED_AT } }),
      ]);
      await client.query(`UPDATE users SET onboarding = '{"legacy":true}'::jsonb WHERE id = $1`, [legacyKeys]);

      await client.query(up);

      expect(await onboardingOf(client, skipped)).toEqual({
        welcome: { status: "skipped", at: RECORDED_AT },
        legacy: true,
      });
      expect(await onboardingOf(client, done)).toEqual({ welcome: { status: "done", at: RECORDED_AT } });
      const legacy = await onboardingOf(client, legacyKeys);
      expect(legacy.legacy).toBe(true);
      expect((legacy.welcome as { status: string }).status).toBe("done");
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "new accounts start empty, non-objects are rejected, and rollback drops the column",
    async () => {
      await withFixture(async (client) => {
        await client.query(up);
        const newUser = await addUser(client, "new@example.test");
        expect(await onboardingOf(client, newUser)).toEqual({});

        await client.query("SAVEPOINT invalid_onboarding");
        await expect(client.query("UPDATE users SET onboarding = '[]'::jsonb")).rejects.toThrow(
          /users_onboarding_is_object/,
        );
        await client.query("ROLLBACK TO SAVEPOINT invalid_onboarding");

        await client.query(down);
        await client.query("SAVEPOINT dropped");
        await expect(client.query("SELECT onboarding FROM users")).rejects.toThrow();
        await client.query("ROLLBACK TO SAVEPOINT dropped");
      });
    },
  );
  // Against the fully migrated test database, not the throwaway fixture schema.
  test.skipIf(!DB_REACHABLE)("a user created after the migration starts with no onboarding flags", async () => {
    const pool = await getTestPool();
    await withTx(pool, async (client) => {
      const inserted = await client.query<{ onboarding: unknown }>(
        `INSERT INTO users (email, password_hash, name) VALUES ('331-new@test.local', 'x', 'New') RETURNING onboarding`,
      );
      expect(inserted.rows[0]?.onboarding).toEqual({});
    });
  });

  test.skipIf(!DB_REACHABLE)("rejects a non-object onboarding value", async () => {
    const pool = await getTestPool();
    await expect(
      withTx(pool, (client) =>
        client.query(
          `INSERT INTO users (email, password_hash, name, onboarding) VALUES ('331-bad@test.local', 'x', 'Bad', '[]'::jsonb)`,
        ),
      ),
    ).rejects.toThrow(/users_onboarding_is_object/);
  });
});
