/**
 * The agent's delete_file on a project Drive, through the real broker commit,
 * for a Files row whose Drive copy can never match it: the file is already
 * gone from the Drive, or the project ignores its path (a build cache saved
 * before the ignore rule, rebuilt on the Drive since). Both used to refuse with
 * `stale_fingerprint` forever; a changed file the project does not ignore still
 * refuses. A folder renamed in the Files tab carries the saved paths of the
 * files under it, so the agent's delete of a moved file sticks.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createFoldersRoutes } from "@/api/routes/folders.ts";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import {
  authorizePreparedProjectFileMutation,
  descriptorBoundSandboxBrokerProjectFileCommitter,
  type ProjectFileFingerprint,
  ProjectFileMutationAuthorizationError,
  prepareProjectFileDeleteForAgent,
} from "@/project-files/agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "@/project-files/agent-project-file-sync.ts";
import { PROJECT_FILE_INTERNAL_ACTION_NAMES } from "@/project-files/agent-project-file-sync-contract.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION } from "@/runtime/runtime-wire.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import { handleProjectFilesProxy } from "../project-files.ts";
import { issueSandboxToken } from "../tokens.ts";

const DB_AVAILABLE = await isDbReachable();
const SANDBOX_NAME = "awesomic-stale-delete-test";

describe.skipIf(!DB_AVAILABLE)("agent delete_file of a stale Files copy on a Drive (real postgres)", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID(), task: randomUUID() };
  const sessionId = randomUUID();
  /** The turn the broker acts for, sent by the project's owner. */
  const turnId = randomUUID();
  let scope: ProjectFileSyncScope;

  async function seedFile(
    workspacePath: string,
    parentFolderId: string | null = null,
  ): Promise<ProjectFileFingerprint> {
    const fileId = randomUUID();
    const name = workspacePath.split("/").at(-1) ?? workspacePath;
    const bytes = new TextEncoder().encode(`saved ${workspacePath}`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const storagePath = `tests/${fileId}`;
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status, storage_path, size_bytes, metadata)
       VALUES ($1, $2, $3, $4, 'file', 'text/plain', $5, 'active', $6, $7, $8::jsonb)`,
      [
        fileId,
        ids.project,
        parentFolderId,
        name,
        ids.user,
        storagePath,
        bytes.byteLength,
        JSON.stringify({ source_kind: "agent_write", task_id: ids.task, source_path: workspacePath }),
      ],
    );
    await pool.query(
      `WITH version AS (
         INSERT INTO project_file_versions (file_id, version_number, storage_path, size_bytes, checksum_sha256)
         VALUES ($1, 1, $2, $3, $4) RETURNING id
       )
       UPDATE project_files SET current_version_id = (SELECT id FROM version) WHERE id = $1`,
      [fileId, storagePath, bytes.byteLength, sha256],
    );
    return { fileId, name, sizeBytes: bytes.byteLength, sha256, currentVersion: 1 };
  }

  async function commitDelete(fingerprint: ProjectFileFingerprint): Promise<Response> {
    const prepared = await prepareProjectFileDeleteForAgent(pool, scope, fingerprint);
    const authorization = await authorizePreparedProjectFileMutation(pool, scope, "delete", prepared);
    const token = issueSandboxToken(SANDBOX_NAME, sessionId, RUNTIME_TOKEN_AUDIENCE_PROJECT_FILES_MUTATION, turnId);
    return handleProjectFilesProxy(
      new Request("https://worker.local/proxy/project-files", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          action: PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile,
          file_id: fingerprint.fileId,
          name: fingerprint.name,
          size_bytes: fingerprint.sizeBytes,
          sha256: fingerprint.sha256,
          current_version: fingerprint.currentVersion,
          operation_id: authorization.operationId,
          receipt: authorization.receipt,
        }),
      }),
      { pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } },
    );
  }

  const isDeleted = async (fileId: string) =>
    (
      await pool.query<{ deleted: boolean }>(
        `SELECT deleted_at IS NOT NULL AS deleted FROM project_files WHERE id = $1`,
        [fileId],
      )
    ).rows[0]?.deleted;

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'stale-delete', $2)`, [
      ids.team,
      `stale-delete-${ids.team}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'x', 'stale-delete')`, [
      ids.user,
      `stale-delete-${ids.user}@test.local`,
    ]);
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [ids.user, ids.team]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Stale delete', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, ids.team, `stale-delete-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Chat', $2, $3, $4)`, [
      ids.task,
      ids.team,
      ids.user,
      ids.project,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'running', $3)`,
      [sessionId, ids.task, `/tmp/${ids.project}`],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'user', 'message', jsonb_build_object('type', 'message', 'role', 'user', 'text', 'Tidy the files',
         'author', jsonb_build_object('id', $3::text, 'email', 'sender@test.local', 'name', 'Sender')))`,
      [turnId, sessionId, ids.user],
    );
    scope = {
      sessionId,
      taskId: ids.task,
      teamId: ids.team,
      projectId: ids.project,
      actorUserId: ids.user,
      actorUserRole: "user",
      actorTeamRole: "owner",
    };
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    configureDriveWriteThrough(null);
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM memberships WHERE team_id = $1`, [ids.team]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  test("a saved copy under an ignored path deletes in Files and leaves the Drive's rebuilt file alone", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const cache = await seedFile("site/.next/cache/0.pack");
    const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("somic.runtime.json", new TextEncoder().encode('{"ignore":[".next/"]}'));
    await seed.writeFile("site/.next/cache/0.pack", new TextEncoder().encode("rebuilt by the dev server"));
    await seed.release();

    const response = await commitDelete(cache);
    expect(response.status).toBe(200);
    expect(await isDeleted(cache.fileId)).toBe(true);
    expect(fake.fileBytes(ids.project, "site/.next/cache/0.pack")).toEqual(
      new TextEncoder().encode("rebuilt by the dev server"),
    );
  });

  test("a saved copy already gone from the Drive deletes in Files", async () => {
    configureProbedDriveWrite(() => false);
    const gone = await seedFile("video/__pycache__/build.pyc");
    const response = await commitDelete(gone);
    expect(response.status).toBe(200);
    expect(await isDeleted(gone.fileId)).toBe(true);
  });

  test("a file the project does not ignore and that changed on the Drive still refuses", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const page = await seedFile("pages/index.html");
    const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("pages/index.html", new TextEncoder().encode("edited after it was inspected"));
    await seed.release();

    const response = await commitDelete(page);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ reason: "stale_fingerprint" });
    expect(await isDeleted(page.fileId)).toBe(false);
    expect(fake.paths(ids.project)).toContain("pages/index.html");
  });

  test("after a folder rename in Files, the agent's delete of a file inside removes it from the Drive too", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const folderId = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, name, created_by) VALUES ($1, $2, 'drafts', $3)`, [
      folderId,
      ids.project,
      ids.user,
    ]);
    const note = await seedFile("drafts/note.txt", folderId);
    const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("drafts/note.txt", new TextEncoder().encode("saved drafts/note.txt"));
    await seed.release();

    const auth: AuthContext = {
      userId: ids.user,
      email: `stale-delete-${ids.user}@test.local`,
      name: "stale-delete",
      userRole: "user",
      sessionToken: "test",
      teamId: ids.team,
      teamName: "stale-delete",
      teamRole: "owner",
    };
    const renamed = await createFoldersRoutes(pool).updateFolder(
      new Request(`http://x/folders/${folderId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "final" }),
      }),
      auth,
    );
    expect(renamed.status).toBe(200);
    expect(fake.paths(ids.project)).toContain("final/note.txt");

    const response = await commitDelete(note);
    expect(response.status).toBe(200);
    expect(await isDeleted(note.fileId)).toBe(true);
    // Removed from the Drive as well, so the mirror cannot bring it back as a new row.
    expect(fake.paths(ids.project)).not.toContain("final/note.txt");
  });

  test("the commit refuses an `ignored` proof the host attests; only the Drive may prove it", async () => {
    configureProbedDriveWrite(() => false);
    const cache = await seedFile("site/.next/cache/host.pack");
    const prepared = await prepareProjectFileDeleteForAgent(pool, scope, cache);
    const authorization = await authorizePreparedProjectFileMutation(pool, scope, "delete", prepared);
    await expect(
      descriptorBoundSandboxBrokerProjectFileCommitter.commitDelete(pool, scope, cache, {
        authorization,
        filesystemProof: {
          kind: "workspace_deleted",
          workspacePath: "site/.next/cache/host.pack",
          sizeBytes: cache.sizeBytes ?? 0,
          sha256: cache.sha256 ?? "",
          afterState: "ignored",
          attestedBy: "host",
        },
      }),
    ).rejects.toBeInstanceOf(ProjectFileMutationAuthorizationError);
    expect(await isDeleted(cache.fileId)).toBe(false);
  });
});
