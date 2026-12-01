import { CHAT_SANDBOX_IDLE_DESTROY_MS } from "@/sandbox/task-sandbox-idle-eligibility.ts";
import type { RuntimeTurnLockClient, RuntimeTurnLockLease } from "./runtime-turn-lock.ts";

/**
 * The cross-worker lifecycle fence of one project's shared VM.
 *
 * Every attached turn and every settlement recovery holds this key SHARED on
 * its pinned turn-lock session for as long as it uses the VM. Sleep and the
 * reaper try it EXCLUSIVE and back off when anyone holds it ("a turn is
 * running"). A drain requests it EXCLUSIVE for at most
 * `PROJECT_VM_DRAIN_WAIT_MS`; PostgreSQL refuses every later shared try behind
 * that waiter, so new turns wait (bounded, abortable) and then requeue until
 * the destroy finishes or the drain gives up. One mechanism proves "zero turns"
 * across every worker.
 */
export const PROJECT_VM_LIFECYCLE_LOCK_PREFIX = "project-vm-lifecycle:";
/** Transaction-scoped: a Drive admits one read-write mount, so two workers must never create twice. */
export const PROJECT_VM_CREATE_LOCK_PREFIX = "project-vm-create:";
/**
 * Transaction-scoped: one worker at a time checks, replaces or starts a
 * project VM's browser host, so two workers never start two hosts on one port.
 */
const PROJECT_BROWSER_HOST_LOCK_PREFIX = "project-browser-host:";
/**
 * The longest one browser host ensure waits for another worker's: a host start
 * (install, health wait) takes well under this.
 */
const PROJECT_BROWSER_HOST_LOCK_WAIT_MS = 120_000;
/**
 * The longest a drain blocks the project: waiting for the exclusive key plus
 * waiting for this worker's turns to detach. Past it the drain gives up, the
 * VM keeps running, and the idle sleep or the reaper retires it later.
 */
export const PROJECT_VM_DRAIN_WAIT_MS = 3 * 60_000;

/**
 * Non-turn holders of a project VM (Files writes, uploads, restores, mirror
 * refreshes) share the turn-lock pool, so they are capped per project and per
 * worker and the pool carries their connections on top of the turns' own:
 * one editor's burst of uploads can never take a turn's lock connection.
 */
export const PROJECT_VM_NON_TURN_OPENS_PER_PROJECT = 2;
export const PROJECT_VM_NON_TURN_OPENS_PER_WORKER = 4;
/** Each non-turn open holds its shared key and, while it wakes the VM, the create lock. */
export const PROJECT_VM_NON_TURN_LOCK_CONNECTIONS = 2 * PROJECT_VM_NON_TURN_OPENS_PER_WORKER;

export function projectVmLifecycleLockKey(projectId: string): string {
  return `${PROJECT_VM_LIFECYCLE_LOCK_PREFIX}${projectId}`;
}

export function projectVmCreateLockKey(projectId: string): string {
  return `${PROJECT_VM_CREATE_LOCK_PREFIX}${projectId}`;
}

export interface ProjectVmLockPool {
  connect(): Promise<RuntimeTurnLockClient>;
}

/**
 * A dead connection took its advisory key with it: `onLost` calls each listener
 * once if that happens (or happened) before the lease's release; `stop` detaches.
 */
function watchConnectionLoss(client: RuntimeTurnLockClient, isReleased: () => boolean) {
  let lost = false;
  const listeners: Array<() => void> = [];
  const onConnectionLost = (): void => {
    if (lost || isReleased()) return;
    lost = true;
    for (const listener of listeners.splice(0)) listener();
  };
  client.on?.("error", onConnectionLost);
  client.on?.("end", onConnectionLost);
  return {
    stop() {
      client.removeListener?.("error", onConnectionLost);
      client.removeListener?.("end", onConnectionLost);
    },
    onLost(listener: () => void) {
      if (isReleased()) return;
      if (lost) return listener();
      listeners.push(listener);
    },
  };
}

