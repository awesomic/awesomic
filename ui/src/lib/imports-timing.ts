/**
 * Imports polling timing constants — Fix-D commit 23.
 *
 * Mirror of `worker-engine/src/imports/timing.ts`. UI cannot import from
 * worker-engine, so the same constants live here. The invariant assertion
 * fires at module load — drift between the two files surfaces immediately,
 * and the test sibling pins it for CI.
 *
 * If you change a value here, change it in `worker-engine/src/imports/timing.ts`
 * in the same commit. Both files cross-reference each other so a reader
 * who lands in either spots the partner file.
 */

/**
 * UI poll interval — `imports-store.pollPendingImports` waits this long
 * between successive `listImports` round-trips for a task with pending
 * chips.
 */
export const IMPORTS_POLL_INTERVAL_MS = 2_000;

/**
 * UI poll budget — at most this many ticks before the loop gives up.
 * Multiplied by IMPORTS_POLL_INTERVAL_MS this MUST equal the server-side
 * IMPORTS_PENDING_WAIT_MS budget so the UI never outlasts the server.
 */
export const IMPORTS_POLL_MAX_TICKS = 15;

/**
 * Total wait window — UI cap on how long a chip can stay `pending`
 * before the poll loop exits. Same value as the server-side
 * `IMPORTS_PENDING_WAIT_MS` so a code-folder upload that finishes
 * during the server's wait surfaces to the UI in the same window.
 */
export const IMPORTS_PENDING_WAIT_MS = 30_000;

if (IMPORTS_POLL_INTERVAL_MS * IMPORTS_POLL_MAX_TICKS !== IMPORTS_PENDING_WAIT_MS) {
  throw new Error(
    `lib/imports-timing.ts: IMPORTS_POLL_INTERVAL_MS (${IMPORTS_POLL_INTERVAL_MS}) * IMPORTS_POLL_MAX_TICKS (${IMPORTS_POLL_MAX_TICKS}) must equal IMPORTS_PENDING_WAIT_MS (${IMPORTS_PENDING_WAIT_MS})`,
  );
}
