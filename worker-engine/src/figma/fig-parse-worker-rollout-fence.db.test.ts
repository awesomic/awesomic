/**
 * Regression coverage for issue #2203: both of fig-parse's queue reads used to
 * look at the globally oldest queued `.fig` with no regard for the workspace
 * rollout admission fence (migration 196).
 *
 *   - `claimNext` claimed it, the fence trigger aborted the claim UPDATE on
 *     every poll, and every newer queued file behind it starved indefinitely.
 *     Verified in production 2026-08-24: one fenced file, queued ~6 days, was
 *     the head-of-line blocker in front of two admissible ones.
 *   - `peekNextSize` read its SIZE, which is the same bug wearing a quieter
 *     hat: a large fenced file made `tick()` hold the large-parse lane and
 *     skip a poll it could have claimed an admissible file with. Nothing
 *     failed and nothing was logged; the lane simply idled.
 *
 * These cases pin both exclusions against the REAL trigger — not a mock of it
 * — so the SQL fragment and the migration cannot silently drift apart again.
 * They live in a `.db.test.ts` file because they are meaningless without
 * Postgres, and that suffix is what keeps them from silently "passing" in the
 * no-database worker lane; the suite that actually runs them is registered in
 * scripts/ci-test-suites.ts.
 *
 * Shared-state note: every test here drains its own admissible files before
 * shutting its worker down, so the only rows left queued between cases belong
 * to fenced projects. That is what lets each case assert on the exact set its
 * own worker claimed.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { FIGMA_MIME } from "@/api/routes/files-helpers.ts";
import type { FigExtractSummary, FigSourceFile } from "./fig-extract-service.ts";
import { FIGMA_PARSE_STATUS } from "./fig-parse-types.ts";
import { LARGE_PARSE_BYTES, startFigParseWorker } from "./fig-parse-worker.ts";

const DB_AVAILABLE = await isDbReachable();

/**
 * The worker hands this to `publishProjectEvent` and nowhere else, and that
 * helper swallows its own failures and runs AFTER the metadata write every
 * assertion here reads. So these tests need Postgres and nothing else — which
 * matters, because the CI job that runs them starts a PostgreSQL cluster and
 * no Redis. A stub also keeps a real ioredis instance from emitting unhandled
 * `error` events at a closed port for the length of the suite.
 */
const redis = { publish: async () => 0 } as unknown as Redis;

// The trigger raises with the fence name as its whole message (see
// workspace-rollout/__tests__/workspace-files-mutation-fence-error.test.ts).
const FENCE_MESSAGE = "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED";

type RolloutOrigin = "migrated_project" | "native_project";

