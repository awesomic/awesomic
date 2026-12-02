import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import {
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
} from "@/agent/workspace-deletion-contract.ts";
import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import { resolvePromptAttachments } from "@/api/lib/agent-message-attachments.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { runUploadChunkWorkerOnce } from "@/project-files/upload-chunk-worker.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";
import { createFilesRoutes } from "../files.ts";
import { createFileMutationHandlers } from "../files-mutation-handlers.ts";

const DB_AVAILABLE = await isDbReachable();

/**
 * Every team/project pair this file seeds, so teardown can prove it left the
 * shared test database exactly as it found it.
 */
const seededFixtures: Array<{ team: string; project: string }> = [];

describe.skipIf(!DB_AVAILABLE)("project-file workspace lifecycle against PostgreSQL", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    if (!DB_AVAILABLE || seededFixtures.length === 0) return;
    // Observe what per-test teardown actually left behind, before any fallback
    // cleanup here can repair it. Cleaning up first would hide exactly the
    // regression this guards against: a teardown that reports success while
    // deleting nothing. The fallback still runs in `finally`, so a broken
    // teardown fails this suite instead of leaking into the shared database.
    try {
      const residual = await pool.query<{
        teams: number;
        projects: number;
        files: number;
        folders: number;
        rollout_states: number;
      }>(
        `SELECT
           (SELECT count(*) FROM teams WHERE id = ANY($1::uuid[]))::int AS teams,
           (SELECT count(*) FROM projects WHERE team_id = ANY($1::uuid[]) OR id = ANY($2::uuid[]))::int AS projects,
           (SELECT count(*) FROM project_files WHERE project_id = ANY($2::uuid[]))::int AS files,
           (SELECT count(*) FROM project_folders WHERE project_id = ANY($2::uuid[]))::int AS folders,
           (SELECT count(*) FROM project_workspace_rollout_state WHERE project_id = ANY($2::uuid[]))::int
             AS rollout_states`,
        [seededFixtures.map((fixture) => fixture.team), seededFixtures.map((fixture) => fixture.project)],
      );
      expect(residual.rows[0]).toEqual({ teams: 0, projects: 0, files: 0, folders: 0, rollout_states: 0 });
    } finally {
      for (const fixture of seededFixtures) {
        await cleanupSeededFixture(pool, fixture);
      }
    }
  });

  test("delete wins over a late writer and restore survives the next complete scan", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "files-workspace-lifecycle-db-"));
    const ids = {
      team: randomUUID(),
      user: randomUUID(),
      project: randomUUID(),
      task: randomUUID(),
      session: randomUUID(),
      folder: randomUUID(),
      file: randomUUID(),
      version: randomUUID(),
    };
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const sourcePath = "pages/about.html";
    const durableBytes = Buffer.from("<h1>Durable about</h1>");
    const durableChecksum = createHash("sha256").update(durableBytes).digest("hex");
    const storagePath = `tests/${ids.file}/about.html`;
    const storage = new LifecycleStorage([[storagePath, durableBytes]]);

    try {
      await mkdir(join(workspaceRoot, "pages"), { recursive: true });
      await writeFile(join(workspaceRoot, sourcePath), durableBytes);
      await seedLifecycleRows(
        pool,
        ids,
        workspaceRoot,
        sourcePath,
        storagePath,
        durableBytes.byteLength,
        durableChecksum,
      );
      const handlers = createFileMutationHandlers({
        pool,
        artifactsRoot,
        storage,
        fileIdFromUrl: () => ids.file,
        loadFile: async () => ({ id: ids.file, project_id: ids.project }) as never,
      });
      const access = {
        projectId: ids.project,
        userId: ids.user,
        projectRole: "owner",
        externalTalent: null,
      } as ProjectAccessContext;

      const deletion = await handlers.deleteFile(
        new Request(`http://x/files/${ids.file}?recoverable_receipt=1`),
        access,
      );
      const receipt = (await deletion.json()) as { deleted_at: string };
      await expect(readFile(join(workspaceRoot, sourcePath), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(join(workspaceRoot, sourcePath), "<h1>late writer</h1>");
      const reconciled = await syncWorkspaceToProjectFiles(pool as never, {
        taskId: ids.task,
        sessionId: ids.session,
        cwdPath: workspaceRoot,
        sourceKind: "agent_write",
        storage,
      });
      expect(reconciled.skipped.deleted).toBe(1);
      await expect(readFile(join(workspaceRoot, sourcePath), "utf8")).rejects.toMatchObject({ code: "ENOENT" });

      await handlers.restoreFile(
        new Request(`http://x/files/${ids.file}/restore`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expected_deleted_at: receipt.deleted_at }),
        }),
        access,
      );
      expect(await readFile(join(workspaceRoot, sourcePath), "utf8")).toBe(durableBytes.toString("utf8"));

      const completeScan = await syncWorkspaceToProjectFiles(pool as never, {
        taskId: ids.task,
        sessionId: ids.session,
        cwdPath: workspaceRoot,
        sourceKind: "agent_write",
        storage,
      });
      const persisted = await pool.query<{ deleted_at: string | null; authority: string | null }>(
        `SELECT deleted_at, metadata ->> $2 AS authority FROM project_files WHERE id = $1`,
        [ids.file, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY],
      );

      expect(completeScan.skipped.deleted).toBeUndefined();
      expect(persisted.rows).toEqual([{ deleted_at: null, authority: null }]);
      expect(await readFile(join(workspaceRoot, sourcePath), "utf8")).toBe(durableBytes.toString("utf8"));
    } finally {
      // Nested so a teardown failure cannot skip the temp-directory removal —
      // the same skipped-cleanup shape this suite exists to catch.
      try {
        await cleanupSeededFixture(pool, ids);
      } finally {
        await rm(artifactsRoot, { recursive: true, force: true });
      }
    }
  });

  test("chat attachment projects exact bytes in shared mode while manual Files mutations stay fenced", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-shared-db-"));
    const ids = await seedUploadProject(pool, true);
    const storage = new LifecycleStorage([]);
    const routes = createFilesRoutes(pool, { artifactsRoot, storage });
    const ctx = uploadAuthContext(ids.team, ids.user);
    const bytes = Buffer.from("shared attachment bytes");

    try {
      const uploaded = await driveUpload(
        pool,
        storage,
        routes,
        ctx,
        ids.project,
        bytes,
        "image.png",
        "chat_attachment",
      );
      expect(uploaded.upload_status).toBe("pending");
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
        [
          ids.message,
          ids.session,
          JSON.stringify({
            type: "message",
            role: "user",
            text: "Use this attachment",
            attachments: [
              {
                type: "image",
                fileId: uploaded.id,
                name: uploaded.name,
                mimeType: "image/png",
                workspacePath: uploaded.name,
              },
            ],
          }),
        ],
      );
      const attachments = await resolvePromptAttachments(pool, {
        projectId: ids.project,
        artifactsRoot,
        storage,
        actorUserId: ids.user,
        binding: { sessionId: ids.session, messageId: ids.message },
        attachments: [{ type: "image", fileId: uploaded.id }],
      });
      expect(attachments).toHaveLength(1);
      const projected = await pool.query<{ name: string; upload_status: string }>(
        `SELECT name, upload_status FROM project_files WHERE id = $1`,
        [uploaded.id],
      );
      expect(projected.rows[0]?.upload_status).toBe("active");
      uploaded.name = projected.rows[0]?.name ?? uploaded.name;
      expect(await readFile(join(resolveProjectWorkspacePath(ids.project, artifactsRoot), uploaded.name))).toEqual(
        bytes,
      );

      await expect(
        routes.uploadInit(
          new Request("http://x/files/upload-init", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              project_id: ids.project,
              name: "manual.png",
              mime_type: "image/png",
              size_bytes: bytes.byteLength,
              idempotency_key: randomUUID(),
            }),
          }),
          ctx,
        ),
      ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE", statusCode: 409 });

      await expect(
        routes.updateFile(
          new Request(`http://x/files/${uploaded.id}`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ name: "renamed.png" }),
          }),
          ctx,
        ),
      ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE", statusCode: 409 });
      // The rename above is refused because it writes a path. The delete below
      // is admitted because it does not: it is the one Files mutation that
      // cannot drift from the workspace, so shared mode no longer blocks it.
      const beforeDelete = await pool.query<{ name: string; deleted_at: string | null }>(
        `SELECT name, deleted_at FROM project_files WHERE id = $1`,
        [uploaded.id],
      );
      expect(beforeDelete.rows).toEqual([{ name: uploaded.name, deleted_at: null }]);

      // `recoverable_receipt=1` is how the product asks for the undo token, so the
      // test takes the same route a client would.
      const deletion = await routes.deleteFile(
        new Request(`http://x/files/${uploaded.id}?recoverable_receipt=1`, { method: "DELETE" }),
        ctx,
      );
      expect(deletion.status).toBe(200);
      const receipt = (await deletion.json()) as { deleted_at: string };
      expect(typeof receipt.deleted_at).toBe("string");
      const afterDelete = await pool.query<{ name: string; deleted_at: string | null; authority: string | null }>(
        `SELECT name, deleted_at, metadata ->> 'workspace_delete_authority' AS authority
           FROM project_files WHERE id = $1`,
        [uploaded.id],
      );
      expect(afterDelete.rows[0]?.name).toBe(uploaded.name);
      expect(afterDelete.rows[0]?.deleted_at).not.toBeNull();
      // Stamped as the user's deletion, which is what stops the next workspace
      // scan from reviving the row.
      expect(afterDelete.rows[0]?.authority).toBe("user");

      // Undo writes to the same table under the same database fence, so it needs
      // the admission marker in its own transaction too. Without it the undo of a
      // delete that just succeeded is refused by the trigger.
      const restore = await routes.restoreFile(
        new Request(`http://x/files/${uploaded.id}/restore`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expected_deleted_at: receipt.deleted_at }),
        }),
        ctx,
      );
      expect(restore.status).toBe(200);
      const afterRestore = await pool.query<{ deleted_at: string | null; authority: string | null }>(
        `SELECT deleted_at, metadata ->> 'workspace_delete_authority' AS authority
           FROM project_files WHERE id = $1`,
        [uploaded.id],
      );
      expect(afterRestore.rows[0]?.deleted_at).toBeNull();
      expect(afterRestore.rows[0]?.authority).toBeNull();

      const expired = await stageUpload(routes, ctx, ids.project, bytes, "expired.png", "chat_attachment");
      const agingClient = await pool.connect();
      try {
        await agingClient.query("BEGIN");
        await agingClient.query(`SELECT set_config($1, 'on', true)`, ["somic.workspace_sync_projection"]);
        await agingClient.query(
          `UPDATE project_file_upload_sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE file_id = $1`,
          [expired.fileId],
        );
        await agingClient.query("COMMIT");
      } finally {
        agingClient.release();
      }
      const expiredCompletion = await completeUpload(pool, storage, routes, ctx, expired.fileId);
      expect(expiredCompletion.status).toBe(410);
      await expect(expiredCompletion.json()).resolves.toMatchObject({ error: "upload_expired" });
    } finally {
      // Nested so a teardown failure cannot skip the temp-directory removal —
      // the same skipped-cleanup shape this suite exists to catch.
      try {
        await cleanupSeededFixture(pool, ids);
      } finally {
        await rm(artifactsRoot, { recursive: true, force: true });
      }
    }
  });
});

