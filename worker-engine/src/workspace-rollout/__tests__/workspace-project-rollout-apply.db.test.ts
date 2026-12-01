import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { claimAgentSessionForTurn } from "@/agent/session.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "@/agent/workspace.ts";
import type { PgPool as RuntimePgPool } from "@/db/pool.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import {
  applyWorkspaceProjectRollout,
  dryRunWorkspaceProjectRollout,
  rollbackWorkspaceProjectRollout,
} from "../workspace-project-rollout-apply.ts";
import {
  WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1,
  WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1,
  WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1,
} from "../workspace-project-rollout-profile.ts";
import {
  beginProjectWorkspaceQuiesce,
  completeProjectWorkspaceQuiesce,
  completeProjectWorkspaceRolloutRollback,
  transitionProjectWorkspaceRollout,
  withProjectWorkspaceModelFlagTransition,
} from "../workspace-project-rollout-state.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("workspace project rollout apply and restart recovery", () => {
  let pool: PgPool;
  const teamIds: string[] = [];
  const roots: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM projects WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM users WHERE team_id = ANY($1::uuid[])`, [teamIds]);
    await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [teamIds]);
    await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
  });

  test("resumes after apply and rollback crashes without deleting retained sources", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(join(sourceRoot, "empty", "nested"), { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    await writeFile(join(sourceRoot, "script.sh"), "#!/bin/sh\n");
    await chmod(join(sourceRoot, "script.sh"), 0o755);
    await writeFile(join(sourceRoot, "zero.bin"), Buffer.alloc(0));
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    const durableDryRun = await pool.query(
      `SELECT state, report_fingerprint, plan_fingerprint, planned_entry_count, planned_total_bytes
         FROM project_workspace_rollout_state WHERE project_id = $1`,
      [fixture.projectId],
    );
    expect(durableDryRun.rows[0]).toMatchObject({
      state: "quiesced",
      planned_entry_count: 5,
      planned_total_bytes: "16",
    });
    expect(durableDryRun.rows[0]?.report_fingerprint).toBe(durableDryRun.rows[0]?.plan_fingerprint);
    const dryRunEvent = await pool.query(
      `SELECT from_state, to_state, actor_kind, planned_entry_count
         FROM project_workspace_rollout_events
        WHERE project_id = $1 ORDER BY id DESC LIMIT 1`,
      [fixture.projectId],
    );
    expect(dryRunEvent.rows[0]).toEqual({
      from_state: "quiesced",
      to_state: "quiesced",
      actor_kind: "system",
      planned_entry_count: 5,
    });

    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptAfterPublishedEntriesForTest: 3,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });

    const applied = await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(applied.state).toBe("applied");
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    expect(await readFile(join(target, "index.html"), "utf8")).toBe("legacy");
    expect((await lstat(join(target, "script.sh"))).mode & 0o777).toBe(0o711);
    expect((await lstat(join(target, "zero.bin"))).size).toBe(0);
    expect(await readFile(join(sourceRoot, "index.html"), "utf8")).toBe("legacy");
    expect(
      (await pool.query(`SELECT status, cwd_path FROM agent_sessions WHERE id = $1`, [fixture.sessionId])).rows[0],
    ).toEqual({ status: "archived", cwd_path: target });
    await expect(
      lstat(join(fixture.artifactsRoot, ".workspace-rollout", fixture.projectId, operation)),
    ).rejects.toMatchObject({ code: "ENOENT" });

    await expect(
      rollbackWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptRollbackAfterMutationForTest: 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });
    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(rolledBack).toMatchObject({ state: "rolled_back", retained_copy_status: "removed" });
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(sourceRoot, "index.html"), "utf8")).toBe("legacy");
  });

  test("rejects a published receipt whose canonical target disappeared", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptAfterPublishedEntriesForTest: 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });
    await unlink(join(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot), "index.html"));
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TARGET_DRIFT" });
  });

  test("manually flips one applied project and resumes across canonical and rollback cwd epochs", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const legacyCwd = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(legacyCwd, { recursive: true });
    await writeFile(join(legacyCwd, "resume.txt"), "durable");
    const historicalSessionId = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES ($1, $2, 'claude', $3, 'archived')`,
      [historicalSessionId, fixture.taskId, legacyCwd],
    );

    const operationId = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId,
      artifactsRoot: fixture.artifactsRoot,
    });
    const canonicalCwd = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    const transitioned = await pool.query<{ id: string; cwd_path: string; status: string }>(
      `SELECT s.id, s.cwd_path, s.status
         FROM agent_sessions s
         JOIN tasks t ON t.id = s.task_id
        WHERE t.project_id = $1
        ORDER BY s.id`,
      [fixture.projectId],
    );
    expect(transitioned.rows).toHaveLength(2);
    expect(transitioned.rows.every((row) => row.cwd_path === canonicalCwd && row.status === "archived")).toBe(true);

    await withProjectWorkspaceModelFlagTransition(
      runtimePool(pool),
      { projectId: fixture.projectId, enabled: true },
      async (client) => {
        await client.query(`UPDATE projects SET workspace_model_enabled = TRUE WHERE id = $1`, [fixture.projectId]);
      },
    );
    const canonicalClaim = await claimAgentSessionForTurn(pool, {
      turnId: randomUUID(),
      taskId: fixture.taskId,
      provider: "claude",
      cwdPath: canonicalCwd,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(canonicalClaim.session).toMatchObject({ cwd_path: canonicalCwd, status: "queued" });
    await pool.query(`UPDATE agent_sessions SET status = 'idle' WHERE id = $1`, [canonicalClaim.session.id]);

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(rolledBack).toMatchObject({ state: "rolled_back", retained_copy_status: "retained_enabled_rollback" });
    const legacyClaim = await claimAgentSessionForTurn(pool, {
      turnId: randomUUID(),
      taskId: fixture.taskId,
      provider: "claude",
      cwdPath: legacyCwd,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(legacyClaim.session).toMatchObject({ cwd_path: legacyCwd, status: "queued" });
    expect(legacyClaim.session.id).not.toBe(canonicalClaim.session.id);
    expect(await readFile(join(legacyCwd, "resume.txt"), "utf8")).toBe("durable");
    expect(await readFile(join(canonicalCwd, "resume.txt"), "utf8")).toBe("durable");
  });

  test("failed partial apply must exact-roll back before a replacement operation can begin", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptAfterPublishedEntriesForTest: 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });
    await transitionProjectWorkspaceRollout(runtimePool(pool), {
      projectId: fixture.projectId,
      operationId: operation,
      toState: "failed",
      errorCode: "APPLY_INTERRUPTED",
    });
    await expect(
      beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectId }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_OPERATION_ACTIVE" });
    await expect(
      transitionProjectWorkspaceRollout(runtimePool(pool), {
        projectId: fixture.projectId,
        operationId: operation,
        toState: "rolled_back",
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_ROLLBACK_ENGINE_REQUIRED" });

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(rolledBack.state).toBe("rolled_back");
    await expect(lstat(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
    const receipts = await pool.query<{ status: string }>(
      `SELECT status FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2 ORDER BY ordinal`,
      [fixture.projectId, operation],
    );
    expect(receipts.rows.every((receipt) => receipt.status === "rolled_back")).toBe(true);
    const replacement = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectId });
    expect(replacement.operation_id).not.toBe(operation);
  });

  test("adopts an exact planned target after a crash between filesystem publish and receipt", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptAfterFilesystemPublishesForTest: 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });
    const receiptBefore = await pool.query(
      `SELECT status FROM project_workspace_rollout_receipts WHERE project_id = $1 AND operation_id = $2`,
      [fixture.projectId, operation],
    );
    expect(receiptBefore.rows[0]?.status).toBe("planned");
    const resumed = await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(resumed.state).toBe("applied");
    expect(
      await readFile(join(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot), "index.html"), "utf8"),
    ).toBe("legacy");
  });

  test("rollback removes an exact planned-but-present target after the filesystem/receipt crash gap", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptAfterFilesystemPublishesForTest: 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(rolledBack.state).toBe("rolled_back");
    await expect(lstat(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("rollback never removes an arbitrary occupant in the planned receipt crash gap", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    const targetFile = join(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot), "index.html");
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptAfterFilesystemPublishesForTest: 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });
    await writeFile(targetFile, "arbitrary occupant");

    await expect(
      rollbackWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TARGET_DRIFT" });
    expect(await readFile(targetFile, "utf8")).toBe("arbitrary occupant");
  });

  test("the final-14 profile enforces the injected 20 GiB floor before publish", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(
      pool,
      fixture.projectId,
      fixture.artifactsRoot,
      undefined,
      WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1,
    );
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        filesystemFreeBytesProbe: () => 20 * 1024 ** 3 - 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_DISK_FLOOR_BREACHED" });
    await expect(
      readFile(join(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot), "index.html")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("the final-13 ordinary profile enforces the injected 20 GiB floor without expanded behavior", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(
      pool,
      fixture.projectId,
      fixture.artifactsRoot,
      undefined,
      WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL13_ORDINARY_V1,
    );
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        filesystemFreeBytesProbe: () => 20 * 1024 ** 3 - 1,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_DISK_FLOOR_BREACHED" });
    await expect(
      readFile(join(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot), "index.html")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("the final-14 profile rechecks the 20 GiB floor after a bounded publish batch", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(
      pool,
      fixture.projectId,
      fixture.artifactsRoot,
      undefined,
      WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1,
    );
    let probes = 0;
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        filesystemFreeBytesProbe: () => (++probes === 1 ? 100 * 1024 ** 3 : 20 * 1024 ** 3 - 1),
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_DISK_FLOOR_BREACHED" });
    expect(probes).toBe(2);
    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(rolledBack.state).toBe("rolled_back");
  });

  test("rejects a planted rollout ancestor symlink without mutating its outside target", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    const outside = await mkdtemp(join(tmpdir(), "workspace-rollout-outside-"));
    roots.push(outside);
    await writeFile(join(outside, "keep.txt"), "keep");
    await symlink(outside, join(fixture.artifactsRoot, ".workspace-rollout"));
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
      }),
    ).rejects.toThrow();
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("keep");
    expect((await lstat(join(fixture.artifactsRoot, ".workspace-rollout"))).isSymbolicLink()).toBe(true);
  });

  test("rollback removes nested empty folders but retains a pre-existing shared directory", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    await mkdir(join(sourceRoot, "shared", "created", "empty"), { recursive: true });
    await writeFile(join(sourceRoot, "shared", "created", "new.txt"), "new");
    await mkdir(join(target, "shared"), { recursive: true });
    await writeFile(join(target, "shared", "keep.txt"), "keep");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    await expect(
      rollbackWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        interruptRollbackAfterMutationForTest: 2,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });
    await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(await readFile(join(target, "shared", "keep.txt"), "utf8")).toBe("keep");
    await expect(lstat(join(target, "shared", "created"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("restart completes rollback after an absent original canonical root was already removed", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    await pool.query(
      `UPDATE project_workspace_rollout_receipts
          SET status = 'rolled_back', rollback_started_at = NOW(), rolled_back_at = NOW()
        WHERE project_id = $1 AND operation_id = $2`,
      [fixture.projectId, operation],
    );
    await rm(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot), { recursive: true });
    const recovered = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(recovered).toMatchObject({ state: "rolled_back", retained_copy_status: "removed" });
  });

  test("requires the latest durable dry-run before first apply", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const sourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    await mkdir(sourceRoot, { recursive: true });
    await writeFile(join(sourceRoot, "index.html"), "legacy");
    const started = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectId });
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectId,
      operationId: started.operation_id,
    });
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: started.operation_id,
        artifactsRoot: fixture.artifactsRoot,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_DRY_RUN_REQUIRED" });
  });

  test("projects active nested Files, empty folders, links, and zero bytes into exact canonical paths", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const folder = randomUUID();
    const emptyFolder = randomUUID();
    const fileId = randomUUID();
    const versionId = randomUUID();
    const linkId = randomUUID();
    const emptyHash = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES
         ($1, $3, NULL, 'Assets'), ($2, $3, $1, 'Empty')`,
      [folder, emptyFolder, fixture.projectId],
    );
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, $3, 'file', 'blank.txt', 'text/plain', 'files/blank', 0, 'active')`,
      [fileId, fixture.projectId, folder],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/blank', 0, $3)`,
      [versionId, fileId, emptyHash],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, external_url, upload_status
       ) VALUES ($1, $2, NULL, 'link', 'site.url', 'https://example.test/path', 'active')`,
      [linkId, fixture.projectId],
    );
    const storage = new ZeroStorage();
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot, storage);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    expect((await lstat(join(target, "Assets", "blank.txt"))).size).toBe(0);
    expect((await lstat(join(target, "Assets", "Empty"))).isDirectory()).toBe(true);
    expect(await readFile(join(target, "site.url"), "utf8")).toBe("https://example.test/path");
    await expect(lstat(join(target, "references"))).rejects.toMatchObject({ code: "ENOENT" });
    await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("resume and rollback adopt exact seed files and empty platform buckets omitted from snapshots", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const platformFolderId = randomUUID();
    const seedFileId = randomUUID();
    const seedVersionId = randomUUID();
    const emptyHash = createHash("sha256").update(Buffer.alloc(0)).digest("hex");
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name)
       VALUES ($1, $2, NULL, 'artifacts')`,
      [platformFolderId, fixture.projectId],
    );
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, NULL, 'file', 'brief.md', 'text/markdown', 'files/blank', 0, 'active')`,
      [seedFileId, fixture.projectId],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/blank', 0, $3)`,
      [seedVersionId, seedFileId, emptyHash],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [seedFileId, seedVersionId]);
    const storage = new ZeroStorage();
    const operation = await quiesce(
      pool,
      fixture.projectId,
      fixture.artifactsRoot,
      storage,
      WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_DEFAULT_V1,
    );
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        storage,
        filesystemFreeBytesProbe: () => 100 * 1024 ** 3,
        interruptAfterFilesystemPublishesForTest: 2,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_TEST_INTERRUPT" });

    const resumed = await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
      filesystemFreeBytesProbe: () => 100 * 1024 ** 3,
    });
    expect(resumed.state).toBe("applied");

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    expect(rolledBack.state).toBe("rolled_back");
    await expect(lstat(resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("applies a plan containing a renamed legacy entry and rollback restores the exact target fingerprint", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const taskRow = await pool.query<{ team_id: string; created_by: string }>(
      `SELECT team_id, created_by FROM tasks WHERE id = $1`,
      [fixture.taskId],
    );
    const task = taskRow.rows[0];
    if (!task) throw new Error("seeded rollout task is missing");
    const { team_id: teamId, created_by: userId } = task;
    const secondTaskId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id, created_at)
       VALUES ($1, 'rollout-second', $2, $3, $4, NOW() + interval '1 second')`,
      [secondTaskId, teamId, userId, fixture.projectId],
    );

    const firstSourceRoot = resolveTaskWorkspacePath(fixture.taskId, fixture.artifactsRoot);
    const secondSourceRoot = resolveTaskWorkspacePath(secondTaskId, fixture.artifactsRoot);
    await mkdir(firstSourceRoot, { recursive: true });
    await mkdir(secondSourceRoot, { recursive: true });
    await writeFile(join(firstSourceRoot, "index.html"), "legacy-first");
    await writeFile(join(secondSourceRoot, "index.html"), "legacy-second");

    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    const plan = await dryRunWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(plan.status).toBe("ready");
    expect(plan.review.renames).toEqual([
      {
        sourceKind: "legacy_task",
        sourceId: secondTaskId,
        sourceRelativePath: "index.html",
        destinationRelativePath: `chat-${secondTaskId}-index.html`,
      },
    ]);
    expect(plan.summary.renamedRootIndexes).toBe(1);
    expect(plan.summary.renamedLegacyEntries).toBe(1);

    const applied = await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(applied.state).toBe("applied");
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    expect(await readFile(join(target, "index.html"), "utf8")).toBe("legacy-first");
    expect(await readFile(join(target, `chat-${secondTaskId}-index.html`), "utf8")).toBe("legacy-second");
    // Both retained legacy sources are untouched by the rename.
    expect(await readFile(join(firstSourceRoot, "index.html"), "utf8")).toBe("legacy-first");
    expect(await readFile(join(secondSourceRoot, "index.html"), "utf8")).toBe("legacy-second");

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(rolledBack).toMatchObject({ state: "rolled_back", retained_copy_status: "removed" });
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(firstSourceRoot, "index.html"), "utf8")).toBe("legacy-first");
    expect(await readFile(join(secondSourceRoot, "index.html"), "utf8")).toBe("legacy-second");
  });

  test("copies a slash-bearing file name into real directories and rolls those directories back", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const linkId = randomUUID();
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, external_url, upload_status
       ) VALUES ($1, $2, NULL, 'link', 'images/nested/hero.url', 'https://example.test/hero', 'active')`,
      [linkId, fixture.projectId],
    );
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "keep.txt"), "keep");
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(await readFile(join(target, "images", "nested", "hero.url"), "utf8")).toBe("https://example.test/hero");
    expect((await lstat(join(target, "images", "nested"))).isDirectory()).toBe(true);
    const receipts = await pool.query<{ entry_kind: string; source_kind: string }>(
      `SELECT entry_kind, source_kind FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2 AND entry_kind = 'directory'`,
      [fixture.projectId, operation],
    );
    expect(receipts.rows.map((row) => row.source_kind).sort()).toEqual(["project_folder", "project_folder"]);

    // Without receipts for the derived parents, rollback would leave them behind
    // and fail its restored-fingerprint check with TARGET_DRIFT.
    await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
    });
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("keep");
    await expect(lstat(join(target, "images"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a project exceeding the old 64 MiB aggregate projection ceiling still applies correctly to disk", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const fileId = randomUUID();
    const versionId = randomUUID();
    const bigBytes = Buffer.alloc(80 * 1024 * 1024, 7);
    const bigHash = createHash("sha256").update(bigBytes).digest("hex");
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, NULL, 'file', 'big.bin', 'application/octet-stream', 'files/big', $3, 'active')`,
      [fileId, fixture.projectId, bigBytes.byteLength],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/big', $3, $4)`,
      [versionId, fileId, bigBytes.byteLength, bigHash],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    // Prior to this change, aggregate retained bytes above
    // WORKSPACE_ROLLOUT_MAX_PROJECTION_MEMORY_BYTES (64 MiB) threw
    // PROJECTION_MEMORY_EXCEEDED here because the projection buffered every
    // file's bytes. The projection now streams through the hash instead, so
    // this single 80 MiB file must project and apply successfully.
    const storage = new SingleFileStorage("files/big", bigBytes);
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot, storage);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    const written = await readFile(join(target, "big.bin"));
    expect(written.byteLength).toBe(bigBytes.byteLength);
    expect(createHash("sha256").update(written).digest("hex")).toBe(bigHash);
    // Not exercising rollback here: rollback re-verifies the canonical target
    // by re-reading it from disk through `snapshotWorkspaceRolloutDirectory`,
    // which owns its own separate 64 MiB per-file ceiling
    // (`WORKSPACE_ROLLOUT_SNAPSHOT_MAX_FILE_BYTES` in
    // workspace-project-rollout-snapshot.ts). That ceiling bounds a different
    // subsystem (filesystem verification/rollback) than the storage-driver
    // projection this PR streams, and is out of this PR's scope. Mark the
    // operation's origin so afterAll's project delete cascade is not fenced by
    // `fence_project_workspace_rollout_mutation` on the still-'applied' state.
    await pool.query(`UPDATE project_workspace_rollout_state SET origin = 'native_project' WHERE project_id = $1`, [
      fixture.projectId,
    ]);
  });

  test("a source that drifts between projection and its streamed apply write publishes nothing and throws SOURCE_DRIFT", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const fileId = randomUUID();
    const versionId = randomUUID();
    const original = Buffer.from("original-content");
    const drifted = Buffer.from("short");
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, NULL, 'file', 'drift.txt', 'text/plain', 'files/drift', $3, 'active')`,
      [fileId, fixture.projectId, original.byteLength],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/drift', $3, $4)`,
      [versionId, fileId, original.byteLength, createHash("sha256").update(original).digest("hex")],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    // The projection hashes the object twice before any bytes are written
    // (once for the durable dry-run, once for apply's own reconstruction).
    // This driver answers those two calls with the original object and only
    // drifts on the third call — the one apply's streaming writer makes while
    // copying bytes into staging — to prove a source that mutates between
    // projection and publish is caught mid-stream and never published.
    const storage = new DriftingAfterCallsStorage("files/drift", original, drifted, 2);
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot, storage);
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        storage,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_SOURCE_DRIFT" });
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    await expect(lstat(join(target, "drift.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      lstat(join(fixture.artifactsRoot, ".workspace-rollout", fixture.projectId, operation, "drift.txt")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    // The interrupted apply left the operation in "applying" with every
    // receipt still "planned" (nothing published to disk). The full
    // `rollbackWorkspaceProjectRollout` engine would re-run the projection and
    // hit this same drifting storage a 4th time; go straight to the terminal
    // state transition it would have reached, so afterAll's project delete
    // cascade is not fenced by an in-progress rollout state.
    await completeProjectWorkspaceRolloutRollback(runtimePool(pool), {
      projectId: fixture.projectId,
      operationId: operation,
      retainedCopyStatus: "removed",
    });
  });

  test("rolls a streamed stored file back to the exact pre-existing target fingerprint", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const fileId = randomUUID();
    const versionId = randomUUID();
    const bytes = Buffer.from("streamed-note-body");
    const hash = createHash("sha256").update(bytes).digest("hex");
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, NULL, 'file', 'note.txt', 'text/plain', 'files/note', $3, 'active')`,
      [fileId, fixture.projectId, bytes.byteLength],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/note', $3, $4)`,
      [versionId, fileId, bytes.byteLength, hash],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "keep.txt"), "keep");
    const storage = new SingleFileStorage("files/note", bytes);
    const operation = await quiesce(pool, fixture.projectId, fixture.artifactsRoot, storage);
    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    expect(await readFile(join(target, "note.txt"), "utf8")).toBe("streamed-note-body");
    // Rollback must restore the target to its exact pre-apply fingerprint: the
    // streamed file removed, the pre-existing sibling untouched, target kept.
    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    expect(rolledBack).toMatchObject({ state: "rolled_back", retained_copy_status: "removed" });
    expect(await readFile(join(target, "keep.txt"), "utf8")).toBe("keep");
    await expect(lstat(join(target, "note.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("reports a project_files row whose storage object is gone as skipped, still rolls out the rest, and never touches the row", async () => {
    const fixture = await seedFixture(pool, teamIds, roots);
    const goodId = randomUUID();
    const goodVersionId = randomUUID();
    const missingId = randomUUID();
    const missingVersionId = randomUUID();
    const goodBytes = Buffer.from("hello");
    const goodHash = createHash("sha256").update(goodBytes).digest("hex");
    const missingHash = createHash("sha256").update(Buffer.from("gone")).digest("hex");
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, NULL, 'file', 'good.txt', 'text/plain', 'files/good', 5, 'active')`,
      [goodId, fixture.projectId],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/good', 5, $3)`,
      [goodVersionId, goodId, goodHash],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [goodId, goodVersionId]);
    await pool.query(
      `INSERT INTO project_files (
         id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
       ) VALUES ($1, $2, NULL, 'file', 'missing.txt', 'text/plain', 'files/missing', 4, 'active')`,
      [missingId, fixture.projectId],
    );
    await pool.query(
      `INSERT INTO project_file_versions (
         id, file_id, version_number, storage_path, size_bytes, checksum_sha256
       ) VALUES ($1, $2, 1, 'files/missing', 4, $3)`,
      [missingVersionId, missingId, missingHash],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [missingId, missingVersionId]);
    const rowBefore = (
      await pool.query(`SELECT id, name, updated_at, deleted_at FROM project_files WHERE id = $1`, [missingId])
    ).rows[0];

    const storage = new PartialStorage(new Map([["files/good", goodBytes]]));
    const started = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId: fixture.projectId });
    await completeProjectWorkspaceQuiesce(runtimePool(pool), {
      projectId: fixture.projectId,
      operationId: started.operation_id,
    });
    const plan = await dryRunWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: started.operation_id,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });

    expect(plan.status).toBe("ready");
    expect(plan.review.skipped).toEqual([
      {
        sourceKind: "project_file",
        sourceId: missingId,
        sourceRelativePath: "missing.txt",
        reason: "STORAGE_OBJECT_MISSING",
      },
    ]);
    expect(plan.summary.skippedFileCount).toBe(1);
    expect(plan.entries.some((entry) => entry.sourceId === goodId)).toBe(true);
    expect(plan.entries.some((entry) => entry.sourceId === missingId)).toBe(false);

    const rowAfter = (
      await pool.query(`SELECT id, name, updated_at, deleted_at FROM project_files WHERE id = $1`, [missingId])
    ).rows[0];
    expect(rowAfter).toEqual(rowBefore);

    await applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: started.operation_id,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    expect(await readFile(join(target, "good.txt"), "utf8")).toBe("hello");
    await expect(lstat(join(target, "missing.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    await rollbackWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: started.operation_id,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
  });

  test("rollback recovers via the durable manifest when a source object vanishes between apply's reconstruct and its staged copy; resume still fails closed", async () => {
    const { pool: p, fixture, operation, storage, target } = await seedVanishingObjectOperation(pool, teamIds, roots);

    // The receipt for the file published before the vanished one stays
    // published; the vanished one and nothing after it were ever reached.
    const receiptsAfterFailure = await p.query<{ status: string }>(
      `SELECT status FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2 ORDER BY ordinal`,
      [fixture.projectId, operation],
    );
    expect(receiptsAfterFailure.rows.map((row) => row.status)).toEqual(["published", "planned"]);

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(p),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    expect(rolledBack).toMatchObject({
      state: "rolled_back",
      retained_copy_status: "removed",
      last_rollback_source: "durable_manifest",
    });
    // Exactly the published entry was undone; the canonical root (which never
    // pre-existed) is gone entirely.
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });

    const finalReceipts = await p.query<{ status: string }>(
      `SELECT status FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2 ORDER BY ordinal`,
      [fixture.projectId, operation],
    );
    expect(finalReceipts.rows.every((row) => row.status === "rolled_back")).toBe(true);

    const event = await p.query<{ rollback_source: string }>(
      `SELECT rollback_source FROM project_workspace_rollout_events
        WHERE project_id = $1 AND operation_id = $2 AND to_state = 'rolled_back'
        ORDER BY id DESC LIMIT 1`,
      [fixture.projectId, operation],
    );
    expect(event.rows[0]?.rollback_source).toBe("durable_manifest");

    // Rollback never touches an entry without a receipt: the durable manifest
    // path reused `subtractExactReceiptOwnedEntries`, so a receiptless target
    // entry would have thrown TARGET_DRIFT/CASE_COLLISION rather than being
    // silently deleted. Nothing unexpected remains, and the second (never
    // reached) entry required no filesystem mutation to reach rolled_back.
  });

  test("final-14 resume and durable rollback reconstruct a canonical target above the historical 20k limit", async () => {
    const {
      pool: p,
      fixture,
      operation,
      storage,
      target,
    } = await seedVanishingObjectOperation(pool, teamIds, roots, 20_001, false);

    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(p),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        storage,
        filesystemFreeBytesProbe: () => 100 * 1024 ** 3,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_PLAN_DRIFT" });

    const rolledBack = await rollbackWorkspaceProjectRollout({
      pool: runtimePool(p),
      projectId: fixture.projectId,
      operationId: operation,
      artifactsRoot: fixture.artifactsRoot,
      storage,
    });
    expect(rolledBack).toMatchObject({ state: "rolled_back", last_rollback_source: "durable_manifest" });
    expect(await readFile(join(target, "existing-00000.txt"), "utf8")).toBe("");
    expect(await readFile(join(target, "existing-20000.txt"), "utf8")).toBe("");
    await expect(lstat(join(target, "aaa-good.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  }, 60_000);

  test("rollback for an operation predating migration 197 (no manifest row) fails exactly as it did before, never silently succeeds", async () => {
    const { pool: p, fixture, operation, storage } = await seedVanishingObjectOperation(pool, teamIds, roots);
    // Simulate an operation that began before migration 197 shipped: no
    // durable manifest was ever captured for it.
    await p.query(`DELETE FROM project_workspace_rollout_plan_entries WHERE project_id = $1 AND operation_id = $2`, [
      fixture.projectId,
      operation,
    ]);

    await expect(
      rollbackWorkspaceProjectRollout({
        pool: runtimePool(p),
        projectId: fixture.projectId,
        operationId: operation,
        artifactsRoot: fixture.artifactsRoot,
        storage,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_PLAN_DRIFT" });

    // Not silently rolled back: the operation is still stuck exactly where it
    // was, with the same mixed receipts as before this rollback attempt.
    const state = await p.query<{ state: string }>(
      `SELECT state FROM project_workspace_rollout_state WHERE project_id = $1`,
      [fixture.projectId],
    );
    expect(state.rows[0]?.state).toBe("applying");
    const receipts = await p.query<{ status: string }>(
      `SELECT status FROM project_workspace_rollout_receipts
        WHERE project_id = $1 AND operation_id = $2 ORDER BY ordinal`,
      [fixture.projectId, operation],
    );
    expect(receipts.rows.map((row) => row.status)).toEqual(["published", "planned"]);

    // This operation is a genuine, permanent wedge without a durable manifest
    // — exactly the failure this PR closes for every operation created after
    // migration 197. Reach a terminal state directly (bypassing the broken
    // engine, the same way the drifting-source test above does) purely so
    // `afterAll`'s project delete cascade is not fenced by an in-progress
    // rollout state.
    await completeProjectWorkspaceRolloutRollback(runtimePool(p), {
      projectId: fixture.projectId,
      operationId: operation,
      retainedCopyStatus: "removed",
    });
  });
});

async function seedFixture(pool: PgPool, teamIds: string[], roots: string[]) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const artifactsRoot = await mkdtemp(join(tmpdir(), "workspace-rollout-apply-"));
  teamIds.push(teamId);
  roots.push(artifactsRoot);
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'rollout-apply', $2)`, [
    teamId,
    `rollout-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'rollout', $3)`, [
    userId,
    `rollout-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, 'rollout', $3, $4)`, [
    projectId,
    teamId,
    `rollout-${projectId}`,
    userId,
  ]);
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'rollout', $2, $3, $4)`,
    [taskId, teamId, userId, projectId],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', $3, 'idle')`,
    [sessionId, taskId, resolveTaskWorkspacePath(taskId, artifactsRoot)],
  );
  return { projectId, taskId, sessionId, artifactsRoot };
}

async function quiesce(
  pool: PgPool,
  projectId: string,
  artifactsRoot: string,
  storage?: StorageDriver,
  cohortKey?: string,
): Promise<string> {
  const started = await beginProjectWorkspaceQuiesce(runtimePool(pool), { projectId, cohortKey });
  await completeProjectWorkspaceQuiesce(runtimePool(pool), { projectId, operationId: started.operation_id });
  await dryRunWorkspaceProjectRollout({
    pool: runtimePool(pool),
    projectId,
    operationId: started.operation_id,
    artifactsRoot,
    storage,
  });
  return started.operation_id;
}

/**
 * Seeds two project_files ("aaa-good.txt" published first, "zzz-victim.bin"
 * second by destination-path ordinal order), quiesces, dry-runs, then drives
 * `applyWorkspaceProjectRollout` through the exact wedge this PR fixes:
 *
 *  1. Dry-run and apply's own initial reconstruct both see the victim object
 *     present (its storage budget is spent on those two reads).
 *  2. The copy loop publishes the good file, then hits the victim file's
 *     staged copy — which throws `SOURCE_OBJECT_MISSING` and permanently
 *     "deletes" the object from the fake storage, exactly like a real
 *     concurrent delete between reconstruct and copy.
 *  3. A retry of `applyWorkspaceProjectRollout` (the resume path) re-derives
 *     the plan; the projection now silently skips the vanished row, so the
 *     re-derived plan has one fewer entry and `assertDurablePlan` throws
 *     `PLAN_DRIFT` — proving resume still fails closed on drift.
 *
 * Leaves the operation "applying" with the good receipt "published" and the
 * victim receipt still "planned", ready for a caller to exercise rollback.
 */
async function seedVanishingObjectOperation(
  pool: PgPool,
  teamIds: string[],
  roots: string[],
  existingTargetEntryCount = 0,
  attemptResume = true,
): Promise<{
  pool: PgPool;
  fixture: Awaited<ReturnType<typeof seedFixture>>;
  operation: string;
  storage: VanishesAfterCallsStorage;
  target: string;
}> {
  const fixture = await seedFixture(pool, teamIds, roots);
  const goodId = randomUUID();
  const goodVersionId = randomUUID();
  const victimId = randomUUID();
  const victimVersionId = randomUUID();
  const goodBytes = Buffer.from("good-bytes");
  const victimBytes = Buffer.from("victim-bytes");
  const goodHash = createHash("sha256").update(goodBytes).digest("hex");
  const victimHash = createHash("sha256").update(victimBytes).digest("hex");
  if (existingTargetEntryCount > 0) {
    const target = resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot);
    await mkdir(target, { recursive: true });
    for (let offset = 0; offset < existingTargetEntryCount; offset += 500) {
      await Promise.all(
        Array.from({ length: Math.min(500, existingTargetEntryCount - offset) }, (_, index) =>
          writeFile(join(target, `existing-${String(offset + index).padStart(5, "0")}.txt`), ""),
        ),
      );
    }
  }
  await pool.query(
    `INSERT INTO project_files (
       id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
     ) VALUES ($1, $2, NULL, 'file', 'aaa-good.txt', 'text/plain', 'files/good', $3, 'active')`,
    [goodId, fixture.projectId, goodBytes.byteLength],
  );
  await pool.query(
    `INSERT INTO project_file_versions (
       id, file_id, version_number, storage_path, size_bytes, checksum_sha256
     ) VALUES ($1, $2, 1, 'files/good', $3, $4)`,
    [goodVersionId, goodId, goodBytes.byteLength, goodHash],
  );
  await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [goodId, goodVersionId]);
  await pool.query(
    `INSERT INTO project_files (
       id, project_id, parent_folder_id, kind, name, mime_type, storage_path, size_bytes, upload_status
     ) VALUES ($1, $2, NULL, 'file', 'zzz-victim.bin', 'application/octet-stream', 'files/victim', $3, 'active')`,
    [victimId, fixture.projectId, victimBytes.byteLength],
  );
  await pool.query(
    `INSERT INTO project_file_versions (
       id, file_id, version_number, storage_path, size_bytes, checksum_sha256
     ) VALUES ($1, $2, 1, 'files/victim', $3, $4)`,
    [victimVersionId, victimId, victimBytes.byteLength, victimHash],
  );
  await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [victimId, victimVersionId]);

  const storage = new VanishesAfterCallsStorage(
    new Map([
      ["files/good", goodBytes],
      ["files/victim", victimBytes],
    ]),
    "files/victim",
    2,
  );
  const started = await beginProjectWorkspaceQuiesce(runtimePool(pool), {
    projectId: fixture.projectId,
    cohortKey: existingTargetEntryCount > 0 ? WORKSPACE_PROJECT_ROLLOUT_COHORT_FINAL14_LARGE_V1 : undefined,
  });
  await completeProjectWorkspaceQuiesce(runtimePool(pool), {
    projectId: fixture.projectId,
    operationId: started.operation_id,
  });
  await dryRunWorkspaceProjectRollout({
    pool: runtimePool(pool),
    projectId: fixture.projectId,
    operationId: started.operation_id,
    artifactsRoot: fixture.artifactsRoot,
    storage,
  });

  await expect(
    applyWorkspaceProjectRollout({
      pool: runtimePool(pool),
      projectId: fixture.projectId,
      operationId: started.operation_id,
      artifactsRoot: fixture.artifactsRoot,
      storage,
      filesystemFreeBytesProbe: existingTargetEntryCount > 0 ? () => 100 * 1024 ** 3 : undefined,
    }),
  ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_SOURCE_OBJECT_MISSING" });

  if (attemptResume) {
    await expect(
      applyWorkspaceProjectRollout({
        pool: runtimePool(pool),
        projectId: fixture.projectId,
        operationId: started.operation_id,
        artifactsRoot: fixture.artifactsRoot,
        storage,
        filesystemFreeBytesProbe: existingTargetEntryCount > 0 ? () => 100 * 1024 ** 3 : undefined,
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_ROLLOUT_PLAN_DRIFT" });
  }

  return {
    pool,
    fixture,
    operation: started.operation_id,
    storage,
    target: resolveProjectWorkspacePath(fixture.projectId, fixture.artifactsRoot),
  };
}

class ZeroStorage implements StorageDriver {
  readonly kind = "local" as const;
  async head(key: string): Promise<HeadResult | null> {
    return key === "files/blank"
      ? { size: 0, etag: createHash("sha256").update(Buffer.alloc(0)).digest("hex"), contentType: "text/plain" }
      : null;
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    if (key !== "files/blank") throw new Error("missing");
    return new ReadableStream({ start: (controller) => controller.close() });
  }
  async put(_key: string, _stream: ReadableStream, _options: PutOptions): Promise<PutResult> {
    throw new Error("unused");
  }
  async delete(_key: string): Promise<void> {}
  async copy(_sourceKey: string, _destinationKey: string): Promise<void> {}
}

/** Storage where only the given keys exist; every other key reports a missing object. */
class PartialStorage implements StorageDriver {
  readonly kind = "local" as const;
  constructor(private readonly files: Map<string, Buffer>) {}
  async head(key: string): Promise<HeadResult | null> {
    const value = this.files.get(key);
    return value
      ? { size: value.byteLength, etag: createHash("sha256").update(value).digest("hex"), contentType: "text/plain" }
      : null;
  }
  async getStream(key: string): Promise<ReadableStream> {
    const value = this.files.get(key);
    if (!value) throw new Error("missing");
    return new ReadableStream({
      start(controller) {
        controller.enqueue(value);
        controller.close();
      },
    });
  }
  async put(): Promise<PutResult> {
    throw new Error("unused");
  }
  async delete(): Promise<void> {}
  async copy(): Promise<void> {}
}

/** Serves one fixed object across multiple small chunks, never all at once. */
class SingleFileStorage implements StorageDriver {
  readonly kind = "local" as const;
  constructor(
    private readonly key: string,
    private readonly bytes: Buffer,
  ) {}
  async head(key: string): Promise<HeadResult | null> {
    if (key !== this.key) return null;
    return {
      size: this.bytes.byteLength,
      etag: createHash("sha256").update(this.bytes).digest("hex"),
      contentType: "application/octet-stream",
    };
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    if (key !== this.key) throw new Error("missing");
    const bytes = this.bytes;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        const chunkSize = 1024 * 1024;
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          controller.enqueue(bytes.subarray(offset, Math.min(offset + chunkSize, bytes.byteLength)));
        }
        controller.close();
      },
    });
  }
  async put(_key: string, _stream: ReadableStream, _options: PutOptions): Promise<PutResult> {
    throw new Error("unused");
  }
  async delete(_key: string): Promise<void> {}
  async copy(_sourceKey: string, _destinationKey: string): Promise<void> {}
}

