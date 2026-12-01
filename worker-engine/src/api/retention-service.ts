import type { PgPool } from "@/db/pool.ts";
import { runPrivateChatFileSweep } from "@/project-files/private-chat-file-retention.ts";
import { runProjectFileTombstoneGc } from "@/project-files/project-file-retention.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { deleteExpiredProductConversionEvents } from "./product-conversion-retention.ts";

const API_RETENTION_INTERVAL_MS = 60 * 60 * 1000;
const log = createLogger("api-retention");

export interface ApiRetentionService {
  stop(): void;
}

export async function runApiRetentionPass(pool: PgPool, storage: StorageDriver = getStorageDriver()): Promise<void> {
  try {
    const result = await pool.query(`DELETE FROM sessions WHERE expires_at < now()`);
    if ((result.rowCount ?? 0) > 0) log.info("Expired sessions removed", { count: result.rowCount ?? 0 });
  } catch (error) {
    log.error("Session retention failed", { error: String(error) });
  }
  try {
    await deleteExpiredProductConversionEvents(pool);
  } catch (error) {
    log.error("Product conversion retention failed", { error: String(error) });
  }
  try {
    const result = await runProjectFileTombstoneGc(pool, storage);
    if (result.purged > 0 || result.failed > 0) log.info("Project-file retention completed", { ...result });
  } catch (error) {
    log.error("Project-file retention failed", { error: String(error) });
  }
  try {
    const result = await runPrivateChatFileSweep(pool, storage);
    if (result.removed > 0 || result.failed > 0) log.info("Unsent direct-message files removed", { ...result });
  } catch (error) {
    log.error("Direct-message file retention failed", { error: String(error) });
  }
}

export function startApiRetentionService(pool: PgPool): ApiRetentionService {
  const timer = setInterval(() => void runApiRetentionPass(pool), API_RETENTION_INTERVAL_MS);
  return { stop: () => clearInterval(timer) };
}