async function waitFor<T>(check: () => Promise<T | null>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value !== null) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe.skipIf(!DB_AVAILABLE)("fig-parse-worker workspace rollout fence (real postgres)", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  const projectIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('fig-fence-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('fig-fence', 'fig-fence-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]?.id as string;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = ANY($1::uuid[])`, [projectIds]);
    await pool.query(`DELETE FROM project_files WHERE project_id = ANY($1::uuid[])`, [projectIds]);
    await pool.query(`DELETE FROM projects WHERE id = ANY($1::uuid[])`, [projectIds]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    // No teardownPool(): the pool is process-scoped (src/__tests__/setup.ts)
    // and closing it here forces the next file to re-run every migration.
  });

  async function createProject(): Promise<string> {
    const p = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'fig-fence', 'fig-fence-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    const id = p.rows[0]?.id as string;
    projectIds.push(id);
    return id;
  }

  // Files must be inserted BEFORE the project is fenced: the same trigger
  // fences INSERT too, so a queued .fig can only be seeded while its
  // project is still admissible (mirrors agent-organize-rollout-fence-
  // admission.db.test.ts's "seed while unfenced" pattern).
  async function insertFigFileAt(projectId: string, status: string, createdAt: Date, sizeBytes = 10): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, kind, name, mime_type, size_bytes, storage_path,
         metadata, upload_status, uploaded_by, created_at
       ) VALUES ($1, $2, 'file', $3, $4, $5, $6, $7::jsonb, 'active', $8, $9)`,
      [
        id,
        projectId,
        `${id}.fig`,
        FIGMA_MIME,
        sizeBytes,
        `figs/${id}.fig`,
        JSON.stringify({ figma_parse_status: status }),
        userId,
        createdAt,
      ],
    );
    return id;
  }

  async function fenceProject(
    projectId: string,
    state: string,
    origin: RolloutOrigin = "migrated_project",
    errorCode?: string,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, state, origin, error_code)
       VALUES ($1, $2, $3, $4, $5)`,
      [projectId, randomUUID(), state, origin, errorCode ?? null],
    );
  }

  async function statusOf(fileId: string): Promise<string | null> {
    const r = await pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM project_files WHERE id = $1`,
      [fileId],
    );
    const meta = r.rows[0]?.metadata;
    return meta ? ((meta.figma_parse_status as string) ?? null) : null;
  }

  const EXTRACT_SUMMARY: FigExtractSummary = {
    indexFileId: "idx",
    structureFileId: "str",
    assetFileIds: [],
    nodeCount: 1,
    assetCount: 0,
  };

  function stubExtract(claimed: string[], hold?: (fileId: string) => Promise<void> | undefined) {
    return async (_pool: PgPool, _driver: unknown, source: FigSourceFile): Promise<FigExtractSummary> => {
      claimed.push(source.id);
      await hold?.(source.id);
      return EXTRACT_SUMMARY;
    };
  }

  test("a fenced project's older queued file is skipped so a younger unfenced file is claimed first", async () => {
    const fencedProject = await createProject();
    const openProject = await createProject();
    const older = new Date(Date.now() - 60_000);
    const newer = new Date();
    const fencedFileId = await insertFigFileAt(fencedProject, FIGMA_PARSE_STATUS.QUEUED, older);
    const openFileId = await insertFigFileAt(openProject, FIGMA_PARSE_STATUS.QUEUED, newer);
    // Fence AFTER insert — the trigger would refuse the insert itself on an
    // already-fenced project.
    await fenceProject(fencedProject, "enabled");

    const claimed: string[] = [];
    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 1,
      pollIntervalMs: 40,
      extract: stubExtract(claimed) as never,
    });

    try {
      await waitFor(async () => ((await statusOf(openFileId)) === FIGMA_PARSE_STATUS.DONE ? true : null));
    } finally {
      await handle.shutdown();
    }

    // The claimed row is the actual claim result — assert on it directly,
    // not just on the eventual "done" status.
    expect(claimed).toEqual([openFileId]);
    expect(await statusOf(fencedFileId)).toBe(FIGMA_PARSE_STATUS.QUEUED);
  });

  test("a large fenced file does not hold the large-parse lane against an admissible file", async () => {
    const fencedProject = await createProject();
    const openProject = await createProject();
    const base = new Date(Date.now() - 120_000);

    // Oldest, fenced, and over the large-parse threshold: this is the row
    // peekNextSize used to report. size_bytes is metadata only — the extract
    // seam below never opens a byte of it.
    const fencedLargeFileId = await insertFigFileAt(
      fencedProject,
      FIGMA_PARSE_STATUS.QUEUED,
      base,
      LARGE_PARSE_BYTES * 2,
    );
    const firstFileId = await insertFigFileAt(openProject, FIGMA_PARSE_STATUS.QUEUED, new Date(base.getTime() + 1_000));
    const secondFileId = await insertFigFileAt(
      openProject,
      FIGMA_PARSE_STATUS.QUEUED,
      new Date(base.getTime() + 2_000),
    );
    await fenceProject(fencedProject, "enabled");

    // The first file is held mid-parse so the lane genuinely has something
    // in flight. That is the only condition under which tick() consults the
    // peeked size at all: `nextSize > LARGE_PARSE_BYTES && inflight.size > 0`.
    let releaseFirst: () => void = () => {};
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const claimed: string[] = [];
    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 2,
      pollIntervalMs: 40,
      extract: stubExtract(claimed, (fileId) => (fileId === firstFileId ? firstHeld : undefined)) as never,
    });

    try {
      await waitFor(async () => (claimed.includes(firstFileId) ? true : null));
      // With the unfenced peek, this is where the worker stalls: it reads the
      // fenced 512 MB row, sees work already in flight, and skips every poll
      // until the first parse finishes — giving up a claim it could have made.
      await waitFor(async () => (claimed.includes(secondFileId) ? true : null));
    } finally {
      releaseFirst();
      await handle.shutdown();
    }

    expect(claimed.sort()).toEqual([firstFileId, secondFileId].sort());
    expect(await statusOf(fencedLargeFileId)).toBe(FIGMA_PARSE_STATUS.QUEUED);
  });

  test("a project with no rollout-state row stays claimable, so an INNER join fails loudly", async () => {
    // The exclusion fragment is spliced into a LEFT join. Swap that join for
    // an INNER one and every project without a rollout row — which is most of
    // them — silently stops being claimable, with no error and no log line.
    // Nothing else in this suite would notice: the blocked-state cases all
    // pass under an INNER join too, because they assert files are NOT claimed.
    const noRolloutProject = await createProject();
    const fileId = await insertFigFileAt(noRolloutProject, FIGMA_PARSE_STATUS.QUEUED, new Date());
    // Deliberately no project_workspace_rollout_state row for this project.

    const claimed: string[] = [];
    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 1,
      pollIntervalMs: 40,
      extract: stubExtract(claimed) as never,
    });

    try {
      await waitFor(async () => ((await statusOf(fileId)) === FIGMA_PARSE_STATUS.DONE ? true : null));
    } finally {
      await handle.shutdown();
    }

    expect(claimed).toEqual([fileId]);
  });

  const BLOCKING_CASES: { label: string; state: string; origin: RolloutOrigin }[] = [
    { label: "quiescing", state: "quiescing", origin: "migrated_project" },
    { label: "quiesced", state: "quiesced", origin: "migrated_project" },
    { label: "applying", state: "applying", origin: "migrated_project" },
    { label: "enabled", state: "enabled", origin: "migrated_project" },
    { label: "failed", state: "failed", origin: "migrated_project" },
    { label: "applied, non-native origin", state: "applied", origin: "migrated_project" },
  ];

  // Admissible states are as load-bearing as the blocked ones: over-fencing
  // reintroduces the outage in a different place. `rolled_back` is a real,
  // populated production state (9 projects on 2026-08-25) and the trigger
  // does not fence it, so the exclusion must not either.
  const ADMISSIBLE_CASES: { label: string; state: string; origin: RolloutOrigin }[] = [
    { label: "applied, native origin", state: "applied", origin: "native_project" },
    { label: "rolled_back", state: "rolled_back", origin: "migrated_project" },
  ];

  test("every blocking rollout state excludes its project's file from claim, and the trigger itself rejects a direct write on it", async () => {
    const base = new Date(Date.now() - 5 * 60_000);
    const blockedFileIds: string[] = [];

    for (const [index, testCase] of BLOCKING_CASES.entries()) {
      const projectId = await createProject();
      // Oldest-first ordering, same as the starvation case above: if the
      // exclusion regressed to a subset of states, whichever of these is
      // still admitted would be selected first and stall behind its own
      // fence, starving every case after it.
      const fileId = await insertFigFileAt(projectId, FIGMA_PARSE_STATUS.QUEUED, new Date(base.getTime() + index));
      await fenceProject(
        projectId,
        testCase.state,
        testCase.origin,
        testCase.state === "failed" ? "TEST_ROLLOUT_FAILURE" : undefined,
      );
      blockedFileIds.push(fileId);

      // Cross-copy proof: bind WORKSPACE_ROLLOUT_FENCE_CLAIM_EXCLUSION_SQL to
      // the real trigger so a future edit to either side that drifts from
      // the other fails here, not silently in production.
      await expect(pool.query(`UPDATE project_files SET updated_at = NOW() WHERE id = $1`, [fileId])).rejects.toThrow(
        FENCE_MESSAGE,
      );
    }

    const admissibleFileIds: string[] = [];
    for (const testCase of ADMISSIBLE_CASES) {
      const projectId = await createProject();
      const fileId = await insertFigFileAt(projectId, FIGMA_PARSE_STATUS.QUEUED, new Date());
      await fenceProject(projectId, testCase.state, testCase.origin);
      // The mirror of the assertion above: the trigger lets these through, so
      // a direct write must succeed. An exclusion that over-fenced would
      // still pass the blocked half of this test.
      await expect(
        pool.query(`UPDATE project_files SET updated_at = NOW() WHERE id = $1`, [fileId]),
      ).resolves.toBeDefined();
      admissibleFileIds.push(fileId);
    }

    const claimed: string[] = [];
    const handle = startFigParseWorker({
      pool,
      redis,
      concurrency: 2,
      pollIntervalMs: 40,
      extract: stubExtract(claimed) as never,
    });

    try {
      await waitFor(async () => {
        const statuses = await Promise.all(admissibleFileIds.map((id) => statusOf(id)));
        return statuses.every((status) => status === FIGMA_PARSE_STATUS.DONE) ? true : null;
      });
    } finally {
      await handle.shutdown();
    }

    expect([...claimed].sort()).toEqual([...admissibleFileIds].sort());
    for (const fileId of blockedFileIds) {
      expect(await statusOf(fileId)).toBe(FIGMA_PARSE_STATUS.QUEUED);
    }
  });
});
