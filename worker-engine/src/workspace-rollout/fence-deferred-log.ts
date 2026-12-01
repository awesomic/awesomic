/**
 * One throttle for every log line about the workspace rollout fence.
 *
 * Two claim writers step over fenced projects at claim time: fig-parse's
 * `claimNext` (figma/fig-parse-worker.ts, WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL)
 * and the tombstone retention sweep's `claimExpiredTombstones`
 * (project-files/project-file-retention.ts, which runs as the projector and
 * uses WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL). That
 * exclusion fixed the head-of-line starvation in issue #2203, but it also made
 * the excluded rows invisible: before it, a fenced project produced a
 * throttled refusal warn on every poll; after it, a file whose project stays
 * fenced is deferred indefinitely and says nothing at all. A silent outage is
 * still an outage, so both writers report the SIZE of the population they are
 * deferring — through this one throttle, because the writer that reports it
 * polls every two seconds and the refusal warn it replaces was capped for
 * exactly that reason (660 of 1000 worker log lines in a production window).
 *
 * This is a pure predicate rather than a scheduler: emission depends on
 * nothing but elapsed time, so each log site keeps its own `lastLoggedAtMs`
 * (per worker instance for a poller, per module for a timer-driven pass) and
 * this decides only whether the next line is due. Sharing the predicate and
 * the interval is what keeps one condition from being reported at two
 * different cadences.
 */

/**
 * Minimum gap between fence log lines at any single log site. Also the
 * interval fig-parse's refusal warn is throttled by, re-exported there as
 * FENCE_REFUSAL_LOG_INTERVAL_MS so its existing callers keep their name.
 */
export const WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS = 60_000;

/**
 * Whether a fence log line is due at a site that last logged at
 * `lastLoggedAtMs` (`null` when it has never logged, which is always due).
 */
export function fenceLogDue(lastLoggedAtMs: number | null, nowMs: number): boolean {
  return lastLoggedAtMs === null || nowMs - lastLoggedAtMs >= WORKSPACE_ROLLOUT_FENCE_LOG_INTERVAL_MS;
}
