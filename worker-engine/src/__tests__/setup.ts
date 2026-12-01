/**
 * Test setup — shared database pool, migrations, and cleanup utilities.
 *
 * Creates a PG connection pool using DATABASE_URL (or a test-specific fallback),
 * runs all pending migrations once per process, and exposes helpers for
 * truncating auth tables between tests while preserving seeded teams.
 *
 * Migration tests historically called `teardownPool()` in their `afterAll`,
 * which closed the pool and forced the next file to re-run the entire
 * migration suite (~200–500 ms × 14 migration test files). The pool is now
 * process-scoped: `teardownPool()` is idempotent but should only be invoked
 * once at the very end of the suite (or never — Bun closes process anyway).
 */

import Redis from "ioredis";
import pg from "pg";

const { Pool } = pg;

export type PgPool = InstanceType<typeof Pool>;
export type PgClient = pg.PoolClient;

let pool: PgPool | null = null;
let redis: Redis | null = null;
let migrationsRan = false;

/**
 * Return (or lazily create) the shared test Redis connection.
 */
export function getTestRedis(): Redis {
  if (redis) return redis;
  redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", {
    maxRetriesPerRequest: 3,
    lazyConnect: true,
  });
  return redis;
}

/**
 * Quick async check whether the test DB is reachable.
 * Cached after first call.
 *
 * When `REQUIRE_DB=1`, an unreachable DB throws instead of returning false —
 * use this in CI to prevent 29 `describe.skipIf(!DB_AVAILABLE)` suites from
 * silently passing when Postgres is down.
 */
