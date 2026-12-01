// Not in the open-source edition. Private source: same path.
// Courtesy trials are an Awesomic admin grant: the renewal daemon starts and stops without work.
import type { PgPool } from "@/db/pool.ts";

export interface CourtesyRenewalDaemon {
  start(): void;
  stop(): void;
}

export function createCourtesyRenewalDaemon(_deps: { pool: PgPool }, _options: unknown = {}): CourtesyRenewalDaemon {
  return { start() {}, stop() {} };
}
