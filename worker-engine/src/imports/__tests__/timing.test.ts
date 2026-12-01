/**
 * Tests for the imports timing constants — Fix-D commit 23.
 *
 * The module asserts the same invariant at load time, so importing
 * the file is itself a (boot-time) check. The tests below pin the
 * contract so a CI run flags drift before a deploy and so a reader
 * can see the relationship between the three constants in one place.
 */

import { describe, expect, test } from "bun:test";
import { IMPORTS_PENDING_WAIT_MS, IMPORTS_POLL_INTERVAL_MS, IMPORTS_POLL_MAX_TICKS } from "../timing.ts";

describe("imports/timing constants", () => {
  test("IMPORTS_POLL_INTERVAL_MS * IMPORTS_POLL_MAX_TICKS === IMPORTS_PENDING_WAIT_MS", () => {
    expect(IMPORTS_POLL_INTERVAL_MS * IMPORTS_POLL_MAX_TICKS).toBe(IMPORTS_PENDING_WAIT_MS);
  });

  test("values match the documented defaults", () => {
    expect(IMPORTS_POLL_INTERVAL_MS).toBe(2_000);
    expect(IMPORTS_POLL_MAX_TICKS).toBe(15);
    expect(IMPORTS_PENDING_WAIT_MS).toBe(30_000);
  });
});