let _dbReachable: boolean | null = null;
export async function isDbReachable(): Promise<boolean> {
  if (_dbReachable !== null) return _dbReachable;
  const connectionString = process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
  const pg = (await import("pg")).default;
  const testPool = new pg.Pool({ connectionString, max: 1, connectionTimeoutMillis: 3_000 });
  try {
    const c = await testPool.connect();
    c.release();
    _dbReachable = true;
  } catch (err) {
    _dbReachable = false;
    if (process.env.REQUIRE_DB === "1") {
      throw new Error(
        `REQUIRE_DB=1 but the test database is unreachable (${connectionString}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } finally {
    await testPool.end().catch(() => {});
  }
  return _dbReachable;
}

/**
 * Redis counterpart of `isDbReachable`, for suites that talk to a real Redis
 * rather than a fake. Without it those suites fail with a raw ECONNREFUSED on
 * any machine that has no local stack running, which reads as a broken test
 * rather than a missing service. `REQUIRE_REDIS=1` turns the skip back into a
 * hard failure where the service is supposed to be there.
 */
let _redisReachable: boolean | null = null;
export async function isRedisReachable(): Promise<boolean> {
  if (_redisReachable !== null) return _redisReachable;
  const url = process.env.REDIS_URL ?? "redis://localhost:6379";
  const probe = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1, connectTimeout: 3_000 });
  try {
    await probe.connect();
    await probe.ping();
    _redisReachable = true;
  } catch (err) {
    _redisReachable = false;
    if (process.env.REQUIRE_REDIS === "1") {
      throw new Error(
        `REQUIRE_REDIS=1 but Redis is unreachable (${url}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } finally {
    probe.disconnect();
  }
  return _redisReachable;
}

/** Whether the DB is available. Set after first connection attempt. */
export let dbAvailable = true;

/**
 * Return (or lazily create) the shared test pool.
 * Runs all pending migrations on first call.
 * Throws if the DB is unreachable (callers should skip the suite).
 */
export async function getTestPool(): Promise<PgPool> {
  if (pool) return pool;

  const connectionString = process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";

  pool = new Pool({
    connectionString,
    max: 5,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });

  // Smoke-test the connection before proceeding.
  try {
    const client = await pool.connect();
    try {
      await client.query("SELECT 1");
    } finally {
      client.release();
    }
  } catch (err) {
    dbAvailable = false;
    await pool.end().catch(() => {});
    pool = null;
    throw err;
  }

  if (!migrationsRan) {
    // Opt-in fast path: when USE_TEST_TEMPLATE=1 and a template DB is
    // available, the caller is expected to have already run
    // `bun run scripts/setup-test-template-db.ts` and either pointed
    // DATABASE_URL at a fresh clone (e.g. `worker_engine_test`) or
    // recreated the test DB from the template. In that case we skip
    // running migrations because they're already applied — saving
    // ~3 s of cold-start time on every default `bun test` invocation.
    //
    // The check is conservative: we look up the migrations table and
    // skip only if it exists with at least one row. Any uncertainty
    // falls back to the safe path (run migrations again — idempotent).
    const { MIGRATIONS_TABLE, runMigrations } = await import("../db/migrate.ts");
    if (!(process.env.USE_TEST_TEMPLATE === "1" && (await migrationsAlreadyApplied(pool, MIGRATIONS_TABLE)))) {
      await runMigrations(pool);
    }
    migrationsRan = true;
    await ensureDomainJoinFixtureTeam(pool);
  }

  return pool;
}

/** Email domain whose verified users auto-join the `awesomic` fixture team (`uniqueAwesomicEmail`). */
export const FIXTURE_TEAM_EMAIL_DOMAIN = "domain-team.example.test";

/**
 * Tests that exercise domain auto-join use `@domain-team.example.test` addresses and expect the `awesomic`
 * team. The private migrations seed that team with the company's own domain and the open-source
 * copy seeds no business team, so the test database adds the fixture domain (or the team) here.
 */
async function ensureDomainJoinFixtureTeam(p: PgPool): Promise<void> {
  await p.query(
    `INSERT INTO teams (name, slug, domain_allowlist)
     VALUES ('Awesomic', 'awesomic', ARRAY[$1::text])
     ON CONFLICT (slug) DO UPDATE
       SET domain_allowlist = array_append(teams.domain_allowlist, $1::text)
       WHERE NOT ($1::text = ANY (teams.domain_allowlist))`,
    [FIXTURE_TEAM_EMAIL_DOMAIN],
  );
}

/** True when the runner's own table exists and lists at least one migration. */
export async function migrationsAlreadyApplied(p: Pick<PgPool, "query">, table: string): Promise<boolean> {
  const { rows } = await p
    .query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = $1`,
      [table],
    )
    .catch(() => ({ rows: [{ count: "0" }] }));
  if (rows[0]?.count !== "1") return false;
  const { rows: applied } = await p
    .query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM ${table}`)
    .catch(() => ({ rows: [{ count: "0" }] }));
  return Number(applied[0]?.count ?? "0") > 0;
}

/**
 * Truncate all auth-related tables in the correct FK order.
 * Teams are NOT deleted because they are seeded by migrations.
 * Also flushes rate-limit keys in Redis to prevent 429 in tests.
 */
export async function cleanupAuth(p: PgPool): Promise<void> {
  await p.query("DELETE FROM sessions");
  await p.query("DELETE FROM invitations");
  await p.query("DELETE FROM memberships");
  await p.query("DELETE FROM users");

  // Flush rate-limit keys so tests don't hit 429
  try {
    const r = getTestRedis();
    if (r.status !== "ready") {
      await r.connect();
    }
    const keys = await r.keys("rl:*");
    if (keys.length > 0) {
      await r.del(...keys);
    }
  } catch {
    // Ignore Redis cleanup errors in tests
  }
}

/**
 * Run a callback inside a Postgres transaction and roll it back at the end.
 *
 * Faster than the `cleanupAuth()` 4×DELETE pattern because nothing is ever
 * persisted: BEGIN…ROLLBACK is local to one connection and tables stay
 * unchanged for the next test. Use ONLY for tests that talk to Postgres
 * directly via the supplied `client` — HTTP integration tests that hit a
 * separate Bun.serve handler can't use this because the server holds its
 * own pool checkout (the rolled-back transaction is invisible to it).
 *
 * Pattern:
 *
 *   import { withTx } from "./setup.ts";
 *
 *   test("creates a project", async () => {
 *     await withTx(pool, async (client) => {
 *       const { rows } = await client.query("INSERT INTO …");
 *       expect(rows[0]?.id).toBeDefined();
 *     });
 *   });
 *
 * Throws are propagated AFTER the rollback so test failures still bubble.
 */
export async function withTx<T>(p: PgPool, fn: (client: PgClient) => Promise<T>): Promise<T> {
  const client = await p.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("ROLLBACK");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Tear down the pool — call once in afterAll at the top-level suite.
 */
export async function teardownPool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (redis) {
    redis.disconnect();
    redis = null;
  }
}
