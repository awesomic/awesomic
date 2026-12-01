/**
 * Imports polling / wait timing constants — Fix-D commit 23.
 *
 * Single source of truth for the cadence + budget of the
 * pending-imports settle window. Three constants the UI poll loop and
 * the server wait helper each depend on; the invariant ties them
 * together so a future tweak to either side fails loudly at module
 * load instead of silently desynchronising the two halves.
 *
 * Mirror: `ui/src/lib/imports-timing.ts`. UI cannot import from
 * worker-engine, so the same constants live there with the same
 * invariant assertion + a head comment cross-linking this file. If
 * one drifts, the other's assertion explodes. Update both files
 * together, every time.
 */

/**
 * UI poll interval — `imports-store.pollPendingImports` waits this long
 * between successive `listImports` round-trips for a task with pending
 * chips. Tuned so a code-folder upload's `complete` lands within one
 * tick most of the time.
 */
export const IMPORTS_POLL_INTERVAL_MS = 2_000;

/**
 * UI poll budget — at most this many ticks before the loop gives up. The
 * chip stays at `pending` after that; the user can navigate away or
 * trigger a manual reload. The server-side wait
 * (`imports-pending-wait.waitForPendingImports`) caps at the same
 * `IMPORTS_PENDING_WAIT_MS` window, so the UI never outlasts the server.
 */
export const IMPORTS_POLL_MAX_TICKS = 15;

/**
 * Server wait budget — `waitForPendingImports` blocks the run for at
 * most this long for any pending row to flip to `ready` before
 * `loadRunImports` returns the snapshot it has. Matches the UI poll
 * envelope so a code-folder upload that finishes during this window
 * surfaces the bytes to the run.
 */
export const IMPORTS_PENDING_WAIT_MS = 30_000;

// Module-load invariant — drift here is a bug. Asserting at load means
// the worker fails to boot if a future patch updates one constant
// without the other; the test in `__tests__/timing.test.ts` pins the
// same contract so the failure surfaces in CI before deploy.
if (IMPORTS_POLL_INTERVAL_MS * IMPORTS_POLL_MAX_TICKS !== IMPORTS_PENDING_WAIT_MS) {
  throw new Error(
    `imports/timing.ts: IMPORTS_POLL_INTERVAL_MS (${IMPORTS_POLL_INTERVAL_MS}) * IMPORTS_POLL_MAX_TICKS (${IMPORTS_POLL_MAX_TICKS}) must equal IMPORTS_PENDING_WAIT_MS (${IMPORTS_PENDING_WAIT_MS})`,
  );
}
