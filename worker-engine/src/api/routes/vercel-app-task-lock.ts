import { isPoolAcquireTimeout } from "@/db/pool.ts";

/**
 * Serializes Vercel app process and receipt mutations for one task.
 *
 * The lock intentionally lives on a dedicated PostgreSQL session: it spans the
 * provider operation, and an uncertain unlock destroys that session so its
 * session-scoped advisory lock cannot remain pooled.
 */

export interface VercelAppTaskLockClient {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Array<{ acquired?: unknown; unlocked?: unknown }> }>;
  release(destroy?: boolean): void;
}

export interface VercelAppTaskLockPool {
  connect(): Promise<VercelAppTaskLockClient>;
}

const VERCEL_APP_TASK_LOCK_PREFIX = "vercel-app-runtime:";

export class VercelAppTaskBusyError extends Error {
  constructor() {
    super("Vercel app task operation is already in progress");
    this.name = "VercelAppTaskBusyError";
  }
}

export function vercelAppTaskLockId(taskId: string): string {
  return `${VERCEL_APP_TASK_LOCK_PREFIX}${taskId}`;
}

export async function withVercelAppTaskLock<T>(input: {
  pool: VercelAppTaskLockPool;
  taskId: string;
  operation: () => Promise<T>;
}): Promise<T> {
  // The lock pool is a fixed few connections per worker; when every one is
  // held by another app operation, this one is busy, not failed.
  const client = await input.pool.connect().catch((error: unknown) => {
    throw isPoolAcquireTimeout(error) ? new VercelAppTaskBusyError() : error;
  });
  const key = vercelAppTaskLockId(input.taskId);
  let acquired = false;
  let value: T | undefined;
  let operationError: unknown = null;

  try {
    const result = await client.query("SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS acquired", [key]);
    acquired = result.rows[0]?.acquired === true;
  } catch (error) {
    client.release(true);
    throw error;
  }

  if (!acquired) {
    client.release();
    throw new VercelAppTaskBusyError();
  }

  try {
    value = await input.operation();
  } catch (error) {
    operationError = error;
  }

  let unlockError: unknown = null;
  try {
    const result = await client.query("SELECT pg_advisory_unlock(hashtextextended($1::text, 0)) AS unlocked", [key]);
    if (result.rows[0]?.unlocked !== true) unlockError = new Error("Vercel app task advisory lock was not released");
    client.release(unlockError !== null);
  } catch (error) {
    unlockError = error;
    // Advisory locks are session-scoped. Destroying this uncertain session
    // makes PostgreSQL release its lock instead of returning it to the pool.
    client.release(true);
  }

  if (operationError && unlockError) {
    throw new AggregateError([operationError, unlockError], "Vercel app task operation cleanup failed");
  }
  if (operationError) throw operationError;

  // The provider mutation already completed. Cleanup uncertainty is contained
  // by destroying the session above; do not turn a successful start/stop into a
  // client-visible failure that can trigger a duplicate recovery attempt.
  return value as T;
}