/**
 * `head()` always describes the stable object. `getStream()` answers the
 * first `stableCallBudget` calls with the stable object and every call after
 * that with a drifted one, simulating a backing object that mutates between
 * projection time and apply's later re-stream.
 */
class DriftingAfterCallsStorage implements StorageDriver {
  readonly kind = "local" as const;
  private calls = 0;
  constructor(
    private readonly key: string,
    private readonly stable: Buffer,
    private readonly drifted: Buffer,
    private readonly stableCallBudget: number,
  ) {}
  async head(key: string): Promise<HeadResult | null> {
    if (key !== this.key) return null;
    return {
      size: this.stable.byteLength,
      etag: createHash("sha256").update(this.stable).digest("hex"),
      contentType: "text/plain",
    };
  }
  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    if (key !== this.key) throw new Error("missing");
    this.calls++;
    const bytes = this.calls <= this.stableCallBudget ? this.stable : this.drifted;
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
  }
  async put(_key: string, _stream: ReadableStream, _options: PutOptions): Promise<PutResult> {
    throw new Error("unused");
  }
  async delete(_key: string): Promise<void> {}
  async copy(_sourceKey: string, _destinationKey: string): Promise<void> {}
}

/**
 * Every other key in `files` is always readable. `key` answers `head()`/
 * `getStream()` normally for its first `stableCallBudget` calls, then on the
 * call that tips over the budget it "vanishes for good": that one call
 * throws not-found AND the object is removed from the map, so every
 * subsequent `head()` (the projection's skip check) also reports it missing
 * — matching a real concurrent delete that happened between the earlier
 * successful reconstruct and this later read.
 */
class VanishesAfterCallsStorage implements StorageDriver {
  readonly kind = "local" as const;
  private calls = 0;
  constructor(
    private readonly files: Map<string, Buffer>,
    private readonly key: string,
    private readonly stableCallBudget: number,
  ) {}
  async head(key: string): Promise<HeadResult | null> {
    const value = this.files.get(key);
    return value
      ? { size: value.byteLength, etag: createHash("sha256").update(value).digest("hex"), contentType: "text/plain" }
      : null;
  }
  async getStream(key: string): Promise<ReadableStream> {
    if (key === this.key) {
      this.calls++;
      if (this.calls > this.stableCallBudget) this.files.delete(this.key);
    }
    const value = this.files.get(key);
    if (!value) throw Object.assign(new Error("NoSuchKey"), { name: "S3Error", code: "NoSuchKey" });
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(value);
        controller.close();
      },
    });
  }
  async put(_key: string, _stream: ReadableStream, _options: PutOptions): Promise<PutResult> {
    throw new Error("unused");
  }
  async delete(_key: string): Promise<void> {}
  async copy(_sourceKey: string, _destinationKey: string): Promise<void> {}
}

function runtimePool(pool: PgPool): RuntimePgPool {
  return pool as unknown as RuntimePgPool;
}
