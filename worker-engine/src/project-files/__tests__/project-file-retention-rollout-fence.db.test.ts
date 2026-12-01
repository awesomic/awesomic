/**
 * Sibling-parity fix for the starvation bug fixed in fig-parse-worker's
 * claimNext (issue #2203). `claimExpiredTombstones` selects up to
 * MAX_GC_BATCH_SIZE expired tombstones and UPDATEs them all in one
 * transaction, so a single fenced project's row used to abort the whole GC
 * batch — and since the same oldest-first batch is reselected every tick,
 * that one fenced row blocked tombstone purge for every other tenant in the
 * batch forever. This proves the sweep's
 * WORKSPACE_ROLLOUT_FENCE_PROJECTOR_CLAIM_EXCLUSION_SQL fragment (workspace-
 * rollout/workspace-project-rollout-state.ts) agrees with the real fence
 * trigger: it keeps the sweep draining around a fenced project, and it admits
 * exactly the projects the trigger lets the canonical projector write to.
 *
 * SAFETY — read before editing. `runProjectFileTombstoneGc` takes no scope:
 * it hard-DELETEs every expired tombstone it can claim, anywhere in the
 * database, and on a developer machine that is somebody's real local data.
 * The test therefore holds a concurrent row lock on every expired tombstone
 * it did not seed, which the sweep's own `FOR UPDATE ... SKIP LOCKED` must
 * skip. That bound is the production mechanism itself, not a filter this test
 * asked for, so it cannot drift from what the sweep actually does.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { PROJECT_FILE_TOMBSTONE_RETENTION_DAYS } from "@/project-files/project-file-tombstone.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { runProjectFileTombstoneGc } from "../project-file-retention.ts";

const DB_AVAILABLE = await isDbReachable();

const noopStorage: StorageDriver = { kind: "local", delete: async () => {} } as unknown as StorageDriver;

describe.skipIf(!DB_AVAILABLE)("project-file tombstone retention workspace rollout fence (real postgres)", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  const projectIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash)
       VALUES ('retention-fence-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]?.id as string;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('retention-fence', 'retention-fence-' || gen_random_uuid()) RETURNING id`,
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
       VALUES ($1, 'retention-fence', 'retention-fence-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    const id = p.rows[0]?.id as string;
    projectIds.push(id);
    return id;
  }

  // Deleted before the project is fenced: the same trigger fences UPDATE
  // (soft-delete) too, so a tombstone can only be seeded while its project
  // is still admissible (mirrors agent-organize-rollout-fence-admission.db.test.ts).
  async function insertExpiredTombstone(projectId: string, deletedAt: Date): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, kind, name, mime_type, size_bytes, storage_path,
         upload_status, uploaded_by, deleted_at
       ) VALUES ($1, $2, 'file', $3, 'text/plain', 4, $4, 'active', $5, $6)`,
      [id, projectId, `${id}.txt`, `retention-fence/${id}.txt`, userId, deletedAt],
    );
    return id;
  }

  async function fenceProject(
    projectId: string,
    state: string,
    origin: "migrated_project" | "native_project" = "migrated_project",
  ): Promise<void> {
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, state, origin)
       VALUES ($1, $2, $3, $4)`,
      [projectId, randomUUID(), state, origin],
    );
  }

  async function fileExists(fileId: string): Promise<boolean> {
    const r = await pool.query(`SELECT 1 FROM project_files WHERE id = $1`, [fileId]);
    return r.rows.length > 0;
  }

  async function purgeStartedAtOf(fileId: string): Promise<string | null> {
    const r = await pool.query<{ purge_started_at: string | null }>(
      `SELECT purge_started_at::text FROM project_files WHERE id = $1`,
      [fileId],
    );
    return r.rows[0]?.purge_started_at ?? null;
  }

  /**
   * Run the unscoped sweep with its blast radius pinned to `seededIds`.
   *
   * Every other expired tombstone is row-locked in a separate transaction for
   * the duration, so `claimExpiredTombstones`' `FOR UPDATE ... SKIP LOCKED`
   * cannot select — and therefore cannot hard-delete — a row this test did
   * not create. The lock is released by ROLLBACK, so nothing about the
   * database outlives the call.
   *
   * `statement_timeout` is what turns a contended lock into a loud test
   * failure instead of a hang, and (more importantly) instead of the test
   * proceeding without the bound in place.
   *
   * Not covered by the lock: the sweep also deletes `project_file_mutation_
   * operations` rows whose `expires_at`/`consumed_at` passed over a day ago.
   * That DELETE has no SKIP LOCKED, so locking those rows would simply
   * deadlock against it. It is bounded to already-dead idempotency receipts
   * rather than user content, which is why it is left alone.
   */
  async function runGcBoundedTo<T>(seededIds: string[], assertions: () => Promise<T>): Promise<T> {
    const guard = await pool.connect();
    try {
      await guard.query("BEGIN");
      await guard.query("SET LOCAL statement_timeout = '10s'");
      await guard.query(
        `SELECT id FROM project_files
          WHERE deleted_at <= NOW() - ($1::integer * INTERVAL '1 day')
            AND NOT (id = ANY($2::uuid[]))
          FOR UPDATE`,
        [PROJECT_FILE_TOMBSTONE_RETENTION_DAYS, seededIds],
      );
      return await assertions();
    } finally {
      await guard.query("ROLLBACK").catch(() => undefined);
      guard.release();
    }
  }

  test("a fenced project's expired tombstone is excluded from the batch so the rest of the batch still purges", async () => {
    const fencedProject = await createProject();
    const openProjectA = await createProject();
    const openProjectB = await createProject();

    // Deep enough in the past to sort ahead of any stray tombstone left by
    // other suites, and well past the 30-day retention window.
    const base = new Date(Date.now() - 400 * 86_400_000);
    // The fenced row sorts OLDEST (deleted_at ASC), so an un-excluded claim
    // would select it first — and, per the pre-fix behavior, aborting the
    // batch UPDATE would starve every other row claimed alongside it.
    const fencedFileId = await insertExpiredTombstone(fencedProject, base);
    const openFileIdA = await insertExpiredTombstone(openProjectA, new Date(base.getTime() + 1_000));
    const openFileIdB = await insertExpiredTombstone(openProjectB, new Date(base.getTime() + 2_000));
    // Mid-rollout: fenced even for the canonical projector.
    await fenceProject(fencedProject, "applying");

    await runGcBoundedTo([fencedFileId, openFileIdA, openFileIdB], async () => {
      const result = await runProjectFileTombstoneGc(pool, noopStorage, { batchSize: 200 });

      // Exact, not "at least": the guard above proves these three rows are
      // the only ones the sweep could reach, so anything other than the two
      // unfenced rows draining cleanly is a regression. The batch must also
      // not abort — that is what `failed: 0` pins.
      expect(result).toEqual({ claimed: 2, purged: 2, failed: 0 });

      expect(await fileExists(openFileIdA)).toBe(false);
      expect(await fileExists(openFileIdB)).toBe(false);

      // The fenced project's tombstone was never selected into the batch at
      // all: it still exists and was never even claimed (purge_started_at
      // still NULL) rather than claimed-then-rolled-back.
      expect(await fileExists(fencedFileId)).toBe(true);
      expect(await purgeStartedAtOf(fencedFileId)).toBeNull();
    });
  });

  test("a project that finished its rollout (enabled) has its expired tombstone purged", async () => {
    // The sweep is the only purge path. Before it ran as the canonical
    // projector, migration 196 refused it for every enabled project, so a
    // file deleted there was never purged.
    const enabledProject = await createProject();
    const midRolloutProject = await createProject();
    const base = new Date(Date.now() - 500 * 86_400_000);
    const enabledFileId = await insertExpiredTombstone(enabledProject, base);
    const midRolloutFileId = await insertExpiredTombstone(midRolloutProject, new Date(base.getTime() + 1_000));
    await fenceProject(enabledProject, "enabled");
    await fenceProject(midRolloutProject, "quiesced");

    await runGcBoundedTo([enabledFileId, midRolloutFileId], async () => {
      const result = await runProjectFileTombstoneGc(pool, noopStorage, { batchSize: 200 });

      expect(result).toEqual({ claimed: 1, purged: 1, failed: 0 });
      expect(await fileExists(enabledFileId)).toBe(false);
      // A project mid-rollout stays fenced even for the projector.
      expect(await fileExists(midRolloutFileId)).toBe(true);
      expect(await purgeStartedAtOf(midRolloutFileId)).toBeNull();
    });
  });

  test("a migrated project held in `applied` stays deferred without aborting the batch; a native one is purged", async () => {
    // Migrations 196 and 252 refuse every write to a migrated project in
    // `applied`, even from the canonical projector, so the sweep must not
    // select it: one such row in the claim UPDATE would abort the whole batch
    // (the #2203 starvation). Its tombstone becomes purgeable once the project
    // is enabled. A native project's `applied` is not fenced at all.
    const appliedMigrated = await createProject();
    const appliedNative = await createProject();
    const enabledProject = await createProject();
    const base = new Date(Date.now() - 600 * 86_400_000);
    // The fenced row sorts oldest, so an exclusion that admitted it would put
    // it first in the batch UPDATE.
    const appliedMigratedFileId = await insertExpiredTombstone(appliedMigrated, base);
    const appliedNativeFileId = await insertExpiredTombstone(appliedNative, new Date(base.getTime() + 1_000));
    const enabledFileId = await insertExpiredTombstone(enabledProject, new Date(base.getTime() + 2_000));
    await fenceProject(appliedMigrated, "applied", "migrated_project");
    await fenceProject(appliedNative, "applied", "native_project");
    await fenceProject(enabledProject, "enabled");

    await runGcBoundedTo([appliedMigratedFileId, appliedNativeFileId, enabledFileId], async () => {
      const result = await runProjectFileTombstoneGc(pool, noopStorage, { batchSize: 200 });

      expect(result).toEqual({ claimed: 2, purged: 2, failed: 0 });
      expect(await fileExists(appliedNativeFileId)).toBe(false);
      expect(await fileExists(enabledFileId)).toBe(false);
      expect(await fileExists(appliedMigratedFileId)).toBe(true);
      expect(await purgeStartedAtOf(appliedMigratedFileId)).toBeNull();
    });
  });
});