/**
 * Drop a seeded fixture, rollout row first.
 *
 * `project_workspace_rollout_state` has to go before `teams`. The migration-196
 * fence refuses every unmarked `project_files`/`project_folders` mutation while a
 * rollout row for that project sits in `enabled`, and that includes the row
 * deletes PostgreSQL issues when `teams` cascades down through `projects`. Delete
 * the team first and the whole cascade aborts with
 * PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED, leaving the entire fixture behind
 * in the shared test database. The rollout table itself carries no trigger, so
 * removing that row clears the fence and the cascade completes.
 *
 * Both deletes are no-ops once the rows are gone, so a repeated call tolerates
 * "already deleted" while anything unexpected still throws.
 */
async function cleanupSeededFixture(pool: PgPool, ids: { team: string; project: string }): Promise<void> {
  await pool.query(
    `DELETE FROM project_file_upload_assembly_attempts WHERE session_id IN (SELECT id FROM project_file_upload_sessions WHERE project_id = $1)`,
    [ids.project],
  );
  await pool.query(
    `DELETE FROM project_file_upload_chunks WHERE session_id IN (SELECT id FROM project_file_upload_sessions WHERE project_id = $1)`,
    [ids.project],
  );
  await pool.query(`DELETE FROM project_file_upload_sessions WHERE project_id = $1`, [ids.project]);
  await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project]);
  await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
}
async function seedUploadProject(pool: PgPool, workspaceModelEnabled: boolean) {
  const ids = {
    team: randomUUID(),
    user: randomUUID(),
    project: randomUUID(),
    task: randomUUID(),
    session: randomUUID(),
    message: randomUUID(),
  };
  seededFixtures.push({ team: ids.team, project: ids.project });
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'attachment-upload', $2)`, [
    ids.team,
    `attachment-upload-${ids.team}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'attachment-upload', $3)`,
    [ids.user, `attachment-upload-${ids.user}@test.local`, ids.team],
  );
  await pool.query(
    `INSERT INTO projects (
       id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled
     ) VALUES ($1, $2, 'attachment-upload', $3, 'private', 'edit', $4, $5)`,
    [ids.project, ids.team, `attachment-upload-${ids.project}`, ids.user, workspaceModelEnabled],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id)
     VALUES ($1, 'attachment-upload', $2, $3, $4)`,
    [ids.task, ids.team, ids.user, ids.project],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', $3, 'queued')`,
    [ids.session, ids.task, resolveProjectWorkspacePath(ids.project)],
  );
  if (workspaceModelEnabled) {
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (
         project_id, operation_id, cohort_key, origin, state, quiesced_at, apply_started_at, applied_at, enabled_at
       ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
      [ids.project, randomUUID()],
    );
  }
  return ids;
}

