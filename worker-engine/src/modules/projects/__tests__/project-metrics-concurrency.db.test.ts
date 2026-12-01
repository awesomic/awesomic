/**
 * One metrics request must not be able to drain the worker's pool: the page re-asks on every pause in typing and
 * an aborted fetch does not cancel the server's queries, while the turn-free hub's data pool is 14 connections.
 * The reads go through a counting wrapper over the real pool; the peak in flight and the number of statements
 * are pinned, and every lens count still equals its list's total.
 */
import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import { readProjectMetrics } from "../application/project-metrics.ts";
import type { ProjectSearchFilters } from "../domain/project.ts";
import { PROJECT_LENS_LIST } from "../domain/project.ts";
import { countProjects } from "../infra/project-repository.ts";

const DB_REACHABLE = await isDbReachable();
/** The most connections one request may hold at once, and the most statements it may run. */
const MAX_IN_FLIGHT = 2;
const MAX_STATEMENTS = 6;

const defaults: ProjectSearchFilters = { query: null, teamId: null, ownerUserId: null, status: "active" };

async function measured(pool: PgPool, filters: ProjectSearchFilters) {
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
  const metrics = await readProjectMetrics(counting, filters, 30);
  return { peak, statements, metrics };
}

describe.skipIf(!DB_REACHABLE)("Projects metrics hold few connections (real PostgreSQL)", () => {
  test("default filters and a narrowed request stay within the budget, and chips equal their lists", async () => {
    const pool = await getTestPool();
    const narrowed: ProjectSearchFilters = {
      ...defaults,
      status: "all",
      teamId: "11111111-1111-4111-8111-111111111111",
    };
    for (const filters of [defaults, narrowed, { ...defaults, status: "all" as const }]) {
      const { peak, statements, metrics } = await measured(pool, filters);
      expect(peak).toBeLessThanOrEqual(MAX_IN_FLIGHT);
      expect(statements).toBeLessThanOrEqual(MAX_STATEMENTS);
      for (const lens of PROJECT_LENS_LIST) {
        expect(metrics.lensCounts[lens]).toBe(await countProjects(pool, { ...filters, lens }));
      }
    }
  });
});
