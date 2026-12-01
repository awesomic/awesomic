/**
 * Migration 196 fences every `project_files` write on a project whose rollout
 * state is `enabled`, unless the transaction carries the projection marker.
 * That fence is what made production `delete_file` calls fail on migrated
 * projects even though the descriptor-bound sandbox broker
 * already performs the crash-safe filesystem + DB dual-write the fence exists
 * to demand.
 *
 * These cases pin both halves of the admission decision against the real
 * trigger: the verified broker gets through, and everything else on the very
 * same enabled project stays blocked. Without the second half a fix that simply
 * widened the fence would look identical to a fix that narrowed it correctly.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import {
  authorizePreparedProjectFileMutation,
  commitProjectFileDeleteForAgent,
  createProjectFolderForAgent,
  descriptorBoundSandboxBrokerProjectFileCommitter,
  moveProjectFilesForAgent,
  type ProjectFileFingerprint,
  prepareProjectFileDeleteForAgent,
  prepareProjectFileRestoreForAgent,
  renameProjectItemForAgent,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import {
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  projectFilesTreeMode,
  withheldProjectFileOrganizeTools,
} from "../agent-project-file-sync-contract.ts";

const DB_AVAILABLE = await isDbReachable();

const FENCE_MESSAGE = "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED";
const WORKSPACE_FILE_BYTES = Buffer.from("<h1>migrated deck</h1>", "utf-8");
const DURABLE_FILE_BYTES = Buffer.from("durable only", "utf-8");

describe.skipIf(!DB_AVAILABLE)("rollout fence admission for the descriptor-bound broker (real postgres)", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const workspaceFileId = randomUUID();
  const durableFileId = randomUUID();
  const workspacePath = "slides/deck.html";

  let workspaceFingerprint: ProjectFileFingerprint;
  let durableFingerprint: ProjectFileFingerprint;
  let scope: ProjectFileSyncScope;
  let tombstonedAt: string;

  async function deletedAtOf(fileId: string): Promise<string | null> {
    const row = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_files WHERE id = $1`,
      [fileId],
    );
    return row.rows[0]?.deleted_at ?? null;
  }

  async function seedFile(fileId: string, name: string, bytes: Buffer, metadata: Record<string, unknown>) {
    const versionId = randomUUID();
    const storagePath = `projects/${projectId}/${name}`;
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, name, kind, mime_type, uploaded_by, upload_status, storage_path, size_bytes, metadata)
       VALUES ($1, $2, $3, 'file', 'text/html', $4, 'active', $5, $6, $7::jsonb)`,
      [fileId, projectId, name, userId, storagePath, bytes.byteLength, JSON.stringify(metadata)],
    );
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, $3, $4, $5)`,
      [versionId, fileId, storagePath, bytes.byteLength, sha256],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
    return { fileId, name, sizeBytes: bytes.byteLength, sha256, currentVersion: 1 } satisfies ProjectFileFingerprint;
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'fence-admission', $2)`, [
      teamId,
      `fence-admission-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'fence-admission', $3)`,
      [userId, `fence-admission-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Fence Admission', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `fence-admission-${projectId}`, userId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Deck', $2, $3, $4)`, [
      taskId,
      teamId,
      userId,
      projectId,
    ]);
    // The broker's one-shot authorization is session scoped, so the operation
    // row needs a real session to hang off.
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'running', $3)`,
      [sessionId, taskId, `/tmp/${projectId}`],
    );

    // Seed both files while the project is still unfenced — production rows
    // predate the rollout, and the trigger blocks INSERT too.
    workspaceFingerprint = await seedFile(workspaceFileId, "deck.html", WORKSPACE_FILE_BYTES, {
      source_kind: "agent_write",
      task_id: taskId,
      session_id: sessionId,
      source_path: workspacePath,
    });
    durableFingerprint = await seedFile(durableFileId, "notes.html", DURABLE_FILE_BYTES, {});

    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, state, origin)
       VALUES ($1, $2, 'enabled', 'migrated_project')`,
      [projectId, randomUUID()],
    );

    scope = {
      sessionId,
      taskId,
      teamId,
      projectId,
      actorUserId: userId,
      actorUserRole: "user",
      actorTeamRole: "member",
    };
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    // The fence also blocks the cascade into project_files, so the rollout row
    // has to go first or teardown fails on its own trigger.
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("the organize tools a turn on this project is not offered are exactly the agent writes the fence refuses", async () => {
    // Production: create_folder on a migrated project answered 409 on every call.
    // The same column the agent worker reads with the task row.
    const rollout = await pool.query<{ state: string }>(
      `SELECT state FROM project_workspace_rollout_state WHERE project_id = $1`,
      [projectId],
    );
    const mode = projectFilesTreeMode({ rolloutState: rollout.rows[0]?.state, projectOnDrive: true });
    expect(mode).toBe("shared_tree_on_drive");
    expect(withheldProjectFileOrganizeTools(mode)).toEqual([
      PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder,
      PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles,
      PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder,
      PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem,
    ]);

    await expect(createProjectFolderForAgent(pool, scope, { name: "sporterPal" })).rejects.toThrow(FENCE_MESSAGE);
    // A destination folder written the way the projector writes one, so the move is a real path change.
    const folderId = randomUUID();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('somic.workspace_sync_projection', 'on', true)`);
      await client.query(
        `INSERT INTO project_folders (id, project_id, name, created_by) VALUES ($1, $2, 'Archive', $3)`,
        [folderId, projectId, userId],
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await expect(
      moveProjectFilesForAgent(pool, scope, { fileIds: [durableFileId], destinationFolderId: folderId }),
    ).rejects.toThrow(FENCE_MESSAGE);
    await expect(
      renameProjectItemForAgent(pool, scope, { kind: "file", id: durableFileId, name: "renamed.html" }),
    ).rejects.toThrow(FENCE_MESSAGE);
  });

  test("an unmarked write to the enabled project is refused by the trigger", async () => {
    // Baseline: this is the statement shape commitProjectFileDelete issues, and
    // on an enabled project it must not be admitted on its own.
    await expect(
      pool.query(`UPDATE project_files SET deleted_at = NOW() WHERE id = $1 AND project_id = $2`, [
        workspaceFileId,
        projectId,
      ]),
    ).rejects.toThrow(FENCE_MESSAGE);
    expect(await deletedAtOf(workspaceFileId)).toBeNull();
  });

  test("the verified broker delete is admitted on an enabled migrated project", async () => {
    const prepared = await prepareProjectFileDeleteForAgent(pool, scope, workspaceFingerprint);
    expect(prepared.workspacePath).toBe(workspacePath);
    const authorization = await authorizePreparedProjectFileMutation(pool, scope, "delete", prepared);

    // Stands in for the host mutation the proxy performs before committing: the
    // workspace bytes are already gone and attested, and the proxy compensates
    // them back if this commit throws.
    const committed = await descriptorBoundSandboxBrokerProjectFileCommitter.commitDelete(
      pool,
      scope,
      workspaceFingerprint,
      {
        authorization,
        filesystemProof: {
          kind: "workspace_deleted",
          workspacePath,
          sizeBytes: workspaceFingerprint.sizeBytes ?? 0,
          sha256: workspaceFingerprint.sha256 ?? "",
          afterState: "absent",
          attestedBy: "host",
        },
      },
    );

    expect(committed.fileId).toBe(workspaceFileId);
    tombstonedAt = committed.deletedAt;
    expect(await deletedAtOf(workspaceFileId)).not.toBeNull();
  });

  test("the verified broker restore is admitted too, so an approved delete stays reversible", async () => {
    const target = await prepareProjectFileRestoreForAgent(pool, scope, {
      fileId: workspaceFileId,
      expectedDeletedAt: tombstonedAt,
    });
    const authorization = await authorizePreparedProjectFileMutation(pool, scope, "restore", target);

    const restored = await descriptorBoundSandboxBrokerProjectFileCommitter.commitRestore(
      pool,
      scope,
      { fileId: workspaceFileId, expectedDeletedAt: tombstonedAt },
      {
        authorization,
        filesystemProof: {
          kind: "workspace_restored",
          workspacePath,
          sizeBytes: target.sizeBytes ?? 0,
          sha256: target.sha256 ?? "",
          afterIdentity: { dev: "16777232", ino: "5541201" },
          attestedBy: "host",
        },
      },
    );

    expect(restored.deletedAt).toBeNull();
    expect(await deletedAtOf(workspaceFileId)).toBeNull();
  });

  test("the non-broker commit path stays fenced on the same enabled project", async () => {
    // The control that keeps the fix honest: a durable-only file reaches the
    // same UPDATE without broker authority, and the fence still rejects it.
    // If this ever passes, admission was widened for everyone.
    await prepareProjectFileDeleteForAgent(pool, scope, durableFingerprint);
    await expect(commitProjectFileDeleteForAgent(pool, scope, durableFingerprint)).rejects.toThrow(FENCE_MESSAGE);
    expect(await deletedAtOf(durableFileId)).toBeNull();
  });
});
