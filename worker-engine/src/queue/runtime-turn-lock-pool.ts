import pg from "pg";
import type { PgPool } from "../db/pool.ts";
import { createLogger } from "../shared/logger.ts";
import { PROJECT_VM_NON_TURN_LOCK_CONNECTIONS } from "./project-vm-lifecycle-lock.ts";

const { Pool } = pg;
const log = createLogger("runtime-turn-lock-pool");

export const RUNTIME_TURN_LOCK_POOL_IDLE_TIMEOUT_MS = 30_000;
export const RUNTIME_TURN_LOCK_POOL_CONNECTION_TIMEOUT_MS = 5_000;
export const RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS = 5_000;

export const RuntimeTurnLockPoolCloseResult = {
  Closed: "closed",
  TimedOut: "timed_out",
} as const;

export type RuntimeTurnLockPoolCloseResult =
  (typeof RuntimeTurnLockPoolCloseResult)[keyof typeof RuntimeTurnLockPoolCloseResult];

export function runtimeTurnLockPoolOptions(databaseUrl: string, workerConcurrency: number) {
  return {
    connectionString: databaseUrl,
    max: Math.max(1, workerConcurrency),
    idleTimeoutMillis: RUNTIME_TURN_LOCK_POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: RUNTIME_TURN_LOCK_POOL_CONNECTION_TIMEOUT_MS,
  };
}

/**
 * Turn-lock pool size for a worker with `workerConcurrency` turn slots: one
 * pinned connection per turn, plus the capped non-turn project VM holders that
 * share this pool. The worker's connection budget test sums this same value.
 */
export function workerRuntimeTurnLockPoolMax(workerConcurrency: number): number {
  return workerConcurrency + PROJECT_VM_NON_TURN_LOCK_CONNECTIONS;
}

function createLockPool(options: ReturnType<typeof runtimeTurnLockPoolOptions>, label: string): PgPool {
  const pool = new Pool(options);
  pool.on("error", (error: Error) => {
    log.error("Unexpected dedicated pool error", { label, error: error.message });
  });
  log.info("Dedicated pool created", { label, max: options.max });
  return pool;
}

export function createRuntimeTurnLockPool(databaseUrl: string, workerConcurrency: number): PgPool {
  return createLockPool(runtimeTurnLockPoolOptions(databaseUrl, workerConcurrency), "runtime-turn");
}

export async function closeRuntimeTurnLockPool(
  pool: Pick<PgPool, "end"> | null | undefined,
  timeoutMs = RUNTIME_TURN_LOCK_POOL_CLOSE_TIMEOUT_MS,
): Promise<RuntimeTurnLockPoolCloseResult> {
  if (!pool) return RuntimeTurnLockPoolCloseResult.Closed;

  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const closed = pool.end().then(() => RuntimeTurnLockPoolCloseResult.Closed);
    // Bound shutdown if a checked-out advisory-lock client does not settle.
    const timedOut = new Promise<typeof RuntimeTurnLockPoolCloseResult.TimedOut>((resolve) => {
      timer = setTimeout(() => resolve(RuntimeTurnLockPoolCloseResult.TimedOut), Math.max(1, timeoutMs));
      timer.unref?.();
    });
    return await Promise.race([closed, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
