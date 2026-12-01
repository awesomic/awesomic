/**
 * The project VM lifecycle fence on real PostgreSQL: turns hold it shared,
 * sleep and the reaper try it exclusive, drain and destroy request it
 * exclusive and block, and creation runs under a transaction-scoped lock.
 */
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  lockProjectVmLifecycleExclusive,
  lockProjectVmLifecycleShared,
  type ProjectVmLockPool,
  projectVmLifecycleLockKey,
  tryLockProjectVmLifecycleExclusive,
  withProjectBrowserHostLock,
  withProjectVmCreateLock,
} from "../project-vm-lifecycle-lock.ts";
import {
  type RuntimeTurnLockClient,
  RuntimeTurnTryLockStatus,
  SharedSessionLockWaitLimitError,
  tryAcquireRuntimeAndProjectTurnLocks,
  vercelRuntimeTurnLockId,
} from "../runtime-turn-lock.ts";

const DB_AVAILABLE = await isDbReachable();

async function lockPool(): Promise<ProjectVmLockPool> {
  const pool = await getTestPool();
  return { connect: async () => (await pool.connect()) as unknown as RuntimeTurnLockClient };
}

/** One attached turn: its pinned turn-lock session holding the lifecycle key shared. */
async function attachedTurn(pool: ProjectVmLockPool, projectId: string) {
  const locks = await tryAcquireRuntimeAndProjectTurnLocks({
    connect: () => pool.connect(),
    runtimeServerId: vercelRuntimeTurnLockId(randomUUID()),
    projectServerId: null,
  });
  if (locks.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected turn locks");
  const lifecycle = await locks.lockSharedOnSession(projectVmLifecycleLockKey(projectId));
  return {
    async end() {
      await lifecycle.release();
      await locks.runtimeLease?.release();
    },
  };
}

function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  return Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);
}

