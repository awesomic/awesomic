import pg from "pg";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";

const { Pool } = pg;
const log = createLogger("dev-server-operation-lock-pool");

export const DEV_SERVER_OPERATION_LOCK_POOL_IDLE_TIMEOUT_MS = 30_000;
export const DEV_SERVER_OPERATION_LOCK_POOL_CONNECTION_TIMEOUT_MS = 5_000;

export function devServerOperationLockPoolOptions(databaseUrl: string, operationConcurrency: number) {
  return {
    connectionString: databaseUrl,
    max: Math.max(1, operationConcurrency),
    idleTimeoutMillis: DEV_SERVER_OPERATION_LOCK_POOL_IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: DEV_SERVER_OPERATION_LOCK_POOL_CONNECTION_TIMEOUT_MS,
  };
}

export function createDevServerOperationLockPool(databaseUrl: string, operationConcurrency: number): PgPool {
  const options = devServerOperationLockPoolOptions(databaseUrl, operationConcurrency);
  const pool = new Pool(options);
  pool.on("error", (error: Error) => {
    log.error("Unexpected dedicated pool error", { error: error.message });
  });
  log.info("Dedicated pool created", { max: options.max });
  return pool;
}

export async function closeDevServerOperationLockPool(pool: Pick<PgPool, "end"> | null | undefined): Promise<void> {
  await pool?.end();
}
