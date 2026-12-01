/**
 * The artifacts GC sweeps grow with table and volume size. Once a pass outlives
 * its interval, an unguarded daemon stacks unbounded full scans on the shared
 * pool — the slow-building shape behind the production pg-pool acquire timeouts.
 */

import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createArtifactsGcDaemon } from "../artifacts-gc.ts";

const INTERVAL_MS = 5;
const TICKS_TO_OBSERVE = 10;
/** The orphan sweep opens its two id lookups concurrently before awaiting either. */
const QUERIES_PER_PASS = 2;

describe("artifacts GC daemon", () => {
  test("does not stack sweeps when one pass outlives the interval", async () => {
    let queries = 0;
    const pool = {
      query: () => {
        queries += 1;
        return new Promise(() => {});
      },
    } as unknown as PgPool;

    const daemon = createArtifactsGcDaemon(pool, { intervalMs: INTERVAL_MS });
    daemon.start();
    await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS * TICKS_TO_OBSERVE + INTERVAL_MS));
    daemon.stop();

    expect(queries).toBe(QUERIES_PER_PASS);
  });
});
