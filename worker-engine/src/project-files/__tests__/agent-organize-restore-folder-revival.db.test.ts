/**
 * Migration 194 attaches `fence_project_workspace_rollout_mutation` to
 * `project_folders` as well as `project_files`, so on an `enabled` migrated
 * project *both* tables reject an unmarked write. `commitProjectFileRestore`
 * writes to both: before it clears the file tombstone it revives the tombstoned
 * ancestor folder chain, otherwise the restored row would come back live but
 * unreachable.
 *
 * The sibling admission test only ever restores a file at the project root, so
 * `target.parentFolderId` is null there and the folder UPDATE never runs. These
 * cases drive the nested shape — Research/Competitors/landscape.csv — end to
 * end: delete through the broker, tombstone the ancestors the way the admitted
 * projector would, then restore and read the folder rows back out of Postgres
 * rather than trusting the commit's return value.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import {
  authorizePreparedProjectFileMutation,
  descriptorBoundSandboxBrokerProjectFileCommitter,
  type ProjectFileFingerprint,
  prepareProjectFileDeleteForAgent,
  prepareProjectFileRestoreForAgent,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";

const DB_AVAILABLE = await isDbReachable();

const FENCE_MESSAGE = "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED";
const NESTED_FILE_BYTES = Buffer.from("competitor,arr\nacme,120000\n", "utf-8");

describe.skipIf(!DB_AVAILABLE)("nested restore revives ancestor folders (real postgres)", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  const rootFolderId = randomUUID();
  const leafFolderId = randomUUID();
  const decoyFolderId = randomUUID();
  const nestedFileId = randomUUID();
  const workspacePath = "Research/Competitors/landscape.csv";

  let nestedFingerprint: ProjectFileFingerprint;
  let scope: ProjectFileSyncScope;
  let tombstonedAt: string;

  async function fileDeletedAt(fileId: string): Promise<string | null> {
    const row = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_files WHERE id = $1`,
      [fileId],
    );
    return row.rows[0]?.deleted_at ?? null;
  }

  async function folderDeletedAt(folderId: string): Promise<string | null> {
    const row = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_folders WHERE id = $1`,
      [folderId],
    );
    return row.rows[0]?.deleted_at ?? null;
  }

  async function seedFolder(folderId: string, name: string, parentFolderId: string | null) {
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [folderId, projectId, parentFolderId, name, userId],
    );
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'folder-revival', $2)`, [
      teamId,
      `folder-revival-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'folder-revival', $3)`,
      [userId, `folder-revival-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Folder Revival', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `folder-revival-${projectId}`, userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Research', $2, $3, $4)`,
      [taskId, teamId, userId, projectId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'running', $3)`,
      [sessionId, taskId, `/tmp/${projectId}`],
    );

    // Seed the whole tree while the project is still unfenced: production rows
    // predate the rollout, and the trigger blocks INSERT on both tables too.
    await seedFolder(rootFolderId, "Research", null);
    await seedFolder(leafFolderId, "Competitors", rootFolderId);
    await seedFolder(decoyFolderId, "Archive", null);

    const versionId = randomUUID();
    const storagePath = `projects/${projectId}/landscape.csv`;
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status,
          storage_path, size_bytes, metadata)
       VALUES ($1, $2, $3, 'landscape.csv', 'file', 'text/csv', $4, 'active', $5, $6, $7::jsonb)`,
      [
        nestedFileId,
        projectId,
        leafFolderId,
        userId,
        storagePath,
        NESTED_FILE_BYTES.byteLength,
        JSON.stringify({
          source_kind: "agent_write",
          task_id: taskId,
          session_id: sessionId,
          source_path: workspacePath,
        }),
      ],
    );
    const sha256 = createHash("sha256").update(NESTED_FILE_BYTES).digest("hex");
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, $3, $4, $5)`,
      [versionId, nestedFileId, storagePath, NESTED_FILE_BYTES.byteLength, sha256],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [nestedFileId, versionId]);
    nestedFingerprint = {
      fileId: nestedFileId,
      name: "landscape.csv",
      sizeBytes: NESTED_FILE_BYTES.byteLength,
      sha256,
      currentVersion: 1,
    };

    // A folder tombstone that no restore in this file touches. It exists so the
    // negative control can attempt the exact revival statement on a row that
    // really would change — a zero-row UPDATE never fires the row trigger.
    await pool.query(`UPDATE project_folders SET deleted_at = NOW() WHERE id = $1`, [decoyFolderId]);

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
    // The fence blocks the cascade into project_files and project_folders, so
    // the rollout row has to go first or teardown fails on its own trigger.
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("an unmarked revival of a tombstoned folder is refused on the enabled project", async () => {
    // The exact statement shape commitProjectFileRestore issues for the ancestor
    // chain. project_folders carries the same trigger as project_files, so on its
    // own this write must not be admitted.
    await expect(
      pool.query(
        `UPDATE project_folders SET deleted_at = NULL WHERE project_id = $1 AND deleted_at IS NOT NULL AND id = $2`,
        [projectId, decoyFolderId],
      ),
    ).rejects.toThrow(FENCE_MESSAGE);
    expect(await folderDeletedAt(decoyFolderId)).not.toBeNull();
  });

  test("the verified broker delete tombstones a file nested inside a folder chain", async () => {
    const prepared = await prepareProjectFileDeleteForAgent(pool, scope, nestedFingerprint);
    expect(prepared.workspacePath).toBe(workspacePath);
    expect(prepared.parentFolderId).toBe(leafFolderId);

    const authorization = await authorizePreparedProjectFileMutation(pool, scope, "delete", prepared);
    const committed = await descriptorBoundSandboxBrokerProjectFileCommitter.commitDelete(
      pool,
      scope,
      nestedFingerprint,
      {
        authorization,
        filesystemProof: {
          kind: "workspace_deleted",
          workspacePath,
          sizeBytes: nestedFingerprint.sizeBytes ?? 0,
          sha256: nestedFingerprint.sha256 ?? "",
          afterState: "absent",
          attestedBy: "host",
        },
      },
    );

    tombstonedAt = committed.deletedAt;
    expect(await fileDeletedAt(nestedFileId)).not.toBeNull();
  });

  test("only the projection marker admits the ancestor folder tombstones", async () => {
    // Unmarked first, so the setup itself proves the fence is live for the very
    // folders the restore has to revive, not only for the decoy row.
    await expect(
      pool.query(`UPDATE project_folders SET deleted_at = NOW() WHERE id = $1 AND deleted_at IS NULL`, [leafFolderId]),
    ).rejects.toThrow(FENCE_MESSAGE);
    expect(await folderDeletedAt(leafFolderId)).toBeNull();

    // Marked, the way the admitted projector deletes a folder in workspace mode.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await authorizeWorkspaceSyncProjection(client);
      await client.query(
        `UPDATE project_folders SET deleted_at = NOW() WHERE project_id = $1 AND id = ANY($2::uuid[])`,
        [projectId, [leafFolderId, rootFolderId]],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }

    expect(await folderDeletedAt(leafFolderId)).not.toBeNull();
    expect(await folderDeletedAt(rootFolderId)).not.toBeNull();
  });

  test("the verified broker restore revives the whole tombstoned ancestor chain", async () => {
    const target = await prepareProjectFileRestoreForAgent(pool, scope, {
      fileId: nestedFileId,
      expectedDeletedAt: tombstonedAt,
    });
    const authorization = await authorizePreparedProjectFileMutation(pool, scope, "restore", target);

    const restored = await descriptorBoundSandboxBrokerProjectFileCommitter.commitRestore(
      pool,
      scope,
      { fileId: nestedFileId, expectedDeletedAt: tombstonedAt },
      {
        authorization,
        filesystemProof: {
          kind: "workspace_restored",
          workspacePath,
          sizeBytes: target.sizeBytes ?? 0,
          sha256: target.sha256 ?? "",
          afterIdentity: { dev: "16777232", ino: "5541202" },
          attestedBy: "host",
        },
      },
    );
    expect(restored.deletedAt).toBeNull();

    // Read the durable rows back — the return value cannot prove the folder
    // UPDATE was admitted, only Postgres can.
    expect(await fileDeletedAt(nestedFileId)).toBeNull();
    expect(await folderDeletedAt(leafFolderId)).toBeNull();
    expect(await folderDeletedAt(rootFolderId)).toBeNull();

    // The revival stays scoped to the ancestor chain instead of blanket
    // un-tombstoning every folder the admitted transaction could now reach.
    expect(await folderDeletedAt(decoyFolderId)).not.toBeNull();

    const reachable = await pool.query<{ id: string }>(
      `SELECT pf.id::text
         FROM project_files pf
         JOIN project_folders leaf ON leaf.id = pf.parent_folder_id AND leaf.deleted_at IS NULL
         JOIN project_folders root ON root.id = leaf.parent_folder_id AND root.deleted_at IS NULL
        WHERE pf.id = $1 AND pf.deleted_at IS NULL`,
      [nestedFileId],
    );
    expect(reachable.rows[0]?.id).toBe(nestedFileId);
  });
});