function uploadAuthContext(teamId: string, userId: string): AuthContext {
  return {
    userId,
    email: "attachment-upload@test.local",
    name: "Attachment Upload",
    userRole: "user",
    sessionToken: "test-token",
    teamId,
    teamName: "Attachment Upload",
    teamRole: "owner",
  };
}

async function driveUpload(
  pool: PgPool,
  storage: StorageDriver,
  routes: ReturnType<typeof createFilesRoutes>,
  ctx: AuthContext,
  projectId: string,
  bytes: Buffer,
  name: string,
  purpose: "chat_attachment",
) {
  const staged = await stageUpload(routes, ctx, projectId, bytes, name, purpose);
  const completed = await completeUpload(pool, storage, routes, ctx, staged.fileId);
  expect(completed.status).toBe(200);
  return ((await completed.json()) as { file: { id: string; name: string; upload_status: string } }).file;
}

async function stageUpload(
  routes: ReturnType<typeof createFilesRoutes>,
  ctx: AuthContext,
  projectId: string,
  bytes: Buffer,
  name: string,
  purpose: "chat_attachment",
): Promise<{ fileId: string; checksum: string }> {
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const init = await routes.uploadInit(
    new Request("http://x/files/upload-init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project_id: projectId,
        name,
        mime_type: "image/png",
        size_bytes: bytes.byteLength,
        idempotency_key: randomUUID(),
        purpose,
      }),
    }),
    ctx,
  );
  expect(init.status).toBe(201);
  const initialized = (await init.json()) as { file_id: string };
  const requestBody = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
  const streamed = await routes.uploadChunk(
    new Request(`http://x/files/${initialized.file_id}/upload-chunks/0`, {
      method: "PUT",
      headers: {
        "content-length": String(bytes.byteLength),
        "x-upload-offset": "0",
        "x-chunk-sha256": checksum,
      },
      body: requestBody,
    }),
    ctx,
  );
  expect(streamed.status).toBe(200);
  return { fileId: initialized.file_id, checksum };
}