function exclusiveLease(client: RuntimeTurnLockClient, key: string): RuntimeTurnLockLease {
  let released: Promise<void> | null = null;
  const loss = watchConnectionLoss(client, () => released !== null);
  return {
    release: () =>
      (released ??= (async () => {
        try {
          const result = await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked`, [key]);
          // An unlock that did not unlock leaves ownership uncertain: drop the session.
          client.release(result.rows[0]?.unlocked === true ? undefined : true);
        } catch {
          client.release(true);
        } finally {
          loss.stop();
        }
      })()),
    onLost: loss.onLost,
  };
}

/** A connection within `waitMs`, or null; a late one goes straight back to the pool. */
async function connectWithin(pool: ProjectVmLockPool, waitMs: number): Promise<RuntimeTurnLockClient | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const connecting = pool.connect();
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), Math.max(1, Math.floor(waitMs)));
  });
  try {
    const client = await Promise.race([connecting, timedOut]);
    if (!client) void connecting.then((late) => late.release()).catch(() => undefined);
    return client;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A chat of the project still running a turn: its lock session may have died
 * while the turn did not. A row untouched for a whole idle window is a crashed
 * turn, not a live one, and must not keep the VM awake forever.
 */
const PROJECT_TURN_RUNNING_SQL = `SELECT EXISTS (
  SELECT 1 FROM agent_sessions s JOIN tasks t ON t.id = s.task_id
   WHERE t.project_id = $1::uuid AND s.status IN ('running', 'compacting')
     AND s.updated_at > NOW() - INTERVAL '1 millisecond' * $2
) AS running`;

/**
 * Exclusive TRY for sleep, the reaper and archive: null while any turn on any
 * worker holds the shared key, or while the DB still shows one of the
 * project's chats running a turn.
 */
export async function tryLockProjectVmLifecycleExclusive(input: {
  pool: ProjectVmLockPool;
  projectId: string;
}): Promise<RuntimeTurnLockLease | null> {
  const key = projectVmLifecycleLockKey(input.projectId);
  const client = await input.pool.connect();
  try {
    const result = await client.query(`SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired`, [key]);
    if (result.rows[0]?.acquired !== true) {
      client.release();
      return null;
    }
    // A failure here destroys the session below, which drops the lock with it.
    const turn = await client.query(PROJECT_TURN_RUNNING_SQL, [input.projectId, CHAT_SANDBOX_IDLE_DESTROY_MS]);
    const lease = exclusiveLease(client, key);
    if (turn.rows[0]?.running === true) {
      await lease.release();
      return null;
    }
    return lease;
  } catch (error) {
    client.release(true);
    throw error;
  }
}

/**
 * Exclusive request bounded by `waitMs`: waits for every shared holder while
 * later shared requests queue behind it, and returns null once the wait runs
 * out so a turn that never ends cannot freeze the project behind a drain.
 */
export async function lockProjectVmLifecycleExclusive(input: {
  pool: ProjectVmLockPool;
  projectId: string;
  waitMs: number;
}): Promise<RuntimeTurnLockLease | null> {
  const key = projectVmLifecycleLockKey(input.projectId);
  const client = await input.pool.connect();
  try {
    await client.query(`SET lock_timeout = '${Math.max(1, Math.floor(input.waitMs))}ms'`);
    await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [key]);
    await client.query("RESET lock_timeout");
    return exclusiveLease(client, key);
  } catch (error) {
    client.release(true);
    if ((error as { code?: unknown }).code === "55P03") return null;
    throw error;
  }
}

/**
 * SHARED on its own connection, for opens that are not agent turns (Files
 * writes, mirror refreshes, the bootstrap). With `waitMs`, a drain holding or
 * queued on the exclusive key past that wait returns null instead of waiting.
 */
export async function lockProjectVmLifecycleShared(input: {
  pool: ProjectVmLockPool;
  projectId: string;
  waitMs?: number;
}): Promise<RuntimeTurnLockLease | null> {
  const key = projectVmLifecycleLockKey(input.projectId);
  const client =
    input.waitMs === undefined ? await input.pool.connect() : await connectWithin(input.pool, input.waitMs);
  // A lock pool with no free connection inside the wait reads like a busy VM: fail fast, never hang.
  if (!client) return null;
  try {
    if (input.waitMs !== undefined) {
      await client.query(`SET lock_timeout = '${Math.max(1, Math.floor(input.waitMs))}ms'`);
    }
    await client.query(`SELECT pg_advisory_lock_shared(hashtextextended($1, 0))`, [key]);
    if (input.waitMs !== undefined) await client.query("RESET lock_timeout");
  } catch (error) {
    client.release(true);
    if ((error as { code?: unknown }).code === "55P03") return null;
    throw error;
  }
  let released: Promise<void> | null = null;
  // A dead connection took the shared key with it: the holder must stop relying on it.
  const loss = watchConnectionLoss(client, () => released !== null);
  return {
    release: () =>
      (released ??= (async () => {
        try {
          const result = await client.query(`SELECT pg_advisory_unlock_shared(hashtextextended($1, 0)) AS unlocked`, [
            key,
          ]);
          client.release(result.rows[0]?.unlocked === true ? undefined : true);
        } catch {
          client.release(true);
        } finally {
          loss.stop();
        }
      })()),
    onLost: loss.onLost,
  };
}

/** Run one get-or-create under the project's transaction-scoped create lock. */
export function withProjectVmCreateLock<T>(
  input: { pool: ProjectVmLockPool; projectId: string },
  operation: () => Promise<T>,
): Promise<T> {
  return withTransactionLock(input.pool, projectVmCreateLockKey(input.projectId), null, operation);
}

/**
 * Run one browser host ensure under the project's transaction-scoped host
 * lock. Waits at most `PROJECT_BROWSER_HOST_LOCK_WAIT_MS` for another worker's
 * ensure, then fails (`55P03`) instead of hanging.
 */
export function withProjectBrowserHostLock<T>(
  input: { pool: ProjectVmLockPool; projectId: string },
  operation: () => Promise<T>,
): Promise<T> {
  return withTransactionLock(
    input.pool,
    `${PROJECT_BROWSER_HOST_LOCK_PREFIX}${input.projectId}`,
    PROJECT_BROWSER_HOST_LOCK_WAIT_MS,
    operation,
  );
}

async function withTransactionLock<T>(
  pool: ProjectVmLockPool,
  key: string,
  waitMs: number | null,
  operation: () => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let healthy = false;
  try {
    await client.query("BEGIN");
    if (waitMs !== null) await client.query(`SET LOCAL lock_timeout = '${Math.max(1, Math.floor(waitMs))}ms'`);
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
    if (waitMs !== null) await client.query("SET LOCAL lock_timeout = 0");
    try {
      return await operation();
    } finally {
      await client.query("COMMIT");
      healthy = true;
    }
  } finally {
    client.release(healthy ? undefined : true);
  }
}
