/**
 * Tests for the UI imports timing mirror — Fix-D commit 23.
 *
 * Pins the same invariant as `worker-engine/src/imports/__tests__/timing.test.ts`
 * so a future tweak to either file fails CI before silently
 * desynchronising the two halves.
 */

import { describe, expect, test } from "bun:test";
import { IMPORTS_PENDING_WAIT_MS, IMPORTS_POLL_INTERVAL_MS, IMPORTS_POLL_MAX_TICKS } from "../imports-timing";

describe("ui/lib/imports-timing constants", () => {
  test("IMPORTS_POLL_INTERVAL_MS * IMPORTS_POLL_MAX_TICKS === IMPORTS_PENDING_WAIT_MS", () => {
    expect(IMPORTS_POLL_INTERVAL_MS * IMPORTS_POLL_MAX_TICKS).toBe(IMPORTS_PENDING_WAIT_MS);
  });

  test("values match the worker-engine mirror in worker-engine/src/imports/timing.ts", () => {
    // If either side changes, this test is the early-warning. Update both
    // files in the same commit.
    expect(IMPORTS_POLL_INTERVAL_MS).toBe(2_000);
    expect(IMPORTS_POLL_MAX_TICKS).toBe(15);
    expect(IMPORTS_PENDING_WAIT_MS).toBe(30_000);
  });
});
