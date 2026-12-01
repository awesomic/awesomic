// Not in the open-source edition. Private source: same path.
// Drive storage billing is not here (no Vercel Drive): the sweep daemon starts and stops without work.
import type { PgPool } from "@/db/pool.ts";

export interface DriveStorageSweepDaemon {
  start(): void;
  stop(): void;
}

export function createDriveStorageSweepDaemon(
  _deps: { pool: PgPool },
  _options: unknown = {},
): DriveStorageSweepDaemon {
  return { start() {}, stop() {} };
}