async function completeUpload(
  pool: PgPool,
  storage: StorageDriver,
  routes: ReturnType<typeof createFilesRoutes>,
  ctx: AuthContext,
  fileId: string,
): Promise<Response> {
  const queued = await routes.uploadChunkComplete(
    new Request(`http://x/files/${fileId}/upload-chunks/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    ctx,
  );
  if (queued.status !== 202) return queued;
  await runUploadChunkWorkerOnce(pool, storage);
  const status = await routes.uploadChunkStatus(new Request(`http://x/files/${fileId}/upload-chunks`), ctx);
  expect(await status.clone().json()).toMatchObject({ state: "ready", file: { id: fileId } });
  return status;
}

async function seedLifecycleRows(
  pool: PgPool,
  ids: {
    team: string;
    user: string;
    project: string;
    task: string;
    session: string;
    folder: string;
    file: string;
    version: string;
  },
  workspaceRoot: string,
  sourcePath: string,
  storagePath: string,
  sizeBytes: number,
  checksum: string,
): Promise<void> {
  seededFixtures.push({ team: ids.team, project: ids.project });
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'workspace-lifecycle', $2)`, [
    ids.team,
    `workspace-lifecycle-${ids.team}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'workspace-lifecycle', $3)`,
    [ids.user, `workspace-lifecycle-${ids.user}@test.local`, ids.team],
  );
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
     VALUES ($1, $2, 'workspace-lifecycle', $3, 'private', 'edit', $4)`,
    [ids.project, ids.team, `workspace-lifecycle-${ids.project}`, ids.user],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id)
     VALUES ($1, 'workspace-lifecycle', $2, $3, $4)`,
    [ids.task, ids.team, ids.user, ids.project],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', $3, 'idle')`,
    [ids.session, ids.task, workspaceRoot],
  );
  await pool.query(
    `INSERT INTO project_folders (id, project_id, name)
     VALUES ($1, $2, 'pages')`,
    [ids.folder, ids.project],
  );
  await pool.query(
    `INSERT INTO project_files (
       id, project_id, parent_folder_id, kind, name, mime_type, storage_path,
       size_bytes, upload_status, metadata
     )
     VALUES ($1, $2, $3, 'generated_artifact', 'about.html', 'text/html', $4, $5, 'active', $6::jsonb)`,
    [
      ids.file,
      ids.project,
      ids.folder,
      storagePath,
      sizeBytes,
      JSON.stringify({
        source_kind: "agent_write",
        task_id: ids.task,
        session_id: ids.session,
        source_path: sourcePath,
        [WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]: WORKSPACE_DELETE_AUTHORITY.workspaceScan,
      }),
    ],
  );
  await pool.query(
    `INSERT INTO project_file_versions (
       id, file_id, version_number, storage_path, size_bytes, checksum_sha256, change_note
     )
     VALUES ($1, $2, 1, $3, $4, $5, 'agent_write')`,
    [ids.version, ids.file, storagePath, sizeBytes, checksum],
  );
  await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [ids.file, ids.version]);
}

