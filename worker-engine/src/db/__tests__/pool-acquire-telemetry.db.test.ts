/**
 * DB-backed regression for the pool acquire-timeout telemetry (issue #2206).
 *
 * Production Sentry showed a family of unexplained failures — "Failed to load
 * task conversation", "Failed to read latestSeq" — whose only cause was pg's
 * bare `timeout exceeded when trying to connect`. Nothing said how saturated
 * the pool was or who was asking, so the two candidate explanations (a genuine
 * burst against `max`, versus one client held across an await) could not be
 * told apart from a log line.
 *
 * These tests drive the REAL pg queued-acquire path against a real Postgres,
 * through `createPool` exactly as production does. Two properties matter and
 * neither is provable with a mock:
 *
 *   1. `pool.query()` is instrumented. pg-pool's own `query()` acquires with
 *      the CALLBACK form (`this.connect((err, client) => …)`), which is how
 *      nearly every query in this repository reaches the pool. An
 *      implementation that only wraps the promise form is silent for all of
 *      them.
 *   2. The saturation counters are TRUE at the moment they are logged. pg
 *      dequeues a timed-out waiter before rejecting it, so a naive read of
 *      `waitingCount` reports 0 for an isolated timeout — the opposite of what
 *      happened. Assertions here are on values, not types.
 *
 * Named `.db.test.ts` and guarded by `isDbReachable()` so the no-database
 * Worker suites lane skips it cleanly; `worker-engine/scripts/ci-test-suites.ts`
 * registers it in the `db-pool-acquire` suite so it still runs somewhere with a
 * database.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { isDbReachable } from "../../__tests__/setup.ts";
import { closePool, createPool, getPoolAcquireTimeoutCount } from "../pool.ts";

const DB_AVAILABLE = await isDbReachable();

/** Same fallback as `src/__tests__/setup.ts`, so both talk to one database. */
const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";

/** pg-pool's own literal for a queued acquire that ran out of time. */
const ACQUIRE_TIMEOUT_MESSAGE = "timeout exceeded when trying to connect";
const TELEMETRY_MESSAGE = "Pool acquire timeout — pool saturated";

/**
 * `createPool` fixes `connectionTimeoutMillis` at the production 5s, and that
 * is the wait these tests deliberately pay rather than reaching past the
 * production entry point.
 */
const ACQUIRE_TIMEOUT_TEST_BUDGET_MS = 20_000;

interface CapturedLogLine {
  msg?: string;
  waiting_count?: number;
  waiting_count_at_acquire?: number;
  total_count?: number;
  idle_count?: number;
  call_site?: string;
  [key: string]: unknown;
}

/** Collect the structured logger's JSON lines emitted while `run` is in flight. */
function captureLogLines(run: () => Promise<void>): Promise<CapturedLogLine[]> {
  const lines: CapturedLogLine[] = [];
  const originalStdout = process.stdout.write.bind(process.stdout);
  const originalStderr = process.stderr.write.bind(process.stderr);
  const capture = (chunk: unknown): boolean => {
    if (typeof chunk === "string") {
      try {
        lines.push(JSON.parse(chunk.trim()));
      } catch {
        // non-JSON output (unrelated to this test) — ignore
      }
    }
    return true;
  };
  process.stdout.write = capture as typeof process.stdout.write;
  process.stderr.write = capture as typeof process.stderr.write;
  return run()
    .then(() => lines)
    .finally(() => {
      process.stdout.write = originalStdout;
      process.stderr.write = originalStderr;
    });
}

function telemetryLines(lines: readonly CapturedLogLine[]): CapturedLogLine[] {
  return lines.filter((entry) => entry.msg === TELEMETRY_MESSAGE);
}

