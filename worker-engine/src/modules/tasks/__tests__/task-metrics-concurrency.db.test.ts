/**
 * One metrics request must not be able to drain the worker's pool: the page re-asks on every pause in typing and
 * an aborted fetch does not cancel the server's queries, while the turn-free hub's data pool is 14 connections.
 * The reads go through a counting wrapper over the real pool; the peak in flight and the number of statements
 * are pinned.
 */
import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import { readTaskMetrics } from "../application/task-metrics.ts";
import type { TaskSearchFilters } from "../domain/task.ts";

const DB_REACHABLE = await isDbReachable();
/** The most connections one request may hold at once, and the most statements it may run. */
const MAX_IN_FLIGHT = 2;
const MAX_STATEMENTS = 6;

async function measured(pool: PgPool, filters: TaskSearchFilters) {
  let inFlight = 0;
  let peak = 0;
  let statements = 0;
  const counting = {
    query: async (...args: unknown[]) => {
      inFlight += 1;
      statements += 1;
      peak = Math.max(peak, inFlight);
      try {
        return await (pool.query as (...a: unknown[]) => Promise<unknown>)(...args);
      } finally {
        inFlight -= 1;
      }
    },
  } as never;
  await readTaskMetrics(counting, filters, 30);
  return { peak, statements };
}

describe.skipIf(!DB_REACHABLE)("Tasks metrics hold few connections (real PostgreSQL)", () => {
  test("a request with the default filters, and one with a team filter, stay within the budget", async () => {
    const pool = await getTestPool();
    const defaults: TaskSearchFilters = {
      query: null,
      kind: "all",
      projectId: null,
      teamId: null,
      lifecycle: "active",
    };
    for (const filters of [
      defaults,
      { ...defaults, teamId: "11111111-1111-4111-8111-111111111111", kind: "human_task" as const },
    ]) {
      const { peak, statements } = await measured(pool, filters);
      expect(peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
      expect(statements).toBeLessThanOrEqual(MAX_STATEMENTS);
    }
  });
});
