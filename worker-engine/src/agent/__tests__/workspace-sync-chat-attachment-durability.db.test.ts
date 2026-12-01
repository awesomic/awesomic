/**
 * #2209 — two different rows both look like "a chat attachment the workspace
 * scan cannot find", and telling them apart is the whole contract:
 *
 * - never projected (`upload_status` 'pending' or 'failed', no version row):
 *   durable projection never happened, nothing was lost, so the scan must skip
 *   it instead of throwing "User-uploaded workspace file has no verified
 *   durable version" — SOMIC-PROD-3F/3P.
 * - durably projected and since damaged (`upload_status` 'active'): a real
 *   user file with no durable version. `current_version_id` is
 *   `ON DELETE SET NULL`, so a lost `project_file_versions` row leaves exactly
 *   the NULL that used to be read as "still uploading". This must keep failing
 *   loudly (#1579) — silently skipping it is worse than the bug #2209 fixes.
 * - durably projected and intact: restored byte-for-byte, unchanged by #2209.
 *
 * The never-projected cases drive the real upload-init -> chunk upload ->
 * chunk-complete pipeline and the real `syncWorkspaceToProjectFiles` entry
 * point, so the fix is proven against the actual producer rather than a
 * description of it. The mocked suite in `workspace-sync-deletions.test.ts`
 * covers the same contract at the `restoreUnownedTouchedWorkspaceFiles` unit
 * boundary. Both files are resolved by the `workspace-upload-durability` suite
 * in `scripts/ci-test-suites.ts`, so CI runs them together and
 * `assert-suite-executed.ts` fails if either stops executing — the mocked file
 * lives under `src/agent/`, which the Worker suites lane excludes wholesale,
 * so without that manifest entry it would run in no lane at all.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "@/agent/chat-attachment-contract.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import { resolvePromptAttachments } from "@/api/lib/agent-message-attachments.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createFilesRoutes } from "@/api/routes/files.ts";
import { runUploadChunkWorkerOnce } from "@/project-files/upload-chunk-worker.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("chat-attachment durability decides skip vs restore vs throw (real postgres)", () => {
  let pool: PgPool;
  const cleanupTeamIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    // Upload sessions have no FK to projects, so a team delete orphans them and the
    // global upload worker in other files would claim them before their own work.
    await pool.query(
      `DELETE FROM project_file_upload_sessions
        WHERE project_id IN (SELECT id FROM projects WHERE team_id = ANY($1::uuid[]))`,
      [cleanupTeamIds],
    );
    for (const teamId of cleanupTeamIds) {
      await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => undefined);
    }
  });

  test("skips a pending upload awaiting turn pickup, then the real projection completes it", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-pending-"));
    const ids = await seedUploadProject(pool);
    cleanupTeamIds.push(ids.team);
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const storage = new MemoryStorage();
    const routes = createFilesRoutes(pool, { artifactsRoot, storage });
    const ctx = uploadAuthContext(ids.team, ids.user);
    const bytes = Buffer.from("awesomic-2025-new.webflow.zip contents");

    try {
      await mkdir(workspaceRoot, { recursive: true });

      // upload-init + chunk upload + chunk-complete — the real pipeline.
      // For a shared-workspace chat attachment, chunk-complete only stamps
      // chat_attachment_ready; it deliberately leaves upload_status='pending'
      // and current_version_id NULL until the owning turn is picked up.
      const staged = await stageUpload(
        routes,
        ctx,
        ids.project,
        bytes,
        "awesomic-2025-new.webflow.zip",
        "application/zip",
      );
      const completed = await completeUpload(pool, storage, routes, ctx, staged.fileId, staged.checksum);
      expect(completed.status).toBe(200);
      expect(await durabilityColumnsFor(pool, staged.fileId)).toEqual({
        upload_status: "pending",
        current_version_id: null,
      });

      // A complete-project scan (no touchedFiles) is the checkpoint-restore
      // shape — the row was never on disk, so it looks "missing".
      const result = await completeScan(pool, ids, workspaceRoot, storage);

      expect(result.skippedNeverProjectedUploadPaths).toEqual(["awesomic-2025-new.webflow.zip"]);
      expect(result.unownedDeletionPaths ?? []).not.toContain("awesomic-2025-new.webflow.zip");
      expect(result.restoredUnownedDeletionPaths ?? []).toEqual([]);
      await expect(readFile(join(workspaceRoot, "awesomic-2025-new.webflow.zip"))).rejects.toMatchObject({
        code: "ENOENT",
      });

      // Turn pickup projects the attachment: bytes land in the workspace and
      // the row becomes durable.
      const projectedName = await projectAttachment(pool, ids, artifactsRoot, storage, staged.fileId, {
        name: "awesomic-2025-new.webflow.zip",
      });
      expect(await readFile(join(workspaceRoot, projectedName))).toEqual(bytes);

      // A subsequent complete scan behaves normally: nothing skipped, the
      // file is simply seen present.
      const second = await completeScan(pool, ids, workspaceRoot, storage);
      expect(second.skippedNeverProjectedUploadPaths).toEqual([]);
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("keeps skipping an expired 'failed' upload that will never be projected", async () => {
    // Production's real population: 95 rows, 94 of them older than a day and
    // permanently abandoned. chunk-complete past the 2h TTL is the real
    // producer of that shape — the worker flips the row to 'failed' and the
    // status route reports 410. Every
    // later complete scan sees the same row, and must keep leaving it alone
    // rather than restoring it, tombstoning it, or throwing.
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-failed-"));
    const ids = await seedUploadProject(pool);
    cleanupTeamIds.push(ids.team);
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const storage = new MemoryStorage();
    const routes = createFilesRoutes(pool, { artifactsRoot, storage });
    const ctx = uploadAuthContext(ids.team, ids.user);
    const bytes = Buffer.from("screenshot bytes");

    try {
      await mkdir(workspaceRoot, { recursive: true });
      const staged = await stageUpload(routes, ctx, ids.project, bytes, "screenshot.png", "image/png");
      await withProjectionMarker(pool, async (client) => {
        await client.query(`UPDATE project_files SET created_at = NOW() - INTERVAL '2 days' WHERE id = $1`, [
          staged.fileId,
        ]);
        await client.query(
          `UPDATE project_file_upload_sessions SET expires_at = NOW() - INTERVAL '1 minute' WHERE file_id = $1`,
          [staged.fileId],
        );
      });
      const expired = await completeUpload(pool, storage, routes, ctx, staged.fileId, staged.checksum);
      expect(expired.status).toBe(410);
      expect(await durabilityColumnsFor(pool, staged.fileId)).toEqual({
        upload_status: "failed",
        current_version_id: null,
      });

      for (const _pass of [1, 2]) {
        const result = await completeScan(pool, ids, workspaceRoot, storage);
        expect(result.skippedNeverProjectedUploadPaths).toEqual(["screenshot.png"]);
        expect(result.restoredUnownedDeletionPaths ?? []).toEqual([]);
        expect(result.unownedDeletionPaths ?? []).not.toContain("screenshot.png");
      }
      await expect(readFile(join(workspaceRoot, "screenshot.png"))).rejects.toMatchObject({ code: "ENOENT" });
      // Untouched: not tombstoned, not promoted, still exactly as abandoned.
      const row = await pool.query<{ deleted_at: Date | null; upload_status: string }>(
        `SELECT deleted_at, upload_status FROM project_files WHERE id = $1`,
        [staged.fileId],
      );
      expect(row.rows[0]).toEqual({ deleted_at: null, upload_status: "failed" });
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("restores a durable chat attachment the agent deleted from the workspace", async () => {
    // The ordinary user-data path the skip branch must not swallow: a real
    // uploaded file, really projected, really deleted from the workspace,
    // comes back byte-for-byte from its checksum-verified durable version.
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-durable-restore-"));
    const ids = await seedUploadProject(pool);
    cleanupTeamIds.push(ids.team);
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const storage = new MemoryStorage();
    const routes = createFilesRoutes(pool, { artifactsRoot, storage });
    const ctx = uploadAuthContext(ids.team, ids.user);
    const bytes = Buffer.from("durable brand guidelines");

    try {
      await mkdir(workspaceRoot, { recursive: true });
      const staged = await stageUpload(routes, ctx, ids.project, bytes, "brand.pdf", "application/pdf");
      expect((await completeUpload(pool, storage, routes, ctx, staged.fileId, staged.checksum)).status).toBe(200);
      const projectedName = await projectAttachment(pool, ids, artifactsRoot, storage, staged.fileId, {
        name: "brand.pdf",
      });
      await rm(join(workspaceRoot, projectedName));

      const result = await completeScan(pool, ids, workspaceRoot, storage);

      expect(result.skippedNeverProjectedUploadPaths).toEqual([]);
      expect(result.restoredUnownedDeletionPaths ?? []).toEqual([projectedName]);
      expect(await readFile(join(workspaceRoot, projectedName))).toEqual(bytes);
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  // The turn-scoped sibling of the scan contract above. `deletedTouchedPaths`
  // reaches `softDeleteTouchedChatAttachmentFiles`, whose candidate query is
  // filtered to durable rows — so the same two shapes must part the same way
  // here: tombstone the real user file, never the upload that was never
  // projected.
  test("turn-scoped deletion tombstones a durable attachment but never a never-projected upload", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-touched-delete-"));
    const ids = await seedUploadProject(pool);
    cleanupTeamIds.push(ids.team);
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const storage = new MemoryStorage();
    const routes = createFilesRoutes(pool, { artifactsRoot, storage });
    const ctx = uploadAuthContext(ids.team, ids.user);

    try {
      await mkdir(workspaceRoot, { recursive: true });

      // Durable: staged, completed, and really projected by turn pickup.
      const durableBytes = Buffer.from("durable deck");
      const durable = await stageUpload(routes, ctx, ids.project, durableBytes, "deck.pdf", "application/pdf");
      expect((await completeUpload(pool, storage, routes, ctx, durable.fileId, durable.checksum)).status).toBe(200);
      const durableName = await projectAttachment(pool, ids, artifactsRoot, storage, durable.fileId, {
        name: "deck.pdf",
      });

      // Never projected: staged and completed, but no turn ever picked it up,
      // so it has no version row and never reached the workspace.
      const pendingBytes = Buffer.from("pending zip");
      const pending = await stageUpload(routes, ctx, ids.project, pendingBytes, "assets.zip", "application/zip");
      expect((await completeUpload(pool, storage, routes, ctx, pending.fileId, pending.checksum)).status).toBe(200);
      const pendingColumns = await durabilityColumnsFor(pool, pending.fileId);
      expect(pendingColumns.current_version_id).toBeNull();

      // The agent deletes the durable file; the pending one has no bytes on
      // disk to delete, but its canonical path rides in the same touched set.
      await rm(join(workspaceRoot, durableName));
      const pendingPath = "assets.zip";

      await syncWorkspaceToProjectFiles(pool, {
        taskId: ids.task,
        sessionId: ids.session,
        cwdPath: workspaceRoot,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [
          { path: durableName, deleted: true, kind: "file" },
          { path: pendingPath, deleted: true, kind: "file" },
        ],
      });

      const durableRow = await pool.query<{ deleted_at: string | null }>(
        `SELECT deleted_at FROM project_files WHERE id = $1`,
        [durable.fileId],
      );
      const pendingRow = await pool.query<{ deleted_at: string | null }>(
        `SELECT deleted_at FROM project_files WHERE id = $1`,
        [pending.fileId],
      );

      expect(durableRow.rows[0]?.deleted_at).not.toBeNull();
      expect(pendingRow.rows[0]?.deleted_at).toBeNull();
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("still throws for a durable chat attachment whose project_file_versions row was deleted", async () => {
    // The silent-loss shape the skip must never cover: the attachment WAS
    // projected and durable, then its version row disappeared. Because
    // project_files.current_version_id is ON DELETE SET NULL, the row now
    // reads active + NULL version — identical in that one column to a
    // never-projected upload, and a genuinely durable-less user file.
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-version-deleted-"));
    const ids = await seedUploadProject(pool);
    cleanupTeamIds.push(ids.team);
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const storage = new MemoryStorage();
    const routes = createFilesRoutes(pool, { artifactsRoot, storage });
    const ctx = uploadAuthContext(ids.team, ids.user);
    const bytes = Buffer.from("irreplaceable user upload");

    try {
      await mkdir(workspaceRoot, { recursive: true });
      const staged = await stageUpload(routes, ctx, ids.project, bytes, "contract.pdf", "application/pdf");
      expect((await completeUpload(pool, storage, routes, ctx, staged.fileId, staged.checksum)).status).toBe(200);
      const projectedName = await projectAttachment(pool, ids, artifactsRoot, storage, staged.fileId, {
        name: "contract.pdf",
      });
      await rm(join(workspaceRoot, projectedName));
      // The FK is ON DELETE SET NULL, so this is the production shape: the
      // version row goes and project_files.current_version_id silently becomes
      // NULL while upload_status stays 'active'.
      await withProjectionMarker(pool, async (client) => {
        await client.query(`DELETE FROM project_file_versions WHERE file_id = $1`, [staged.fileId]);
      });
      expect(await durabilityColumnsFor(pool, staged.fileId)).toEqual({
        upload_status: "active",
        current_version_id: null,
      });

      await expect(completeScan(pool, ids, workspaceRoot, storage)).rejects.toThrow(
        `User-uploaded workspace file has no verified durable version: ${projectedName}`,
      );
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("still throws for an active chat attachment whose durable version is corrupt", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "chat-attachment-corrupt-version-"));
    const ids = await seedUploadProject(pool);
    cleanupTeamIds.push(ids.team);
    const workspaceRoot = resolveProjectWorkspacePath(ids.project, artifactsRoot);
    const storage = new MemoryStorage();
    const fileId = randomUUID();
    const versionId = randomUUID();
    const storagePath = `tests/${fileId}/corrupt.png`;

    try {
      await mkdir(workspaceRoot, { recursive: true });
      // An active row whose joined version row exists but is corrupt (NULL
      // checksum — storage_path/size_bytes are NOT NULL in the schema, so a
      // NULL checksum is the reachable corrupt shape). Seeded directly under
      // the same transaction-local projection marker production writes
      // carry, past migration 196's rollout-mutation fence.
      await withProjectionMarker(pool, async (client) => {
        await client.query(
          `INSERT INTO project_files (
             id, project_id, kind, name, mime_type, storage_path, size_bytes,
             upload_status, purpose, uploaded_by, metadata
           ) VALUES ($1, $2, 'file', 'corrupt.png', 'image/png', $3, $4, 'active', $6, $5,
                     jsonb_build_object('source_path', 'corrupt.png'))`,
          [fileId, ids.project, storagePath, 9, ids.user, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
        );
        await client.query(
          `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
           VALUES ($1, $2, 1, $3, $4, NULL)`,
          [versionId, fileId, storagePath, 9],
        );
        await client.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);
      });

      await expect(completeScan(pool, ids, workspaceRoot, storage)).rejects.toThrow(
        "User-uploaded workspace file has no verified durable version: corrupt.png",
      );
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });
});

async function seedUploadProject(pool: PgPool) {
  const ids = {
    team: randomUUID(),
    user: randomUUID(),
    project: randomUUID(),
    task: randomUUID(),
    session: randomUUID(),
  };
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'pending-upload-durability', $2)`, [
    ids.team,
    `pending-upload-durability-${ids.team}`,
  ]);
  await pool.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'pending-upload-durability', $3)`,
    [ids.user, `pending-upload-durability-${ids.user}@test.local`, ids.team],
  );
  await pool.query(
    `INSERT INTO projects (
       id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled
     ) VALUES ($1, $2, 'pending-upload-durability', $3, 'private', 'edit', $4, TRUE)`,
    [ids.project, ids.team, `pending-upload-durability-${ids.project}`, ids.user],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id)
     VALUES ($1, 'pending-upload-durability', $2, $3, $4)`,
    [ids.task, ids.team, ids.user, ids.project],
  );
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', $3, 'queued')`,
    [ids.session, ids.task, resolveProjectWorkspacePath(ids.project)],
  );
  await pool.query(
    `INSERT INTO project_workspace_rollout_state (
       project_id, operation_id, cohort_key, origin, state, quiesced_at, apply_started_at, applied_at, enabled_at
     ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
    [ids.project, randomUUID()],
  );
  return ids;
}

function uploadAuthContext(teamId: string, userId: string): AuthContext {
  return {
    userId,
    email: "pending-upload-durability@test.local",
    name: "Pending Upload Durability",
    userRole: "user",
    sessionToken: "test-token",
    teamId,
    teamName: "Pending Upload Durability",
    teamRole: "owner",
  };
}

async function stageUpload(
  routes: ReturnType<typeof createFilesRoutes>,
  ctx: AuthContext,
  projectId: string,
  fileBytes: Buffer,
  name: string,
  mimeType: string,
): Promise<{ fileId: string; checksum: string }> {
  const checksum = createHash("sha256").update(fileBytes).digest("hex");
  const init = await routes.uploadInit(
    new Request("http://x/files/upload-init", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        project_id: projectId,
        name,
        mime_type: mimeType,
        size_bytes: fileBytes.byteLength,
        idempotency_key: randomUUID(),
        purpose: CHAT_ATTACHMENT_UPLOAD_PURPOSE,
      }),
    }),
    ctx,
  );
  expect(init.status).toBe(201);
  const initialized = (await init.json()) as { file_id: string };
  const requestBody = fileBytes.buffer.slice(
    fileBytes.byteOffset,
    fileBytes.byteOffset + fileBytes.byteLength,
  ) as ArrayBuffer;
  const streamed = await routes.uploadChunk(
    new Request(`http://x/files/${initialized.file_id}/upload-chunks/0`, {
      method: "PUT",
      headers: {
        "content-length": String(fileBytes.byteLength),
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
  checksum: string,
): Promise<Response> {
  void checksum;
  const queued = await routes.uploadChunkComplete(
    new Request(`http://x/files/${fileId}/upload-chunks/complete`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
    ctx,
  );
  const originalStatus = queued.status;
  let latest = queued;
  // The worker claims one queued/cleanup item per pass; allow ample bounded
  // drain for unrelated sequential fixtures without duplicating claim SQL.
  const terminalStates = ["ready", "failed", "cancelled", "expired"] as const;
  let terminalState: (typeof terminalStates)[number] | undefined;
  for (let attempt = 0; attempt < 32; attempt += 1) {
    await runUploadChunkWorkerOnce(pool, storage);
    latest = await routes.uploadChunkStatus(new Request(`http://x/files/${fileId}/upload-chunks`), ctx);
    const body = (await latest
      .clone()
      .json()
      .catch(() => ({}))) as { state?: string };
    if (terminalStates.includes(body.state as (typeof terminalStates)[number])) {
      terminalState = body.state as (typeof terminalStates)[number];
      break;
    }
  }
  if (!terminalState) {
    throw new Error(`upload ${fileId} did not reach a terminal state after 32 worker passes`);
  }
  if (originalStatus === 410) return queued;
  return latest;
}

type SeededUploadProject = Awaited<ReturnType<typeof seedUploadProject>>;

/**
 * Runs seed statements under the same transaction-local projection marker
 * production's own workspace-sync transactions carry. Migration 196 fences
 * `project_files` mutations on a rollout-enabled project, so a test that
 * back-dates a row, seeds one directly, or deletes a version row has to arrive
 * the same way.
 */