describe.skipIf(!DB_AVAILABLE)("DB pool acquire-timeout telemetry (db)", () => {
  // `createPool` is a module-level singleton; reset it on both sides so each
  // test gets the pool it asked for and leaves nothing open behind it.
  beforeEach(async () => {
    await closePool();
  });
  afterEach(async () => {
    await closePool();
  });

  test(
    "every queued waiter logs true saturation counts, pool.query() callers included",
    async () => {
      const pool = createPool(DATABASE_URL, { max: 1 });

      // Pre-warm before tightening anything: `connectionTimeoutMillis` also
      // governs establishing a NEW backend connection, so an acquire on an
      // empty pool races the TCP+auth handshake against the same budget. With
      // the single connection already established, the waiters below race
      // nothing but the queue, on a CI runner as much as on a dev box.
      const held = await pool.connect();
      const timeoutsBefore = getPoolAcquireTimeoutCount();

      const outcomes: unknown[] = [];
      let lines: CapturedLogLine[] = [];
      try {
        lines = await captureLogLines(async () => {
          // Three waiters, queued synchronously in this order. The first two
          // go through `pool.query()` — pg's own callback acquire, the path
          // production actually uses — and the third through the promise form.
          const attempts: Promise<unknown>[] = [pool.query("SELECT 1"), pool.query("SELECT 1"), pool.connect()];
          for (const attempt of attempts) {
            await attempt.then(
              (value) => outcomes.push(value),
              (err: unknown) => outcomes.push(err),
            );
          }
        });
      } finally {
        held.release();
      }

      // The error the caller sees is pg's own, untouched.
      expect(outcomes).toHaveLength(3);
      for (const outcome of outcomes) {
        expect(outcome).toBeInstanceOf(Error);
        expect((outcome as Error).message).toBe(ACQUIRE_TIMEOUT_MESSAGE);
      }

      // The runtime-metrics line counts the same three timeouts.
      expect(getPoolAcquireTimeoutCount() - timeoutsBefore).toBe(3);

      const telemetry = telemetryLines(lines);
      // Three lines, not one: without callback-form instrumentation the two
      // `pool.query()` timeouts are silent and this is 1.
      expect(telemetry).toHaveLength(3);

      // Values, not types. pg removes each timed-out waiter from its pending
      // queue before rejecting it, so an uncorrected `waitingCount` reads
      // [2, 1, 0] here and 0 for the isolated case — reporting "nobody was
      // waiting" for the one field that answers burst-vs-held-client.
      expect(telemetry.map((entry) => entry.waiting_count)).toEqual([3, 2, 1]);
      for (const entry of telemetry) {
        expect(entry.waiting_count as number).toBeGreaterThan(0);
      }
      // Queue depth each caller found on arrival, in the order they queued.
      expect(telemetry.map((entry) => entry.waiting_count_at_acquire)).toEqual([0, 1, 2]);
      for (const entry of telemetry) {
        expect(entry.total_count).toBe(1); // max: 1 — the held client
        expect(entry.idle_count).toBe(0); // nothing free: that is the saturation
        expect(entry.error).toBe(ACQUIRE_TIMEOUT_MESSAGE);
      }

      // The call site must name the code that asked for the client. For the
      // `pool.query()` waiters that means this file, not pg-pool's internal
      // `query()` frame and not the wrapper in db/pool.ts.
      for (const entry of telemetry) {
        expect(typeof entry.call_site).toBe("string");
        expect(entry.call_site).not.toContain("/db/pool.ts");
        expect(entry.call_site).not.toContain("node_modules");
        expect(entry.call_site).toContain("pool-acquire-telemetry.db.test.ts");
      }
    },
    ACQUIRE_TIMEOUT_TEST_BUDGET_MS,
  );

  test("acquires that succeed emit no acquire-timeout telemetry", async () => {
    const pool = createPool(DATABASE_URL, { max: 2 });

    const lines = await captureLogLines(async () => {
      await pool.query("SELECT 1"); // callback form
      const client = await pool.connect(); // promise form
      client.release();
    });

    expect(telemetryLines(lines)).toEqual([]);
  });
});
