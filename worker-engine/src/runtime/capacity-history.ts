// Not in the open-source edition. Private source: same path.
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";

/** The admin VM tab's capacity readings are not recorded in the open-source edition. */
export function startCapacityHistory(_deps: {
  pool: PgPool;
  redis: Redis;
  slots: number;
  running: () => number;
}): void {}

export async function stopCapacityHistory(): Promise<void> {}
