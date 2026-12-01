/**
 * Cross-worker ownership of a claimed queue job.
 *
 * During a release the draining worker and the new worker run side by side
 * against the same Redis queue and Postgres. The worker running a turn holds a
 * session advisory lock on its job id for the whole turn, so the other worker
 * can tell the job is live (`isJobOwned`) and never starts a second copy of it
 * (`hold` returns false). The lock lives on one dedicated connection per
 * process: if that process dies, Postgres drops the lock with the session.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";

/** The single pinned connection the lock lives on. */
export interface JobOwnershipLockClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface JobOwnershipLock {
  /** Take the job's lock without waiting; false means another session holds it. */
  hold(jobId: string): Promise<boolean>;
  release(jobId: string): Promise<void>;
}

/** Namespace for the two-int4 advisory key, so job ids never collide with other locks. */
export const JOB_OWNERSHIP_LOCK_NAMESPACE = "queue-job";
/** Namespace for the per-process key held on the same session: held exactly while this process lives. */
export const WORKER_PROCESS_LOCK_NAMESPACE = "worker-process";

export function createJobOwnershipLock(client: JobOwnershipLockClient): JobOwnershipLock {
  // One session serves every turn slot; pg.Client already runs its queries one at a time, in order.
  return {
    hold: async (jobId) => {
      const result = await client.query("SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS acquired", [
        JOB_OWNERSHIP_LOCK_NAMESPACE,
        jobId,
      ]);
      return result.rows[0]?.acquired === true;
    },
    release: async (jobId) => {
      await client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext($2))", [
        JOB_OWNERSHIP_LOCK_NAMESPACE,
        jobId,
      ]);
    },
  };
}

const JOB_OWNERSHIP_CONNECT_TIMEOUT_MS = 5_000;

/**
 * Open this process's ownership session: one plain connection held for the
 * process life. If it drops, every lock on it is gone and the other worker
 * would take this worker's live turns for orphans, so `onLost` fires (main
 * exits). `close` ends the session on purpose and never fires `onLost`.
 */
export async function openJobOwnershipSession(
  databaseUrl: string,
  onLost: (reason: string) => void,
): Promise<{ lock: JobOwnershipLock; workerId: string; close(): Promise<void> }> {
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: JOB_OWNERSHIP_CONNECT_TIMEOUT_MS,
  });
  let closing = false;
  let lost = false;
  const lose = (reason: string) => {
    if (closing || lost) return;
    lost = true;
    onLost(reason);
  };
  client.on("error", (error) => lose(String(error)));
  client.on("end", () => lose("connection ended"));
  await client.connect();
  // Other processes read this key to tell a dead worker from a live one; it
  // drops with the session, and losing the session exits the process.
  const workerId = randomUUID();
  const held = await client.query("SELECT pg_try_advisory_lock(hashtext($1), hashtext($2)) AS acquired", [
    WORKER_PROCESS_LOCK_NAMESPACE,
    workerId,
  ]);
  if (held.rows[0]?.acquired !== true) {
    await client.end();
    throw new Error("Worker process liveness lock was not acquired");
  }
  return {
    lock: createJobOwnershipLock(client),
    workerId,
    close: async () => {
      closing = true;
      await client.end();
    },
  };
}

/** Whether any session currently holds the job's lock, without taking it. */
export function isJobOwned(pool: JobOwnershipLockClient, jobId: string): Promise<boolean> {
  return isAdvisoryKeyHeld(pool, JOB_OWNERSHIP_LOCK_NAMESPACE, jobId);
}

/** Whether the worker process that opened the ownership session with this id is still alive. */
export function isWorkerProcessAlive(pool: JobOwnershipLockClient, workerId: string): Promise<boolean> {
  return isAdvisoryKeyHeld(pool, WORKER_PROCESS_LOCK_NAMESPACE, workerId);
}

/**
 * For the two-int4 form pg_locks stores key1 in `classid`, key2 in `objid`
 * (both as the unsigned bit pattern of the int4) and sets `objsubid = 2`.
 */
async function isAdvisoryKeyHeld(pool: JobOwnershipLockClient, namespace: string, key: string): Promise<boolean> {
  const result = await pool.query(
    `SELECT EXISTS (
       SELECT 1 FROM pg_locks
        WHERE locktype = 'advisory'
          AND granted
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND objsubid = 2
          AND classid::bigint = (hashtext($1)::bigint & 4294967295)
          AND objid::bigint = (hashtext($2)::bigint & 4294967295)
     ) AS owned`,
    [namespace, key],
  );
  return result.rows[0]?.owned === true;
}