class LifecycleStorage implements StorageDriver {
  readonly kind = "local" as const;
  private readonly contents: Map<string, Uint8Array>;

  constructor(entries: Array<[string, Uint8Array]>) {
    this.contents = new Map(entries);
  }

  async put(key: string, stream: ReadableStream, _opts: PutOptions): Promise<PutResult> {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    this.contents.set(key, bytes);
    return { etag: createHash("sha256").update(bytes).digest("hex") };
  }

  async getStream(key: string, _range?: Range): Promise<ReadableStream> {
    const bytes = this.contents.get(key);
    if (!bytes) throw new Error(`missing lifecycle storage key: ${key}`);
    const body = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
    const stream = new Response(body).body;
    if (!stream) throw new Error(`missing lifecycle storage stream: ${key}`);
    return stream;
  }

  async head(key: string): Promise<HeadResult | null> {
    const bytes = this.contents.get(key);
    return bytes
      ? {
          size: bytes.byteLength,
          etag: createHash("sha256").update(bytes).digest("hex"),
          contentType: "text/html",
        }
      : null;
  }
  async delete(key: string): Promise<void> {
    this.contents.delete(key);
  }
  async copy(srcKey: string, dstKey: string): Promise<void> {
    const bytes = this.contents.get(srcKey);
    if (!bytes) throw new Error(`missing lifecycle storage key: ${srcKey}`);
    this.contents.set(dstKey, bytes.slice());
  }

  keys(): string[] {
    return [...this.contents.keys()];
  }

  getBytes(key: string): Buffer | null {
    const bytes = this.contents.get(key);
    return bytes ? Buffer.from(bytes) : null;
  }
}
