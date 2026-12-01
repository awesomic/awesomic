/**
 * Job ownership lock on real PostgreSQL: one worker session holds a job, a
 * second session can neither take it nor miss seeing it, and the pg_locks
 * read matches the two-int4 key for both signs of `hashtext`.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type pg from "pg";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  createJobOwnershipLock,
  isJobOwned,
  type JobOwnershipLockClient,
  openJobOwnershipSession,
} from "../job-ownership-lock.ts";

const DB_AVAILABLE = await isDbReachable();

async function withSessions(run: (a: pg.PoolClient, b: pg.PoolClient, pool: pg.Pool) => Promise<void>) {
  const pool = (await getTestPool()) as unknown as pg.Pool;
  const a = await pool.connect();
  const b = await pool.connect();
  try {
    await run(a, b, pool);
  } finally {
    a.release(true);
    b.release(true);
  }
}

/** Job ids whose `hashtext` is negative and positive, so the oid encoding is checked both ways. */
async function jobIdsOfBothSigns(pool: JobOwnershipLockClient): Promise<string[]> {
  const found = new Map<string, string>();
  while (found.size < 2) {
    const id = randomUUID();
    const result = await pool.query("SELECT hashtext($1) < 0 AS negative", [id]);
    const sign = result.rows[0]?.negative === true ? "negative" : "positive";
    if (!found.has(sign)) found.set(sign, id);
  }
  return [...found.values()];
}

describe.skipIf(!DB_AVAILABLE)("job ownership lock", () => {
  test("a held job is owned, cannot be taken by another session, and frees on release", async () => {
    await withSessions(async (a, b, pool) => {
      const oldWorker = createJobOwnershipLock(a);
      const newWorker = createJobOwnershipLock(b);
      for (const jobId of await jobIdsOfBothSigns(pool)) {
        expect(await isJobOwned(pool, jobId)).toBe(false);
        expect(await oldWorker.hold(jobId)).toBe(true);
        expect(await isJobOwned(pool, jobId)).toBe(true);
        expect(await newWorker.hold(jobId)).toBe(false);

        await oldWorker.release(jobId);
        expect(await isJobOwned(pool, jobId)).toBe(false);
        expect(await newWorker.hold(jobId)).toBe(true);
        await newWorker.release(jobId);
      }
    });
  });

  test("ownership is per job and dies with the holding session", async () => {
    const pool = (await getTestPool()) as unknown as pg.Pool;
    const holder = await pool.connect();
    const held = randomUUID();
    const other = randomUUID();
    await createJobOwnershipLock(holder).hold(held);
    expect(await isJobOwned(pool, held)).toBe(true);
    expect(await isJobOwned(pool, other)).toBe(false);

    holder.release(true);
    // The backend exits asynchronously after the socket closes.
    for (let i = 0; i < 50 && (await isJobOwned(pool, held)); i++) await Bun.sleep(20);
    expect(await isJobOwned(pool, held)).toBe(false);
  });

  test("the ownership session reports a lost connection, and a deliberate close stays silent", async () => {
    const pool = (await getTestPool()) as unknown as pg.Pool;
    const databaseUrl = process.env.DATABASE_URL ?? "postgresql://worker:localdev@localhost:5432/worker_engine_test";
    const lost: string[] = [];
    const session = await openJobOwnershipSession(databaseUrl, (reason) => lost.push(reason));
    const jobId = randomUUID();
    expect(await session.lock.hold(jobId)).toBe(true);
    expect(await isJobOwned(pool, jobId)).toBe(true);

    await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND granted AND objsubid = 2
          AND objid::bigint = (hashtext($1)::bigint & 4294967295)`,
      [jobId],
    );
    for (let i = 0; i < 50 && lost.length === 0; i++) await Bun.sleep(20);
    expect(lost.length).toBe(1);
    expect(await isJobOwned(pool, jobId)).toBe(false);

    const closedOnPurpose: string[] = [];
    const second = await openJobOwnershipSession(databaseUrl, (reason) => closedOnPurpose.push(reason));
    await second.close();
    await Bun.sleep(50);
    expect(closedOnPurpose).toEqual([]);
  });
});
