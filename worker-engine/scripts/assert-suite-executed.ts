/**
 * A green CI job must mean tests ran, not that tests were skipped or lost.
 *
 * Three separate mechanisms in this repository produce a job that succeeds
 * having executed nothing, and all three look identical from the exit code:
 *
 *   1. `bun test` exits 0 when every test it registered was skipped. The native
 *      Landlock suite reports `0 pass / 14 skip` on macOS — a passing job that
 *      enforced nothing.
 *   2. Every `.db.test.ts` sits behind `describe.skipIf(!DB_AVAILABLE)`, which
 *      reads exactly the same way whenever Postgres is missing.
 *   3. A path list collapsed into one argument — several paths inside a single
 *      pair of quotes, or an unquoted variable the shell word-split wrongly —
 *      matches zero files and still prints a clean summary.
 *
 * So the exit code is not the verdict. This reads the summary `bun test` prints
 * and demands that the run accounted for every file the suite claims: the exact
 * file count from `scripts/ci-test-suites.ts`, at least one pass, and no skips.
 * A count floor is what kills the whole class — "ran nothing, reported success"
 * cannot survive an exact expectation.
 */

import { findCiTestSuite, resolveCiTestSuite } from "./ci-test-suites.ts";

export interface BunTestSummary {
  readonly pass: number;
  readonly fail: number;
  readonly skip: number;
  readonly todo: number;
  /** Files bun reported running, or `null` when it printed no "Ran …" line. */
  readonly files: number | null;
}

const SUMMARY_COUNTER = /^\s*(\d+)\s+(pass|fail|skip|todo)\s*$/;
const RAN_LINE = /^\s*Ran\s+\d+\s+tests?\s+across\s+(\d+)\s+files?\./;

/**
 * Read the counters `bun test` prints after the last test.
 *
 * Returns `null` when no summary is present at all — a truncated or crashed run
 * must not be mistaken for a clean one. Bun omits `skip`/`todo` counters when
 * they are zero, so absence means zero.
 */
export function parseBunTestSummary(log: string): BunTestSummary | null {
  const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
  let files: number | null = null;
  let sawSummary = false;
  for (const line of log.split("\n")) {
    const counter = SUMMARY_COUNTER.exec(line);
    if (counter) {
      const name = counter[2] as "pass" | "fail" | "skip" | "todo";
      counts[name] += Number(counter[1]);
      if (name === "pass" || name === "fail") sawSummary = true;
      continue;
    }
    const ran = RAN_LINE.exec(line);
    if (ran) files = (files ?? 0) + Number(ran[1]);
  }
  return sawSummary ? { ...counts, files } : null;
}

/**
 * Throws with the reason the run is not a result. Returns the summary otherwise.
 *
 * `expectedFiles` is the suite's resolved file count, so a run that silently
 * dropped paths fails even when every test it did run passed.
 */
export function assertSuiteExecuted(label: string, log: string, expectedFiles: number): BunTestSummary {
  const summary = parseBunTestSummary(log);
  if (!summary) {
    throw new Error(`${label}: no "bun test" summary found — the run did not finish, so it is not a result.`);
  }
  if (summary.files === null) {
    throw new Error(`${label}: bun reported no file count, so there is no evidence the suite's files were run.`);
  }
  if (summary.files !== expectedFiles) {
    throw new Error(
      `${label}: ran ${summary.files} test file(s) but the suite resolves to ${expectedFiles}. ` +
        "Paths were dropped between the manifest and the runner — a collapsed argument list runs " +
        "nothing and still exits 0.",
    );
  }
  if (summary.pass === 0) {
    throw new Error(
      `${label}: 0 tests passed (${summary.skip} skipped, ${summary.todo} todo). ` +
        "A job that passes by running nothing is the defect, not the proof.",
    );
  }
  if (summary.skip > 0) {
    throw new Error(
      `${label}: ${summary.skip} test(s) skipped alongside ${summary.pass} passed. ` +
        "A skip on this runner is an unreported non-result — run the suite where it can execute.",
    );
  }
  return summary;
}

async function main(): Promise<void> {
  const [logPath, suiteId] = process.argv.slice(2);
  if (!logPath || !suiteId) throw new Error("Usage: bun scripts/assert-suite-executed.ts <bun-test-log> <suite-id>");
  // The expectation comes from the same manifest the runner was given, so the
  // two cannot drift apart without this failing.
  const expectedFiles = resolveCiTestSuite(findCiTestSuite(suiteId), process.cwd()).testPaths.length;
  const summary = assertSuiteExecuted(suiteId, await Bun.file(logPath).text(), expectedFiles);
  console.log(
    `${suiteId}: ${summary.pass} passed, ${summary.fail} failed, 0 skipped across all ` +
      `${expectedFiles} file(s) the suite resolves to — the suite executed.`,
  );
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
