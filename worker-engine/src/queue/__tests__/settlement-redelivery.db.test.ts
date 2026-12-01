/**
 * Crash recovery of a chat's save must get its turn on a busy project.
 *
 * Sibling chats save one at a time under the project key, each queueing on a
 * blocking `pg_advisory_lock`. Recovery that only polls with a try-lock is never
 * handed the key, because PostgreSQL gives a released lock to a queued waiter.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import { projectTreeRuntimeTurnLockId, type RuntimeTurnLockClient } from "../runtime-turn-lock.ts";
import { handleSettlementRedelivery } from "../settlement-redelivery.ts";

const DB_AVAILABLE = await isDbReachable();
const LOCK_KEY_PREFIX = "runtime-turn:";
const quietLog = { info() {}, warn() {}, error() {} };

/** Siblings that keep the project key held at all times, always with a waiter queued. */
async function startBusySiblings(projectId: string, count: number, holdMs: number) {
  const pool = await getTestPool();
  const key = `${LOCK_KEY_PREFIX}${projectTreeRuntimeTurnLockId(projectId)}`;
  let running = true;
  const loops = Array.from({ length: count }, async () => {
    const client = await pool.connect();
    try {
      while (running) {
        await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [key]);
        await Bun.sleep(holdMs);
        await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [key]);
      }
    } finally {
      client.release();
    }
  });
  // Let every sibling take or queue for the key before recovery starts.
  await Bun.sleep(holdMs / 2);
  return async () => {
    running = false;
    await Promise.all(loops);
  };
}

function redeliver(projectId: string, waitMs: number, projectOnDrive = false) {
  return getTestPool().then((pool) =>
    handleSettlementRedelivery({
      connect: async () => (await pool.connect()) as unknown as RuntimeTurnLockClient,
      sessionId: randomUUID(),
      taskId: randomUUID(),
      projectId,
      projectOnDrive,
      signal: new AbortController().signal,
      waitMs,
      pollMs: 20,
      log: quietLog,
      claim: async () => ({ claim: "not_settling" }) as never,
      resume: async () => true,
      reconcileTerminal: async () => true,
      terminalizeExhausted: async () => undefined,
    }),
  );
}

describe.skipIf(!DB_AVAILABLE)("settlement redelivery on a busy project", () => {
  test("queues for the project key behind sibling saves and gets it", async () => {
    const projectId = randomUUID();
    const stop = await startBusySiblings(projectId, 3, 150);
    try {
      // Three 150 ms holds ahead in line; a fail-fast try-lock would return project_busy here.
      expect(await redeliver(projectId, 5_000)).toBe("not_settling");
    } finally {
      await stop();
    }
  });

  test("gives up after the bounded wait and requeues as project_busy", async () => {
    const projectId = randomUUID();
    const stop = await startBusySiblings(projectId, 1, 2_000);
    try {
      const startedAt = Date.now();
      expect(await redeliver(projectId, 300)).toBe("project_busy");
      expect(Date.now() - startedAt).toBeLessThan(1_500);
    } finally {
      await stop();
    }
  });

  test("a Drive turn's recovery never waits for the project key a sibling holds", async () => {
    const projectId = randomUUID();
    const stop = await startBusySiblings(projectId, 1, 2_000);
    try {
      const startedAt = Date.now();
      expect(await redeliver(projectId, 300, true)).toBe("not_settling");
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      await stop();
    }
  });

  test("returns its lock connection with no lock_timeout left on the pool", async () => {
    const projectId = randomUUID();
    expect(await redeliver(projectId, 250)).toBe("not_settling");
    const pool = await getTestPool();
    const clients = await Promise.all(Array.from({ length: 5 }, () => pool.connect()));
    try {
      for (const client of clients) {
        const { rows } = await client.query("SHOW lock_timeout");
        expect(rows[0]?.lock_timeout).toBe("0");
      }
    } finally {
      for (const client of clients) client.release();
    }
  });
});
