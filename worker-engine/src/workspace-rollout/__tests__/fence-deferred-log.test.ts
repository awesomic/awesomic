/**
 * The fence log throttle is the only thing standing between the deferred-
 * population report and the flood the refusal warn was capped for: fig-parse
 * calls it once per two-second poll. These pin the boundary exactly, because
 * an off-by-one that emits at `interval - 1` restores poll-cadence logging
 * under a name that looks throttled.
 */

import { describe, expect, test } from "bun:test";
import { fenceLogDue, WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS } from "../fence-deferred-log.ts";

describe("fenceLogDue", () => {
  test("a site that has never logged is always due", () => {
    expect(fenceLogDue(null, 0)).toBe(true);
    expect(fenceLogDue(null, 1_234_567)).toBe(true);
  });

  test("stays silent for the whole interval, then emits exactly on it", () => {
    const loggedAt = 1_000;
    expect(fenceLogDue(loggedAt, loggedAt)).toBe(false);
    expect(fenceLogDue(loggedAt, loggedAt + WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS - 1)).toBe(false);
    expect(fenceLogDue(loggedAt, loggedAt + WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS)).toBe(true);
  });

  test("one poll cadence of calls inside the interval yields a single emission", () => {
    const pollIntervalMs = 2_000;
    let lastLoggedAtMs: number | null = null;
    let emissions = 0;
    for (let nowMs = 0; nowMs <= WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS; nowMs += pollIntervalMs) {
      if (!fenceLogDue(lastLoggedAtMs, nowMs)) continue;
      lastLoggedAtMs = nowMs;
      emissions += 1;
    }
    // t=0 and t=60_000, not the 30 polls in between.
    expect(emissions).toBe(2);
  });
});