describe.skipIf(!DB_AVAILABLE)("project VM lifecycle lock", () => {
  test("shared holders on any session block the exclusive try; it succeeds once they all leave", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const first = await attachedTurn(pool, projectId);
    const second = await attachedTurn(pool, projectId);

    expect(await tryLockProjectVmLifecycleExclusive({ pool, projectId })).toBeNull();
    await first.end();
    expect(await tryLockProjectVmLifecycleExclusive({ pool, projectId })).toBeNull();
    await second.end();

    const exclusive = await tryLockProjectVmLifecycleExclusive({ pool, projectId });
    expect(exclusive).not.toBeNull();
    await exclusive?.release();
  });

  test("a blocking exclusive request waits for running turns, and later turns wait behind it", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const running = await attachedTurn(pool, projectId);

    const drain = lockProjectVmLifecycleExclusive({ pool, projectId, waitMs: 10_000 });
    expect(await settledWithin(drain, 300)).toBe(false);

    // A turn arriving now queues behind the waiting destroy, not beside the running turn.
    const late = attachedTurn(pool, projectId);
    expect(await settledWithin(late, 300)).toBe(false);
    // Settlement recovery only tries the shared key and backs off.
    const settlement = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: () => pool.connect(),
      runtimeServerId: vercelRuntimeTurnLockId(randomUUID()),
      projectServerId: null,
      sharedTryKey: projectVmLifecycleLockKey(projectId),
    });
    expect(settlement.status).toBe(RuntimeTurnTryLockStatus.Busy);

    await running.end();
    const destroyLease = await drain;
    expect(await settledWithin(late, 300)).toBe(false);
    await destroyLease?.release();
    const lateTurn = await late;
    await lateTurn.end();
  });

  test("a drain that a turn outlasts gives up at its bound and leaves no waiter in front of new turns", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const stuck = await attachedTurn(pool, projectId);

    expect(await lockProjectVmLifecycleExclusive({ pool, projectId, waitMs: 300 })).toBeNull();
    // The given-up drain no longer queues anyone: a new turn gets in at once.
    const next = await attachedTurn(pool, projectId);
    await next.end();
    await stuck.end();
  });

  test("a new turn behind a drain waits only its bound, keeps its session, and Stop ends the wait at once", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const key = projectVmLifecycleLockKey(projectId);
    const destroy = await lockProjectVmLifecycleExclusive({ pool, projectId, waitMs: 1_000 });
    const pinned = async () => {
      const locks = await tryAcquireRuntimeAndProjectTurnLocks({
        connect: () => pool.connect(),
        runtimeServerId: vercelRuntimeTurnLockId(randomUUID()),
        projectServerId: null,
      });
      if (locks.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected turn locks");
      return locks;
    };

    const bounded = await pinned();
    const boundedStarted = Date.now();
    await expect(bounded.lockSharedOnSession(key, { waitMs: 300 })).rejects.toBeInstanceOf(
      SharedSessionLockWaitLimitError,
    );
    expect(Date.now() - boundedStarted).toBeLessThan(2_000);
    // The turn's other keys survive the give-up: its session was not destroyed.
    const window = await bounded.lockOnSession(`window:${projectId}`);
    await window.release();
    await bounded.runtimeLease?.release();

    const stopped = await pinned();
    const stop = new AbortController();
    const waiting = stopped.lockSharedOnSession(key, { signal: stop.signal });
    const stopStarted = Date.now();
    setTimeout(() => stop.abort(new Error("user stop")), 100);
    await expect(waiting).rejects.toThrow("user stop");
    expect(Date.now() - stopStarted).toBeLessThan(2_000);
    await stopped.runtimeLease?.release();

    await destroy?.release();
  });

  test("a non-turn shared open gives up after its wait while a destroy holds the key", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const destroy = await lockProjectVmLifecycleExclusive({ pool, projectId, waitMs: 1_000 });
    expect(await lockProjectVmLifecycleShared({ pool, projectId, waitMs: 200 })).toBeNull();
    await destroy?.release();
    const files = await lockProjectVmLifecycleShared({ pool, projectId, waitMs: 200 });
    expect(files).not.toBeNull();
    expect(await tryLockProjectVmLifecycleExclusive({ pool, projectId })).toBeNull();
    await files?.release();
    const after = await tryLockProjectVmLifecycleExclusive({ pool, projectId });
    expect(after).not.toBeNull();
    await after?.release();
  });

  test("a turn's pinned session that dies loses its shared key and tells the turn", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const key = projectVmLifecycleLockKey(projectId);
    const locks = await tryAcquireRuntimeAndProjectTurnLocks({
      connect: () => pool.connect(),
      runtimeServerId: vercelRuntimeTurnLockId(randomUUID()),
      projectServerId: null,
    });
    if (locks.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("expected turn locks");
    const lifecycle = await locks.lockSharedOnSession(key);
    const lost = new Promise<void>((resolve) => lifecycle.onLost?.(resolve));
    expect(await tryLockProjectVmLifecycleExclusive({ pool, projectId })).toBeNull();

    // The connection dies (network drop, server restart, idle kill) while the turn runs.
    const admin = await getTestPool();
    // A successful signal alone does not prove PostgreSQL released the locks.
    // Wait for the backend to exit before asserting that another holder can enter.
    const terminated = await admin.query<{ terminated: boolean }>(
      `SELECT pg_terminate_backend(pid, 2000) AS terminated FROM pg_locks
        WHERE locktype = 'advisory' AND mode = 'ShareLock'
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
      [key],
    );
    expect(terminated.rows).toEqual([{ terminated: true }]);
    expect(await settledWithin(lost, 2_000)).toBe(true);
    // The lock is really gone: only the turn's own abort keeps the VM safe now.
    const exclusive = await tryLockProjectVmLifecycleExclusive({ pool, projectId });
    expect(exclusive).not.toBeNull();
    await exclusive?.release();
  });

  test("a Files write's own lock connection that dies tells its holder before a destroy can run", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const key = projectVmLifecycleLockKey(projectId);
    const files = await lockProjectVmLifecycleShared({ pool, projectId, waitMs: 5_000 });
    if (!files) throw new Error("expected the shared key");
    const lost = new Promise<void>((resolve) => files.onLost?.(resolve));
    const admin = await getTestPool();
    // A successful signal alone does not prove PostgreSQL released the locks.
    // Wait for the backend to exit before asserting that another holder can enter.
    const terminated = await admin.query<{ terminated: boolean }>(
      `SELECT pg_terminate_backend(pid, 2000) AS terminated FROM pg_locks
        WHERE locktype = 'advisory' AND mode = 'ShareLock'
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
      [key],
    );
    expect(terminated.rows).toEqual([{ terminated: true }]);
    expect(await settledWithin(lost, 2_000)).toBe(true);
    await files.release();
  });

  test("a sleep/reaper exclusive lock connection that dies tells its holder", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    const key = projectVmLifecycleLockKey(projectId);
    const sleep = await tryLockProjectVmLifecycleExclusive({ pool, projectId });
    if (!sleep) throw new Error("expected the exclusive key");
    const lost = new Promise<void>((resolve) => sleep.onLost?.(resolve));
    const admin = await getTestPool();
    await admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_locks
        WHERE locktype = 'advisory' AND mode = 'ExclusiveLock'
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended($1, 0)`,
      [key],
    );
    expect(await settledWithin(lost, 2_000)).toBe(true);
    await sleep.release();
  });

  test("sleep, the reaper and archive back off while the DB shows a project chat running a turn", async () => {
    const pool = await lockPool();
    const admin = await getTestPool();
    const [teamId, projectId, taskId, sessionId] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await admin.query("INSERT INTO teams (id, name, slug) VALUES ($1::uuid, 'vm lock', $1::text)", [teamId]);
    const staleTaskId = randomUUID();
    await admin.query("INSERT INTO projects (id, team_id, name, slug) VALUES ($1::uuid, $2, 'vm lock', $1::text)", [
      projectId,
      teamId,
    ]);
    await admin.query("INSERT INTO tasks (id, project_id) VALUES ($1, $2)", [taskId, projectId]);
    await admin.query("INSERT INTO agent_sessions (id, task_id, cwd_path, status) VALUES ($1, $2, '/tmp', 'running')", [
      sessionId,
      taskId,
    ]);
    try {
      // No lock session holds the key (its connection died), but the turn is still running.
      expect(await tryLockProjectVmLifecycleExclusive({ pool, projectId })).toBeNull();
      // The exclusive key was given back, so a later shared open is not blocked.
      const files = await lockProjectVmLifecycleShared({ pool, projectId, waitMs: 200 });
      expect(files).not.toBeNull();
      await files?.release();

      await admin.query("UPDATE agent_sessions SET status = 'idle' WHERE id = $1", [sessionId]);
      const exclusive = await tryLockProjectVmLifecycleExclusive({ pool, projectId });
      expect(exclusive).not.toBeNull();
      await exclusive?.release();

      // A crashed turn's row left 'running' and untouched for a whole idle window no longer blocks.
      await admin.query("INSERT INTO tasks (id, project_id) VALUES ($1, $2)", [staleTaskId, projectId]);
      await admin.query(
        "INSERT INTO agent_sessions (id, task_id, cwd_path, status, updated_at) VALUES ($1, $2, '/tmp', 'running', NOW() - INTERVAL '2 hours')",
        [randomUUID(), staleTaskId],
      );
      const stale = await tryLockProjectVmLifecycleExclusive({ pool, projectId });
      expect(stale).not.toBeNull();
      await stale?.release();
    } finally {
      await admin.query("DELETE FROM tasks WHERE id = ANY($1::uuid[])", [[taskId, staleTaskId]]);
      await admin.query("DELETE FROM projects WHERE id = $1", [projectId]);
      await admin.query("DELETE FROM teams WHERE id = $1", [teamId]);
    }
  });

  test("two workers racing to get-or-create the VM create it once", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    let exists = false;
    let creates = 0;
    const getOrCreate = async () => {
      if (exists) return "attached";
      await Bun.sleep(150);
      creates += 1;
      exists = true;
      return "created";
    };
    const results = await Promise.all([
      withProjectVmCreateLock({ pool, projectId }, getOrCreate),
      withProjectVmCreateLock({ pool, projectId }, getOrCreate),
    ]);
    expect(creates).toBe(1);
    expect(results.sort()).toEqual(["attached", "created"]);
  });

  test("two workers ensuring one project's browser host start it once; another project is not blocked", async () => {
    const pool = await lockPool();
    const projectId = randomUUID();
    let running = false;
    let starts = 0;
    // The first start holds its project's lock until this test releases it, rather than for a
    // fixed 150 ms: on a loaded runner the other project's lock took over 100 ms just to get a
    // connection, which failed the test without proving the other project was blocked.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ensure = async () => {
      if (running) return "reused";
      await held;
      starts += 1;
      running = true;
      return "started";
    };
    const both = Promise.all([
      withProjectBrowserHostLock({ pool, projectId }, ensure),
      withProjectBrowserHostLock({ pool, projectId }, ensure),
    ]);
    await Bun.sleep(20);
    const other = withProjectBrowserHostLock({ pool, projectId: randomUUID() }, async () => "other");
    // Settles while the first project's lock is still held, so it was never waiting on it.
    expect(await settledWithin(other, 5_000)).toBe(true);
    release();
    const results = await both;
    expect(starts).toBe(1);
    expect(results.sort()).toEqual(["reused", "started"]);
  });

  test("a shared open with a wait never hangs on a lock pool with no free connection", async () => {
    const started = Date.now();
    const starved = { connect: () => new Promise<never>(() => {}) };
    expect(await lockProjectVmLifecycleShared({ pool: starved, projectId: randomUUID(), waitMs: 50 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