async function withProjectionMarker(pool: PgPool, fn: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config($1, 'on', true)`, ["somic.workspace_sync_projection"]);
    await fn(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The two columns that decide a chat attachment's durability. */
async function durabilityColumnsFor(
  pool: PgPool,
  fileId: string,
): Promise<{ upload_status: string; current_version_id: string | null }> {
  const row = await pool.query<{ upload_status: string; current_version_id: string | null }>(
    `SELECT upload_status, current_version_id FROM project_files WHERE id = $1`,
    [fileId],
  );
  const found = row.rows[0];
  if (!found) throw new Error(`no project_files row for ${fileId}`);
  return found;
}

/**
 * A complete-project scan — no `touchedFiles`, so every project file the
 * workspace does not contain looks deleted. This is the checkpoint-restore /
 * auto-publish-repair shape the whole contract is about.
 */
async function completeScan(pool: PgPool, ids: SeededUploadProject, workspaceRoot: string, storage: StorageDriver) {
  return syncWorkspaceToProjectFiles(pool, {
    taskId: ids.task,
    sessionId: ids.session,
    cwdPath: workspaceRoot,
    sourceKind: "agent_write",
    storage,
  });
}

/**
 * Turn pickup: binds the staged attachment to a real user message and runs the
 * real projection, so the row becomes durable exactly the way production makes
 * it durable. Returns the canonical projected name.
 */
async function projectAttachment(
  pool: PgPool,
  ids: SeededUploadProject,
  artifactsRoot: string,
  storage: StorageDriver,
  fileId: string,
  input: { name: string },
): Promise<string> {
  const messageId = randomUUID();
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
     VALUES ($1, $2, 1, 'user', 'message', $3::jsonb)`,
    [
      messageId,
      ids.session,
      JSON.stringify({
        type: "message",
        role: "user",
        text: "here's the file",
        attachments: [{ type: "file", fileId, name: input.name }],
      }),
    ],
  );
  await resolvePromptAttachments(pool, {
    projectId: ids.project,
    artifactsRoot,
    storage,
    actorUserId: ids.user,
    binding: { sessionId: ids.session, messageId },
    attachments: [{ type: "file", fileId }],
  });
  const projected = await pool.query<{ name: string; upload_status: string; current_version_id: string | null }>(
    `SELECT name, upload_status, current_version_id FROM project_files WHERE id = $1`,
    [fileId],
  );
  const row = projected.rows[0];
  if (!row) throw new Error(`no project_files row for ${fileId}`);
  expect(row.upload_status).toBe("active");
  expect(row.current_version_id).not.toBeNull();
  return row.name;
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  private readonly files = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async put(key: string, stream: ReadableStream<Uint8Array>, opts: PutOptions): Promise<PutResult> {
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const etag = createHash("sha256").update(bytes).digest("hex");
    this.files.set(key, { bytes, contentType: opts.contentType });
    return { etag };
  }

  async getStream(key: string, _range?: Range): Promise<ReadableStream<Uint8Array>> {
    const entry = this.files.get(key);
    if (!entry) throw new Error(`missing storage key: ${key}`);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(entry.bytes);
        controller.close();
      },
    });
  }

  async head(key: string): Promise<HeadResult | null> {
    const entry = this.files.get(key);
    if (!entry) return null;
    return {
      size: entry.bytes.byteLength,
      etag: createHash("sha256").update(entry.bytes).digest("hex"),
      contentType: entry.contentType,
    };
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }

  async copy(srcKey: string, dstKey: string): Promise<void> {
    const entry = this.files.get(srcKey);
    if (!entry) throw new Error(`missing storage key: ${srcKey}`);
    this.files.set(dstKey, entry);
  }
}
