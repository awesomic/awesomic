import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { deleteUnreferencedAccountStorage } from "@/account-deletion/storage-cleanup.ts";
import {
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
} from "@/agent/chat-attachment-contract.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { createFilesRoutes } from "@/api/routes/files.ts";
import {
  withProjectWorkspaceChatAttachmentLease,
  withProjectWorkspaceMutationLease,
} from "@/api/routes/workspace-rollout-mutation-fence.ts";
import { loadProjectsConfig } from "@/config/projects-config.ts";
import {
  clearOwedDriveRows,
  createDriveMirrorFilesStore,
  listOlderVersionDigests,
  listOwedDriveRows,
} from "@/project-files/drive-mirror-files-store.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { refreshFilesMirror } from "@/queue/turn-workspace-export.ts";
import { copyOwedFilesToDrive } from "@/sandbox/drive-mirror-bootstrap.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { pruneTerminalUploadManifests, runUploadChunkWorkerOnce } from "../upload-chunk-worker.ts";
import {
  createUploadChunkHandlers,
  createUploadSession,
  queueUploadCleanupForFile,
  reserveUploadQuota,
  UPLOAD_SESSION_IDLE_MS,
  UPLOAD_SESSION_TTL_MS,
} from "../upload-chunks.ts";
import { configureProbedDriveWrite } from "./drive-write-probe.ts";

const DB_AVAILABLE = await isDbReachable();

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  readonly objects = new Map<string, Uint8Array>();
  async put(key: string, stream: ReadableStream, opts: { sizeBytes: number }) {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    if (bytes.byteLength > opts.sizeBytes) throw new Error("upload exceeds declared size_bytes");
    this.objects.set(key, bytes);
    return { etag: createHash("sha256").update(bytes).digest("hex") };
  }
  async getStream(key: string) {
    const bytes = this.objects.get(key);
    if (!bytes) throw new Error("missing object");
    const body = new Response(bytes.slice().buffer).body;
    if (!body) throw new Error("missing object stream");
    return body;
  }
  async head(key: string) {
    const bytes = this.objects.get(key);
    return bytes
      ? {
          size: bytes.byteLength,
          etag: createHash("sha256").update(bytes).digest("hex"),
          contentType: "text/plain",
        }
      : null;
  }
  async delete(key: string) {
    this.objects.delete(key);
  }
  async copy(src: string, dst: string) {
    const bytes = this.objects.get(src);
    if (!bytes) throw new Error("missing source object");
    this.objects.set(dst, bytes);
  }
}

class BlockingCandidateStorage extends MemoryStorage {
  candidateStarted!: Promise<void>;
  private signalCandidateStarted!: () => void;
  private releaseCandidateWrite!: () => void;
  private readonly candidateGate: Promise<void>;

  constructor() {
    super();
    this.candidateStarted = new Promise((resolve) => (this.signalCandidateStarted = resolve));
    this.candidateGate = new Promise((resolve) => (this.releaseCandidateWrite = resolve));
  }

  releaseCandidate() {
    this.releaseCandidateWrite();
  }

  override async put(key: string, stream: ReadableStream, opts: { sizeBytes: number }) {
    if (key.startsWith("upload-candidates/")) {
      this.signalCandidateStarted();
      await this.candidateGate;
    }
    return super.put(key, stream, opts);
  }
}

class BlockingStagingStorage extends MemoryStorage {
  stagingStarted!: Promise<void>;
  private signalStagingStarted!: () => void;
  private releaseStagingWrite!: () => void;
  private readonly stagingGate: Promise<void>;

  constructor() {
    super();
    this.stagingStarted = new Promise((resolve) => (this.signalStagingStarted = resolve));
    this.stagingGate = new Promise((resolve) => (this.releaseStagingWrite = resolve));
  }

  releaseStaging() {
    this.releaseStagingWrite();
  }

  override async put(key: string, stream: ReadableStream, opts: { sizeBytes: number }) {
    if (key.startsWith("upload-staging/")) {
      this.signalStagingStarted();
      await this.stagingGate;
    }
    return super.put(key, stream, opts);
  }
}

describe.skipIf(!DB_AVAILABLE)("chunk upload protocol (real postgres)", () => {
  let pool: PgPool;
  let userId: string;
  let otherUserId: string;
  let teamId: string;
  let projectId: string;
  const fileIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
    const users = await pool.query<{ id: string }>(
      `INSERT INTO users(email,password_hash) VALUES
       ('chunk-owner-'||gen_random_uuid()||'@test.local','hash'),
       ('chunk-other-'||gen_random_uuid()||'@test.local','hash') RETURNING id`,
    );
    const owner = users.rows[0];
    const other = users.rows[1];
    if (!owner || !other) throw new Error("user inserts returned no rows");
    userId = owner.id;
    otherUserId = other.id;
    const team = (
      await pool.query<{ id: string }>(
        `INSERT INTO teams(name,slug) VALUES('chunk-test','chunk-'||gen_random_uuid()) RETURNING id`,
      )
    ).rows[0];
    if (!team) throw new Error("team insert returned no row");
    teamId = team.id;
    const project = (
      await pool.query<{ id: string }>(
        `INSERT INTO projects(team_id,name,slug,kind,status,created_by,workspace_model_enabled)
       VALUES($1,'chunk-test','chunk-'||gen_random_uuid(),'standard','active',$2,false) RETURNING id`,
        [teamId, userId],
      )
    ).rows[0];
    if (!project) throw new Error("project insert returned no row");
    projectId = project.id;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id=$1`, [projectId]);
    await pool.query(
      `DELETE FROM project_file_upload_assembly_attempts WHERE session_id IN (SELECT id FROM project_file_upload_sessions WHERE project_id=$1)`,
      [projectId],
    );
    await pool.query(
      `DELETE FROM project_file_upload_chunks WHERE session_id IN (SELECT id FROM project_file_upload_sessions WHERE project_id=$1)`,
      [projectId],
    );
    await pool.query(`DELETE FROM project_file_upload_sessions WHERE project_id=$1`, [projectId]);
    await pool.query(`DELETE FROM project_files WHERE project_id=$1`, [projectId]);
    await pool.query(`DELETE FROM project_folders WHERE project_id=$1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id=$1`, [projectId]);
    await pool.query(`DELETE FROM teams WHERE id=$1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id=ANY($1::uuid[])`, [[userId, otherUserId]]);
  });

  afterEach(async () => {
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id=$1`, [projectId]);
    await pool.query(`UPDATE projects SET status='active', workspace_model_enabled=false WHERE id=$1`, [projectId]);
  });

  const context = (actor = userId): ProjectAccessContext => ({
    userId: actor,
    email: "test@example.com",
    name: "Test",
    userRole: "member",
    sessionToken: "test",
    teamId,
    teamName: "Test",
    teamRole: "owner",
    projectId,
    projectTeamId: teamId,
    projectRole: "owner",
    projectVisibility: "private",
    projectDefaultAccess: "view",
    marketplaceTalentOnly: false,
  });

  test("fences ownership, replays exact chunks, assembles once, and cleans staging", async () => {
    const fileId = randomUUID();
    fileIds.push(fileId);
    const bytes = new TextEncoder().encode("hello");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by) VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, {
      fileId,
      projectId,
      uploaderId: userId,
      declaredSizeBytes: bytes.length,
    });
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage, async (id) => ({
      id,
    }));
    const digest = createHash("sha256").update(bytes).digest("hex");
    const request = () =>
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      });
    expect((await handlers.putChunk(request(), context())).status).toBe(200);
    expect((await handlers.putChunk(request(), context())).status).toBe(200);
    expect((await handlers.putChunk(request(), context(otherUserId))).status).toBe(404);
    expect(
      (await handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context(otherUserId))).status,
    ).toBe(404);
    expect(
      (
        await handlers.complete(
          new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
          context(otherUserId),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await handlers.cancel(
          new Request(`http://local/files/${fileId}/upload-chunks`, { method: "DELETE" }),
          context(otherUserId),
        )
      ).status,
    ).toBe(404);
    const altered = new Request(`http://local/files/${fileId}/upload-chunks/0`, {
      method: "PUT",
      headers: {
        "x-upload-offset": "0",
        "x-chunk-sha256": "b".repeat(64),
        "content-length": String(bytes.length),
      },
      body: bytes,
    });
    expect((await handlers.putChunk(altered, context())).status).toBe(409);
    expect(
      (
        await handlers.complete(
          new Request(`http://local/files/${fileId}/upload-chunks/complete`, {
            method: "POST",
            body: "{}",
          }),
          context(),
        )
      ).status,
    ).toBe(202);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const session = await pool.query<{ id: string }>(`SELECT id FROM project_file_upload_sessions WHERE file_id=$1`, [
      fileId,
    ]);
    const sessionId = session.rows[0]?.id;
    if (!sessionId) throw new Error("upload session is missing");
    const staleCandidate = `upload-candidates/${sessionId}/${randomUUID()}`;
    const staleBytes = new TextEncoder().encode("stale-candidate");
    const staleDigest = createHash("sha256").update(staleBytes).digest("hex");
    storage.objects.set(staleCandidate, staleBytes);
    await pool.query(
      `INSERT INTO project_file_upload_assembly_attempts
         (session_id,fence_token,candidate_key,state,size_bytes,checksum_sha256)
       VALUES($1,$2,$3,'stored',$4,$5)`,
      [sessionId, randomUUID(), staleCandidate, staleBytes.length, staleDigest],
    );
    const ready = await handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context());
    expect(await ready.json()).toMatchObject({
      state: "ready",
      acknowledged_bytes: bytes.length,
      file: { id: fileId },
    });
    expect(
      (
        await handlers.cancel(
          new Request(`http://local/files/${fileId}/upload-chunks`, {
            method: "DELETE",
          }),
          context(),
        )
      ).status,
    ).toBe(409);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.has(staleCandidate)).toBe(false);
    expect(
      (await pool.query(`SELECT 1 FROM project_file_upload_chunks WHERE session_id=$1`, [sessionId])).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          `SELECT 1 FROM project_file_upload_assembly_attempts WHERE session_id=$1 AND state<>'activated'`,
          [sessionId],
        )
      ).rowCount,
    ).toBe(0);
    const durable = await pool.query<{
      upload_status: string;
      versions: number;
      checksum: string;
      terminal_error: string | null;
    }>(
      `SELECT f.upload_status,(SELECT COUNT(*)::int FROM project_file_versions v WHERE v.file_id=f.id) AS versions,
              (SELECT checksum_sha256 FROM project_file_versions v WHERE v.file_id=f.id LIMIT 1) AS checksum,
              (SELECT error_code FROM project_file_upload_sessions s WHERE s.file_id=f.id) AS terminal_error
         FROM project_files f WHERE f.id=$1`,
      [fileId],
    );
    expect(durable.rows[0]).toMatchObject({
      upload_status: "active",
      versions: 1,
      checksum: digest,
      terminal_error: null,
    });
    expect([...storage.objects.values()].map((value) => new TextDecoder().decode(value))).toEqual(["hello"]);
    await queueUploadCleanupForFile(pool, fileId, "file_deleted");
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(false);
    expect([...storage.objects.values()].map((value) => new TextDecoder().decode(value))).toEqual(["hello"]);
  });

  test("cancellation invalidates the session and removes its exact staged object", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("cancel");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, {
      fileId,
      projectId,
      uploaderId: userId,
      declaredSizeBytes: bytes.length,
    });
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const upload = new Request(`http://local/files/${fileId}/upload-chunks/0`, {
      method: "PUT",
      headers: {
        "x-upload-offset": "0",
        "x-chunk-sha256": digest,
        "content-length": String(bytes.length),
      },
      body: bytes,
    });
    expect((await handlers.putChunk(upload, context())).status).toBe(200);
    expect(
      (
        await handlers.cancel(
          new Request(`http://local/files/${fileId}/upload-chunks`, {
            method: "DELETE",
          }),
          context(),
        )
      ).status,
    ).toBe(202);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const status = await handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context());
    expect(await status.json()).toMatchObject({
      state: "cancelled",
      retryable: false,
    });
    expect(storage.objects.size).toBe(0);
    expect(
      (await pool.query<{ upload_status: string }>(`SELECT upload_status FROM project_files WHERE id=$1`, [fileId]))
        .rows[0]?.upload_status,
    ).toBe("failed");
  });

  test("expired PUT and status are terminal and cleanup removes the pending file candidate", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("expired");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    await pool.query(`UPDATE project_file_upload_sessions SET expires_at=now()-interval '1 second' WHERE file_id=$1`, [
      fileId,
    ]);
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const put = await handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    expect(put.status).toBe(410);
    const status = await handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context());
    expect(await status.json()).toMatchObject({ state: "cancelling", retryable: false, error_code: "upload_expired" });
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const terminal = await handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context());
    expect(await terminal.json()).toMatchObject({ state: "expired", retryable: false, error_code: "upload_expired" });
  });

  test("an upload that stops sending chunks expires after the idle window, not two hours later", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("abandoned");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    const session = await createUploadSession(pool, {
      fileId,
      projectId,
      uploaderId: userId,
      declaredSizeBytes: bytes.length,
    });
    const windowMs = (row: { expires_at: Date | string; created_at?: Date | string }) =>
      new Date(row.expires_at).getTime() - Date.now();
    expect(windowMs(session)).toBeLessThanOrEqual(UPLOAD_SESSION_IDLE_MS);
    expect(windowMs(session)).toBeGreaterThan(UPLOAD_SESSION_IDLE_MS - 60_000);
    // A chunk an hour into a live upload slides the window, never past two hours from the start.
    await pool.query(
      `UPDATE project_file_upload_sessions SET created_at=now()-interval '115 minutes' WHERE file_id=$1`,
      [fileId],
    );
    const handlers = createUploadChunkHandlers(pool, new MemoryStorage());
    const put = await handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": createHash("sha256").update(bytes).digest("hex"),
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    expect(put.status).toBe(200);
    const slid = await pool.query<{ expires_at: Date }>(
      `SELECT expires_at FROM project_file_upload_sessions WHERE file_id=$1`,
      [fileId],
    );
    const left = windowMs(slid.rows[0] as { expires_at: Date });
    expect(left).toBeLessThanOrEqual(UPLOAD_SESSION_TTL_MS - 115 * 60_000);
    expect(left).toBeGreaterThan(0);
    // The browser stops (a closed tab, a killed worker): the existing expiry cleanup fails the pending row.
    await pool.query(`UPDATE project_file_upload_sessions SET expires_at=now()-interval '1 second' WHERE file_id=$1`, [
      fileId,
    ]);
    await pool.query(`UPDATE project_file_upload_chunks SET lease_until=NULL WHERE session_id=$1`, [session.id]);
    const storage = new MemoryStorage();
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const row = await pool.query<{ upload_status: string }>(`SELECT upload_status FROM project_files WHERE id=$1`, [
      fileId,
    ]);
    expect(row.rows[0]?.upload_status).toBe("failed");
  });

  test("same-size staged corruption fails before activation", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("correct");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    expect(
      (
        await handlers.putChunk(
          new Request(`http://local/files/${fileId}/upload-chunks/0`, {
            method: "PUT",
            headers: {
              "x-upload-offset": "0",
              "x-chunk-sha256": digest,
              "content-length": String(bytes.length),
            },
            body: bytes,
          }),
          context(),
        )
      ).status,
    ).toBe(200);
    const staged = [...storage.objects.keys()][0];
    if (!staged) throw new Error("staged chunk missing");
    storage.objects.set(staged, new TextEncoder().encode("corrupt"));
    expect(
      (
        await handlers.complete(
          new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
          context(),
        )
      ).status,
    ).toBe(202);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const result = await pool.query<{ state: string; upload_status: string }>(
      `SELECT s.state,f.upload_status FROM project_file_upload_sessions s JOIN project_files f ON f.id=s.file_id WHERE s.file_id=$1`,
      [fileId],
    );
    expect(result.rows[0]).toMatchObject({ state: "failed", upload_status: "failed" });
    expect(storage.objects.size).toBe(0);
  });

  test("cleanup does not steal a live manifest lock and remains retryable", async () => {
    const fileId = randomUUID();
    const sessionId = randomUUID();
    const token = randomUUID();
    const stagingKey = `upload-staging/${sessionId}/0-${token}`;
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',1,$4,'pending',$5)`,
      [fileId, projectId, `${fileId}.txt`, `unused/${fileId}`, userId],
    );
    await pool.query(
      `INSERT INTO project_file_upload_sessions(id,file_id,project_id,uploader_id,declared_size_bytes,state,error_code)
       VALUES($1,$2,$3,$4,1,'cleanup_queued','file_deleted')`,
      [sessionId, fileId, projectId, userId],
    );
    await pool.query(
      `INSERT INTO project_file_upload_chunks(session_id,chunk_index,offset_bytes,size_bytes,checksum_sha256,staging_key,reservation_token,state,stored_at)
       VALUES($1,0,0,1,$2,$3,$4,'stored',now())`,
      [sessionId, createHash("sha256").update("x").digest("hex"), stagingKey, token],
    );
    const storage = new MemoryStorage();
    storage.objects.set(stagingKey, new TextEncoder().encode("x"));
    const writer = await pool.connect();
    try {
      await writer.query(`SELECT pg_advisory_lock(hashtextextended($1,0))`, [stagingKey]);
      expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
      expect(storage.objects.has(stagingKey)).toBe(true);
      expect(
        (await pool.query<{ state: string }>(`SELECT state FROM project_file_upload_sessions WHERE id=$1`, [sessionId]))
          .rows[0]?.state,
      ).toBe("cleanup_queued");
      await writer.query(`SELECT pg_advisory_unlock(hashtextextended($1,0))`, [stagingKey]);
    } finally {
      writer.release();
    }
    await pool.query(`UPDATE project_file_upload_sessions SET lease_until=now()-interval '1 second' WHERE id=$1`, [
      sessionId,
    ]);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.has(stagingKey)).toBe(false);
  });

  test("stale chunk writer after lease expiry cannot publish after cleanup", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("stale-chunk");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    const storage = new BlockingStagingStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const put = handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    await storage.stagingStarted;
    await queueUploadCleanupForFile(pool, fileId, "file_deleted");
    await pool.query(
      `UPDATE project_file_upload_chunks SET lease_until=now()-interval '1 second'
        WHERE session_id=(SELECT id FROM project_file_upload_sessions WHERE file_id=$1)`,
      [fileId],
    );
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    storage.releaseStaging();
    expect((await put).status).toBe(409);
    expect(storage.objects.size).toBe(0);
    await pool.query(`UPDATE project_file_upload_sessions SET lease_until=now()-interval '1 second' WHERE file_id=$1`, [
      fileId,
    ]);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const result = await pool.query<{ state: string; acknowledged_bytes: string }>(
      `SELECT state,acknowledged_bytes::text FROM project_file_upload_sessions WHERE file_id=$1`,
      [fileId],
    );
    expect(result.rows[0]).toMatchObject({ state: "cancelled", acknowledged_bytes: "0" });
  });

  test("live assembly cancellation fences activation and leaves no candidate", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("cancel-assembly");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    const storage = new BlockingCandidateStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    await handlers.complete(
      new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
      context(),
    );
    const assembly = runUploadChunkWorkerOnce(pool, storage);
    await storage.candidateStarted;
    const cancelled = await handlers.cancel(
      new Request(`http://local/files/${fileId}/upload-chunks`, { method: "DELETE" }),
      context(),
    );
    expect(cancelled.status).toBe(202);
    storage.releaseCandidate();
    await assembly;
    expect([...storage.objects.keys()].some((key) => key.startsWith("upload-candidates/"))).toBe(false);
    const state = await pool.query<{ state: string }>(
      `SELECT state FROM project_file_upload_sessions WHERE file_id=$1`,
      [fileId],
    );
    expect(state.rows[0]?.state).toBe("cancel_requested");
  });

  test("account deletion waits for a live candidate writer before storage cleanup", async () => {
    const fileId = randomUUID();
    fileIds.push(fileId);
    const bytes = new TextEncoder().encode("account-deletion-candidate-fence");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    const session = await createUploadSession(pool, {
      fileId,
      projectId,
      uploaderId: userId,
      declaredSizeBytes: bytes.length,
    });
    const storage = new BlockingCandidateStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    await handlers.complete(
      new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
      context(),
    );

    const assembly = runUploadChunkWorkerOnce(pool, storage);
    await storage.candidateStarted;
    const attempt = await pool.query<{ candidate_key: string }>(
      `SELECT candidate_key FROM project_file_upload_assembly_attempts WHERE session_id=$1`,
      [session.id],
    );
    const candidateKey = attempt.rows[0]?.candidate_key;
    if (!candidateKey) throw new Error("assembly did not persist its candidate key");

    await pool.query(`DELETE FROM project_file_upload_assembly_attempts WHERE session_id=$1`, [session.id]);
    await pool.query(`DELETE FROM project_file_upload_chunks WHERE session_id=$1`, [session.id]);
    await pool.query(`DELETE FROM project_file_upload_sessions WHERE id=$1`, [session.id]);
    await pool.query(`DELETE FROM project_files WHERE id=$1`, [fileId]);
    const operation = await pool.query<{ id: string }>(
      `INSERT INTO account_deletion_operations
         (state,receipt_hash,receipt_expires_at,cleanup_checkpoint,admitted_at,access_revoked_at,completed_at)
       VALUES('complete',$1,NOW()+INTERVAL '1 hour','complete',NOW(),NOW(),NOW()) RETURNING id`,
      [randomUUID().replaceAll("-", "").repeat(2)],
    );
    const operationId = operation.rows[0]?.id;
    if (!operationId) throw new Error("account deletion operation was not created");
    let deletionFinished = false;
    const deletion = deleteUnreferencedAccountStorage(pool, storage, operationId, [candidateKey]).finally(() => {
      deletionFinished = true;
    });

    try {
      await Bun.sleep(50);
      expect(deletionFinished).toBe(false);
      storage.releaseCandidate();
      await assembly;
      await deletion;
      expect(deletionFinished).toBe(true);
      expect(storage.objects.has(candidateKey)).toBe(false);
      expect((await pool.query(`SELECT 1 FROM project_file_upload_sessions WHERE id=$1`, [session.id])).rowCount).toBe(
        0,
      );
      expect(
        (await pool.query(`SELECT 1 FROM project_file_upload_assembly_attempts WHERE session_id=$1`, [session.id]))
          .rowCount,
      ).toBe(0);
      expect(
        (
          await pool.query(
            `SELECT 1 FROM account_deletion_storage_reservations WHERE operation_id=$1 AND storage_path=$2`,
            [operationId, candidateKey],
          )
        ).rowCount,
      ).toBe(0);
    } finally {
      storage.releaseCandidate();
      await assembly.catch(() => undefined);
      await deletion.catch(() => undefined);
      await pool.query(`DELETE FROM account_deletion_operations WHERE id=$1`, [operationId]);
    }
  });

  test("ready pending chat with archived owner cleans its activated candidate without an explicit queue", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("pending-chat");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by,purpose)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6,'chat_attachment')`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state
         (project_id,operation_id,cohort_key,origin,state,quiesced_at,apply_started_at,applied_at,enabled_at)
       VALUES($1,$2,'manual','migrated_project','enabled',now(),now(),now(),now())`,
      [projectId, randomUUID()],
    );
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await withProjectWorkspaceChatAttachmentLease(pool, projectId, (client) =>
      handlers.putChunk(
        new Request(`http://local/files/${fileId}/upload-chunks/0`, {
          method: "PUT",
          headers: {
            "x-upload-offset": "0",
            "x-chunk-sha256": digest,
            "content-length": String(bytes.length),
          },
          body: bytes,
        }),
        context(),
        client,
      ),
    );
    await withProjectWorkspaceChatAttachmentLease(pool, projectId, (client) =>
      handlers.complete(
        new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
        context(),
        client,
      ),
    );
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.size).toBeGreaterThan(0);
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id=$1`, [projectId]);
    await pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [projectId]);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.size).toBe(0);
    const state = await pool.query<{ state: string; upload_status: string }>(
      `SELECT s.state,f.upload_status FROM project_file_upload_sessions s JOIN project_files f ON f.id=s.file_id WHERE s.file_id=$1`,
      [fileId],
    );
    expect(state.rows[0]).toMatchObject({ state: "failed", upload_status: "failed" });
    await pool.query(`UPDATE projects SET status='active',workspace_model_enabled=false WHERE id=$1`, [projectId]);
  });

  test("ready shared chat attachment retains its activated candidate while cleaning parts", async () => {
    const fileId = randomUUID();
    fileIds.push(fileId);
    const bytes = new TextEncoder().encode("ready-chat-retain");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by,purpose)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6,$7)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId, CHAT_ATTACHMENT_UPLOAD_PURPOSE],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state
         (project_id,operation_id,cohort_key,origin,state,quiesced_at,apply_started_at,applied_at,enabled_at)
       VALUES($1,$2,'manual','migrated_project','enabled',now(),now(),now(),now())`,
      [projectId, randomUUID()],
    );
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage, async (id) => ({ id }));
    const digest = createHash("sha256").update(bytes).digest("hex");
    await withProjectWorkspaceChatAttachmentLease(pool, projectId, (client) =>
      handlers.putChunk(
        new Request(`http://local/files/${fileId}/upload-chunks/0`, {
          method: "PUT",
          headers: {
            "x-upload-offset": "0",
            "x-chunk-sha256": digest,
            "content-length": String(bytes.length),
          },
          body: bytes,
        }),
        context(),
        client,
      ),
    );
    await withProjectWorkspaceChatAttachmentLease(pool, projectId, (client) =>
      handlers.complete(
        new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
        context(),
        client,
      ),
    );
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    const candidateKey = [...storage.objects.keys()].find((key) => key.startsWith("upload-candidates/"));
    expect(candidateKey).toBeDefined();
    if (!candidateKey) throw new Error("assembly did not activate a candidate");
    const retry = await withProjectWorkspaceChatAttachmentLease(pool, projectId, (client) =>
      handlers.complete(
        new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
        context(),
        client,
      ),
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ state: "ready", file: { id: fileId } });
    expect(
      (
        await pool.query<{ upload_status: string; ready: boolean }>(
          `SELECT upload_status, (metadata-> $2) = 'true'::jsonb AS ready FROM project_files WHERE id=$1`,
          [fileId, CHAT_ATTACHMENT_READY_METADATA_KEY],
        )
      ).rows[0],
    ).toMatchObject({ upload_status: "pending", ready: true });

    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.has(candidateKey)).toBe(true);
    expect([...storage.objects.keys()].some((key) => key.startsWith("upload-staging/"))).toBe(false);
    const state = await pool.query<{ state: string; parts_cleaned_at: string | null }>(
      `SELECT state,parts_cleaned_at FROM project_file_upload_sessions WHERE file_id=$1`,
      [fileId],
    );
    expect(state.rows[0]?.state).toBe("ready");
    expect(state.rows[0]?.parts_cleaned_at).toBeTruthy();
    expect(
      (
        await pool.query(
          `SELECT 1 FROM project_file_upload_chunks WHERE session_id=(SELECT id FROM project_file_upload_sessions WHERE file_id=$1)`,
          [fileId],
        )
      ).rowCount,
    ).toBe(0);
    expect(
      (
        await pool.query(
          `SELECT 1 FROM project_file_upload_assembly_attempts WHERE session_id=(SELECT id FROM project_file_upload_sessions WHERE file_id=$1)`,
          [fileId],
        )
      ).rowCount,
    ).toBe(0);
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id=$1`, [projectId]);
    await pool.query(`UPDATE projects SET workspace_model_enabled=false WHERE id=$1`, [projectId]);
  });

  test("project archive before assembly cleans parts without publishing a candidate", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("archive-before-assembly");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    await handlers.complete(
      new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
      context(),
    );
    await pool.query(`UPDATE projects SET status='archived' WHERE id=$1`, [projectId]);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.size).toBe(0);
    expect(
      (
        await pool.query<{ candidates: number }>(
          `SELECT count(*)::int AS candidates FROM project_file_upload_assembly_attempts a
            JOIN project_file_upload_sessions s ON s.id=a.session_id WHERE s.file_id=$1`,
          [fileId],
        )
      ).rows[0]?.candidates,
    ).toBe(0);
    await pool.query(`UPDATE projects SET status='active' WHERE id=$1`, [projectId]);
  });

  test("file deletion during assembly fences the writer and cleanup removes every candidate", async () => {
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("delete-during-assembly");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    const storage = new BlockingCandidateStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    await handlers.putChunk(
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: {
          "x-upload-offset": "0",
          "x-chunk-sha256": digest,
          "content-length": String(bytes.length),
        },
        body: bytes,
      }),
      context(),
    );
    await handlers.complete(
      new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
      context(),
    );
    const assembly = runUploadChunkWorkerOnce(pool, storage);
    await storage.candidateStarted;
    await queueUploadCleanupForFile(pool, fileId, "file_deleted");
    await pool.query(`UPDATE project_files SET deleted_at=now() WHERE id=$1`, [fileId]);
    storage.releaseCandidate();
    await assembly;
    expect([...storage.objects.keys()].some((key) => key.startsWith("upload-candidates/"))).toBe(false);
    await pool.query(`UPDATE project_file_upload_sessions SET lease_until=now()-interval '1 second' WHERE file_id=$1`, [
      fileId,
    ]);
    expect(await runUploadChunkWorkerOnce(pool, storage)).toBe(true);
    expect(storage.objects.size).toBe(0);
  });

  test("serializes uploader and project quota reservations across concurrent init", async () => {
    const insertSession = (project: string, uploader: string, declaredSizeBytes = 1) =>
      pool.query(
        `INSERT INTO project_file_upload_sessions(file_id,project_id,uploader_id,declared_size_bytes)
       VALUES(gen_random_uuid(),$1,$2,$3)`,
        [project, uploader, declaredSizeBytes],
      );
    const reserve = async (project: string, uploader: string) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await reserveUploadQuota(client, {
          projectId: project,
          uploaderId: uploader,
          declaredSizeBytes: 1,
        });
        if (!result)
          await createUploadSession(client, {
            fileId: randomUUID(),
            projectId: project,
            uploaderId: uploader,
            declaredSizeBytes: 1,
          });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };

    const userCapProject = randomUUID();
    const cappedUser = randomUUID();
    for (let index = 0; index < 4; index += 1) await insertSession(userCapProject, cappedUser);
    const userResults = await Promise.all([reserve(userCapProject, cappedUser), reserve(userCapProject, cappedUser)]);
    expect(userResults.filter(Boolean)).toEqual(["uploader"]);
    await pool.query(`DELETE FROM project_file_upload_sessions WHERE project_id=$1`, [userCapProject]);

    // A team drops files at once: 99 uploads from 99 teammates are in flight,
    // so of two more only the 100th is admitted and the 101st is refused.
    const projectCapId = randomUUID();
    for (let index = 0; index < 99; index += 1) await insertSession(projectCapId, randomUUID());
    const projectResults = await Promise.all([
      reserve(projectCapId, randomUUID()),
      reserve(projectCapId, randomUUID()),
    ]);
    expect(projectResults.filter(Boolean)).toEqual(["project"]);
    await pool.query(`DELETE FROM project_file_upload_sessions WHERE project_id=$1`, [projectCapId]);

    // The in-flight byte budget is still 20 full-size uploads, not 100.
    const maxUploadBytes = loadProjectsConfig().maxUploadBytes;
    const projectBytesId = randomUUID();
    for (let index = 0; index < 20; index += 1) await insertSession(projectBytesId, randomUUID(), maxUploadBytes);
    expect(await reserve(projectBytesId, randomUUID())).toBe("project");
    await pool.query(`DELETE FROM project_file_upload_sessions WHERE project_id=$1`, [projectBytesId]);
  });

  test("chat lease client transaction stays open on replay and validation responses", async () => {
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id=$1`, [projectId]);
    await pool.query(`UPDATE projects SET workspace_model_enabled=false WHERE id=$1`, [projectId]);
    const fileId = randomUUID();
    const bytes = new TextEncoder().encode("lease-replay");
    await pool.query(
      `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
       VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
      [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
    );
    await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
    const storage = new MemoryStorage();
    const handlers = createUploadChunkHandlers(pool, storage);
    const digest = createHash("sha256").update(bytes).digest("hex");
    const request = (length = bytes.length) =>
      new Request(`http://local/files/${fileId}/upload-chunks/0`, {
        method: "PUT",
        headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(length) },
        body: bytes,
      });
    expect((await handlers.putChunk(request(), context())).status).toBe(200);
    const lease = await pool.connect();
    try {
      await lease.query("BEGIN");
      expect((await handlers.putChunk(request(), context(), lease)).status).toBe(200);
      await lease.query("SELECT 1");
      await lease.query("COMMIT");
      await lease.query("BEGIN");
      const freshFileId = randomUUID();
      await pool.query(
        `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
         VALUES($1,$2,'file',$3,'text/plain',1,$4,'pending',$5)`,
        [freshFileId, projectId, `${freshFileId}.txt`, `unused/${freshFileId}`, userId],
      );
      await createUploadSession(pool, { fileId: freshFileId, projectId, uploaderId: userId, declaredSizeBytes: 1 });
      const bad = await handlers.putChunk(
        new Request(`http://local/files/${freshFileId}/upload-chunks/0`, {
          method: "PUT",
          headers: { "x-upload-offset": "0", "x-chunk-sha256": "a".repeat(64), "content-length": "2" },
          body: new Uint8Array([1, 2]),
        }),
        context(),
        lease,
      );
      expect(bad.status).toBe(422);
      await lease.query("SELECT 1");
      await lease.query("ROLLBACK");
    } finally {
      lease.release();
    }
  });

  // Every new project is workspace-model and on its Drive: a Files upload must
  // pass every chunk endpoint and land on the Drive, before and after the first
  // bootstrap (the chunk endpoints used to 404 every such project).
  for (const bootstrapped of [true, false]) {
    test(`a Files upload into a Drive project passes every chunk endpoint (bootstrapped=${bootstrapped})`, async () => {
      // A new project's shape: workspace-model with the native `applied` authority.
      await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
      await pool.query(
        `INSERT INTO project_workspace_rollout_state(project_id,operation_id,cohort_key,origin,state,applied_at)
         VALUES($1,gen_random_uuid(),'native','native_project','applied',now())`,
        [projectId],
      );
      const { fake } = configureProbedDriveWrite(() => false);
      if (!bootstrapped) fake.access.readBootstrappedDriveId = async () => null;
      try {
        const fileId = randomUUID();
        const name = `${fileId}.txt`;
        const bytes = new TextEncoder().encode("drive-upload");
        await pool.query(
          `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
           VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
          [fileId, projectId, name, bytes.length, `unused/${fileId}`, userId],
        );
        await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
        const storage = new MemoryStorage();
        const handlers = createUploadChunkHandlers(pool, storage);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const leased = (run: (client: PoolClient) => Promise<Response>) =>
          withProjectWorkspaceMutationLease(pool, projectId, run);
        const put = await leased((client) =>
          handlers.putChunk(
            new Request(`http://local/files/${fileId}/upload-chunks/0`, {
              method: "PUT",
              headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
              body: bytes,
            }),
            context(),
            client,
          ),
        );
        expect(put.status).toBe(200);
        const status = await leased((client) =>
          handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context(), client),
        );
        expect(status.status).toBe(200);
        const complete = await leased((client) =>
          handlers.complete(
            new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
            context(),
            client,
          ),
        );
        expect(complete.status).toBe(202);
        // Earlier tests may leave cleanup work queued; drain until idle.
        for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
        const row = await pool.query<{ upload_status: string }>(`SELECT upload_status FROM project_files WHERE id=$1`, [
          fileId,
        ]);
        expect(row.rows[0]?.upload_status).toBe("active");
        // Bootstrapped: streamed onto the Drive now; before the bootstrap: the store, which the bootstrap copies.
        expect(fake.paths(projectId).includes(name)).toBe(bootstrapped);
      } finally {
        configureDriveWriteThrough(null);
      }
    });
  }

  // A finished upload never wakes a sleeping VM, nor fails when its Drive
  // stream breaks: the file is active in Files and owed to the Drive.
  for (const reason of ["asleep", "stream-failed"] as const) {
    test(`a finished Files upload stays active and owed when the Drive is unreachable (${reason})`, async () => {
      await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
      await pool.query(
        `INSERT INTO project_workspace_rollout_state(project_id,operation_id,cohort_key,origin,state,applied_at)
         VALUES($1,gen_random_uuid(),'native','native_project','applied',now())
         ON CONFLICT (project_id) DO NOTHING`,
        [projectId],
      );
      const { fake } = configureProbedDriveWrite(() => false);
      if (reason === "asleep") fake.state.unavailable = true;
      else fake.state.runAsApp = async () => ({ exitCode: 22, stdout: "", stderr: "" });
      try {
        const fileId = randomUUID();
        const bytes = new TextEncoder().encode("owed-upload");
        await pool.query(
          `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
           VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
          [fileId, projectId, `${fileId}.txt`, bytes.length, `unused/${fileId}`, userId],
        );
        await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
        const storage = new MemoryStorage();
        const handlers = createUploadChunkHandlers(pool, storage);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const leased = (run: (client: PoolClient) => Promise<Response>) =>
          withProjectWorkspaceMutationLease(pool, projectId, run);
        await leased((client) =>
          handlers.putChunk(
            new Request(`http://local/files/${fileId}/upload-chunks/0`, {
              method: "PUT",
              headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
              body: bytes,
            }),
            context(),
            client,
          ),
        );
        const complete = await leased((client) =>
          handlers.complete(
            new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
            context(),
            client,
          ),
        );
        expect(complete.status).toBe(202);
        for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
        const row = await pool.query<{ upload_status: string; owed: string | null; current_version_id: string }>(
          `SELECT upload_status, metadata->>'mirror_not_on_drive_version' AS owed, current_version_id::text
             FROM project_files WHERE id=$1`,
          [fileId],
        );
        expect(row.rows[0]?.upload_status).toBe("active");
        expect(row.rows[0]?.owed).toBe(row.rows[0]?.current_version_id);
        expect(fake.paths(projectId).filter((path) => !path.startsWith(".somic-stream-"))).toEqual([]);
        if (reason === "asleep") expect(fake.state.openInputs.every((input) => input.ifAwake === true)).toBe(true);
      } finally {
        configureDriveWriteThrough(null);
      }
    });
  }

  // A teammate uploads `<id>.txt` while an agent's turn has written its own
  // `<id>.txt` on the Drive, and the Drive placement times out: the upload is
  // owed to the Drive. The turn's mirror then finds the agent's file at the
  // upload's name. Neither file may become a version of the other: the upload
  // keeps its bytes under the next free name, the agent's file gets its own
  // row, and the owed copy lands the upload under that free name.
  test("an upload whose Drive placement timed out keeps its bytes when the mirror finds an agent file at its name", async () => {
    await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state(project_id,operation_id,cohort_key,origin,state,applied_at)
       VALUES($1,gen_random_uuid(),'native','native_project','applied',now())
       ON CONFLICT (project_id) DO NOTHING`,
      [projectId],
    );
    const { fake } = configureProbedDriveWrite(() => false);
    const text = (bytes: Uint8Array | null | undefined) => new TextDecoder().decode(bytes ?? new Uint8Array());
    try {
      const fileId = randomUUID();
      const name = `${fileId}.txt`;
      const freeName = `${fileId} (1).txt`;
      const bytes = new TextEncoder().encode("teammate-upload");
      const agent = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await agent.writeFile(name, new TextEncoder().encode("agent-report"));
      await agent.release();
      // The VM never answers the rename that would place the staged upload.
      fake.state.beforeRename = async (from) => {
        if (from.includes(".somic-stream-")) throw new DOMException("The operation timed out.", "TimeoutError");
      };
      await pool.query(
        `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
         VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
        [fileId, projectId, name, bytes.length, `unused/${fileId}`, userId],
      );
      await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
      const storage = new MemoryStorage();
      const handlers = createUploadChunkHandlers(pool, storage);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const leased = (run: (client: PoolClient) => Promise<Response>) =>
        withProjectWorkspaceMutationLease(pool, projectId, run);
      await leased((client) =>
        handlers.putChunk(
          new Request(`http://local/files/${fileId}/upload-chunks/0`, {
            method: "PUT",
            headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
            body: bytes,
          }),
          context(),
          client,
        ),
      );
      const complete = await leased((client) =>
        handlers.complete(
          new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
          context(),
          client,
        ),
      );
      expect(complete.status).toBe(202);
      for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
      fake.state.beforeRename = async () => {};
      expect((await listOwedDriveRows(pool, projectId)).map((row) => row.fileId)).toContain(fileId);

      // The turn's end mirrors the path the agent wrote.
      const store = createDriveMirrorFilesStore(pool, storage);
      const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.MirrorRefresh });
      try {
        await refreshFilesMirror({ lease, access: fake.access, store, scope: { kind: "paths", paths: [name] } });
        const filesBytes = async (id: string) => {
          const rows = await pool.query<{ storage_path: string }>(
            `SELECT v.storage_path FROM project_files f JOIN project_file_versions v ON v.id = f.current_version_id
              WHERE f.id = $1`,
            [id],
          );
          return text(storage.objects.get(rows.rows[0]?.storage_path ?? ""));
        };
        const upload = await pool.query<{ name: string; versions: number }>(
          `SELECT f.name, (SELECT count(*)::int FROM project_file_versions v WHERE v.file_id = f.id) AS versions
             FROM project_files f WHERE f.id = $1`,
          [fileId],
        );
        expect(upload.rows[0]).toEqual({ name: freeName, versions: 1 });
        expect(await filesBytes(fileId)).toBe("teammate-upload");
        const agentRow = await pool.query<{ id: string }>(
          `SELECT id::text FROM project_files WHERE project_id = $1 AND name = $2 AND deleted_at IS NULL`,
          [projectId, name],
        );
        expect(await filesBytes(agentRow.rows[0]?.id ?? "")).toBe("agent-report");

        // The next attach copies the owed upload onto the Drive under its new name.
        const owed = (await listOwedDriveRows(pool, projectId)).filter((row) => row.fileId === fileId);
        expect(owed.map((row) => row.path)).toEqual([freeName]);
        await copyOwedFilesToDrive(lease, owed, {
          streamToDrive: async ({ lease: held, row, replace }) => {
            const stored = await pool.query<{ storage_path: string }>(
              `SELECT storage_path FROM project_file_versions WHERE id = $1`,
              [row.versionId],
            );
            const object = storage.objects.get(stored.rows[0]?.storage_path ?? "") ?? new Uint8Array();
            return held.writeFile(row.path, object, { exclusive: replace !== true });
          },
          clearOwedRows: (id, rows) => clearOwedDriveRows(pool, id, rows),
          olderVersionDigests: (_id, row) => listOlderVersionDigests(pool, row.fileId, row.versionId),
          signal: new AbortController().signal,
        });
        expect(text(fake.fileBytes(projectId, name))).toBe("agent-report");
        expect(text(fake.fileBytes(projectId, freeName))).toBe("teammate-upload");
        expect((await listOwedDriveRows(pool, projectId)).map((row) => row.fileId)).not.toContain(fileId);
      } finally {
        await lease.release();
      }
    } finally {
      configureDriveWriteThrough(null);
    }
  });

  // A teammate renames the file while its bytes still stream onto the Drive:
  // the upload must not land at the old path, nor mirror a stray file into Files.
  test("a Files upload renamed mid-stream leaves nothing at its old Drive path", async () => {
    await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state(project_id,operation_id,cohort_key,origin,state,applied_at)
       VALUES($1,gen_random_uuid(),'native','native_project','applied',now())`,
      [projectId],
    );
    const { fake, steps } = configureProbedDriveWrite(() => false);
    try {
      const fileId = randomUUID();
      const name = `${fileId}.txt`;
      const bytes = new TextEncoder().encode("drive-upload");
      await pool.query(
        `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by)
         VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6)`,
        [fileId, projectId, name, bytes.length, `unused/${fileId}`, userId],
      );
      await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
      const storage = new MemoryStorage();
      const handlers = createUploadChunkHandlers(pool, storage);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const leased = (run: (client: PoolClient) => Promise<Response>) =>
        withProjectWorkspaceMutationLease(pool, projectId, run);
      await leased((client) =>
        handlers.putChunk(
          new Request(`http://local/files/${fileId}/upload-chunks/0`, {
            method: "PUT",
            headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
            body: bytes,
          }),
          context(),
          client,
        ),
      );
      const complete = await leased((client) =>
        handlers.complete(
          new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
          context(),
          client,
        ),
      );
      expect(complete.status).toBe(202);
      const stream = fake.state.runAsApp;
      fake.state.runAsApp = async (command) => {
        await pool.query(`UPDATE project_files SET name=$2 WHERE id=$1`, [fileId, `renamed-${name}`]);
        return stream(command);
      };
      for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
      const row = await pool.query<{ upload_status: string }>(`SELECT upload_status FROM project_files WHERE id=$1`, [
        fileId,
      ]);
      expect(row.rows[0]?.upload_status).not.toBe("active");
      expect(fake.paths(projectId)).toEqual([]);
      expect(steps.some((step) => step.step === "refresh")).toBe(false);
    } finally {
      configureDriveWriteThrough(null);
    }
  });

  // An agent wrote a file on the Drive that Files has not mirrored yet, and a
  // teammate uploads the same name: the agent's bytes exist nowhere else, so the
  // upload takes the next free name. Equal bytes change nothing: the agent's
  // file is not the upload's, so the two stay two Files entries.
  for (const onDrive of ["agent-file", "agent-file-same-bytes"] as const) {
    test(`a Files upload never replaces a same-named Drive file (${onDrive})`, async () => {
      await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
      await pool.query(
        `INSERT INTO project_workspace_rollout_state(project_id,operation_id,cohort_key,origin,state,applied_at)
         VALUES($1,gen_random_uuid(),'native','native_project','applied',now())
         ON CONFLICT (project_id) DO NOTHING`,
        [projectId],
      );
      const { fake } = configureProbedDriveWrite(() => false);
      try {
        const fileId = randomUUID();
        const name = `${fileId}.txt`;
        const bytes = new TextEncoder().encode("teammate-upload");
        const existing = onDrive === "agent-file" ? new TextEncoder().encode("agent-report") : bytes;
        const side = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
        await side.writeFile(name, existing);
        await side.release();
        await pool.query(
          `INSERT INTO project_files(id,project_id,kind,name,mime_type,size_bytes,storage_path,upload_status,uploaded_by,metadata)
           VALUES($1,$2,'file',$3,'text/plain',$4,$5,'pending',$6,jsonb_build_object('source_path',$3::text))`,
          [fileId, projectId, name, bytes.length, `unused/${fileId}`, userId],
        );
        await createUploadSession(pool, { fileId, projectId, uploaderId: userId, declaredSizeBytes: bytes.length });
        const storage = new MemoryStorage();
        const handlers = createUploadChunkHandlers(pool, storage);
        const digest = createHash("sha256").update(bytes).digest("hex");
        const leased = (run: (client: PoolClient) => Promise<Response>) =>
          withProjectWorkspaceMutationLease(pool, projectId, run);
        await leased((client) =>
          handlers.putChunk(
            new Request(`http://local/files/${fileId}/upload-chunks/0`, {
              method: "PUT",
              headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
              body: bytes,
            }),
            context(),
            client,
          ),
        );
        const complete = await leased((client) =>
          handlers.complete(
            new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
            context(),
            client,
          ),
        );
        expect(complete.status).toBe(202);
        for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
        const row = await pool.query<{ upload_status: string; name: string; source_path: string | null }>(
          `SELECT upload_status, name, metadata->>'source_path' AS source_path FROM project_files WHERE id=$1`,
          [fileId],
        );
        // The file that was on the Drive keeps its bytes, and the Files row names a real Drive file.
        expect(new TextDecoder().decode(fake.fileBytes(projectId, name) ?? undefined)).toBe(
          new TextDecoder().decode(existing),
        );
        const placed = `${fileId} (1).txt`;
        expect(row.rows[0]).toEqual({ upload_status: "active", name: placed, source_path: placed });
        expect(fake.paths(projectId)).toEqual([name, placed].sort());
        // The upload's bytes landed under its own name, so nothing stays owed.
        expect((await listOwedDriveRows(pool, projectId)).map((owed) => owed.fileId)).not.toContain(fileId);
      } finally {
        configureDriveWriteThrough(null);
      }
    });
  }

  // Two teammates upload `report.txt` into a folder that holds the agent's own
  // `report.txt` on the Drive only. The second upload starts while the first
  // one is claiming a free name: neither may take a name the other's Files row
  // holds, so both land and every row names its Drive file.
  test("two concurrent uploads next to an agent's Drive file each land under their own free name", async () => {
    await pool.query(`UPDATE projects SET workspace_model_enabled=true WHERE id=$1`, [projectId]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state(project_id,operation_id,cohort_key,origin,state,applied_at)
       VALUES($1,gen_random_uuid(),'native','native_project','applied',now())
       ON CONFLICT (project_id) DO NOTHING`,
      [projectId],
    );
    const { fake } = configureProbedDriveWrite(() => false);
    const folderId = randomUUID();
    const folder = `drop-${folderId}`;
    const encode = (text: string) => new TextEncoder().encode(text);
    try {
      await pool.query(`INSERT INTO project_folders(id,project_id,name,created_by) VALUES($1,$2,$3,$4)`, [
        folderId,
        projectId,
        folder,
        userId,
      ]);
      const side = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await side.writeFile(`${folder}/report.txt`, encode("agent-report"));
      await side.release();
      const storage = new MemoryStorage();
      const routes = createFilesRoutes(pool, { storage });
      const handlers = createUploadChunkHandlers(pool, storage);
      const init = async (bytes: Uint8Array<ArrayBuffer>) => {
        const response = await routes.uploadInit(
          new Request("http://local/files/upload-init", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              project_id: projectId,
              parent_folder_id: folderId,
              name: "report.txt",
              mime_type: "text/plain",
              size_bytes: bytes.byteLength,
              idempotency_key: randomUUID(),
            }),
          }),
          context(),
        );
        expect(response.status).toBe(201);
        return ((await response.json()) as { file_id: string }).file_id;
      };
      const send = async (fileId: string, bytes: Uint8Array<ArrayBuffer>) => {
        const digest = createHash("sha256").update(bytes).digest("hex");
        const leased = (run: (client: PoolClient) => Promise<Response>) =>
          withProjectWorkspaceMutationLease(pool, projectId, run);
        await leased((client) =>
          handlers.putChunk(
            new Request(`http://local/files/${fileId}/upload-chunks/0`, {
              method: "PUT",
              headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
              body: bytes,
            }),
            context(),
            client,
          ),
        );
        const complete = await leased((client) =>
          handlers.complete(
            new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
            context(),
            client,
          ),
        );
        expect(complete.status).toBe(202);
      };
      const drain = async () => {
        for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
      };
      // The second init either commits its row or waits for the first upload's
      // file-path lock; either way the first upload then continues claiming.
      const waitsOnPathLock = async () => {
        for (let poll = 0; poll < 300; poll++) {
          const waiting = await pool.query(
            `SELECT 1 FROM pg_locks
              WHERE locktype='advisory' AND NOT granted
                AND objid::bigint = (hashtextextended('project-file-paths:' || $1, 0) & 4294967295)`,
            [projectId],
          );
          if (waiting.rows[0]) return;
          await Bun.sleep(10);
        }
      };

      const first = encode("first-upload");
      const second = encode("second-upload");
      // Each upload streams its own bytes onto the Drive, in upload order.
      const streams = [first, second];
      fake.state.runAsApp = async (command) => {
        const out = command.args[3];
        const bytes = streams.shift();
        if (!out || !bytes) throw new Error("unexpected Drive stream");
        const lease = await fake.access.open({ projectId, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
        await lease.writeFile(out, bytes);
        await lease.release();
        return { exitCode: 0, stdout: "", stderr: "" };
      };
      const firstId = await init(first);
      await send(firstId, first);
      let secondInit: Promise<string> | null = null;
      // The first upload is probing the Drive for a free name: it has read the
      // folder's Files names and not yet renamed its row.
      fake.state.beforeScan = async (paths) => {
        if (secondInit || paths?.[0] !== `${folder}/report.txt`) return;
        secondInit = init(second);
        await Promise.race([secondInit, waitsOnPathLock()]);
      };
      await drain();
      if (!secondInit) throw new Error("the first upload never probed for a free name");
      const secondId = await secondInit;
      await send(secondId, second);
      await drain();

      const rows = await pool.query<{ id: string; upload_status: string; name: string; source_path: string | null }>(
        `SELECT id, upload_status, name, metadata->>'source_path' AS source_path
           FROM project_files WHERE parent_folder_id=$1 AND deleted_at IS NULL ORDER BY name`,
        [folderId],
      );
      expect(rows.rows).toEqual([
        { id: firstId, upload_status: "active", name: "report (1).txt", source_path: `${folder}/report (1).txt` },
        { id: secondId, upload_status: "active", name: "report (2).txt", source_path: `${folder}/report (2).txt` },
      ]);
      const onDrive = (name: string) =>
        new TextDecoder().decode(fake.fileBytes(projectId, `${folder}/${name}`) ?? undefined);
      expect(onDrive("report.txt")).toBe("agent-report");
      expect(onDrive("report (1).txt")).toBe("first-upload");
      expect(onDrive("report (2).txt")).toBe("second-upload");
      expect(fake.paths(projectId).filter((path) => path.startsWith(`${folder}/`))).toEqual([
        `${folder}/report (1).txt`,
        `${folder}/report (2).txt`,
        `${folder}/report.txt`,
      ]);
    } finally {
      configureDriveWriteThrough(null);
    }
  });

  // Issue #4951: an Illustrator `.ai` lands only when it is the PDF a "Create PDF
  // Compatible File" save produces; it is stored and served as `application/pdf`
  // under its `.ai` name. Whatever MIME the browser declared does not matter.
  describe("Illustrator (.ai) uploads", () => {
    const uploadAi = async (name: string, declaredMime: string, text: string) => {
      const bytes = new TextEncoder().encode(text);
      const storage = new MemoryStorage();
      const routes = createFilesRoutes(pool, { storage });
      const handlers = createUploadChunkHandlers(pool, storage, async (id) => ({ id }));
      const init = await routes.uploadInit(
        new Request("http://local/files/upload-init", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            project_id: projectId,
            name,
            mime_type: declaredMime,
            size_bytes: bytes.byteLength,
            idempotency_key: randomUUID(),
          }),
        }),
        context(),
      );
      expect(init.status).toBe(201);
      const fileId = ((await init.json()) as { file_id: string }).file_id;
      fileIds.push(fileId);
      const digest = createHash("sha256").update(bytes).digest("hex");
      const put = await handlers.putChunk(
        new Request(`http://local/files/${fileId}/upload-chunks/0`, {
          method: "PUT",
          headers: { "x-upload-offset": "0", "x-chunk-sha256": digest, "content-length": String(bytes.length) },
          body: bytes,
        }),
        context(),
      );
      expect(put.status).toBe(200);
      const complete = await handlers.complete(
        new Request(`http://local/files/${fileId}/upload-chunks/complete`, { method: "POST", body: "{}" }),
        context(),
      );
      expect(complete.status).toBe(202);
      for (let pass = 0; pass < 10 && (await runUploadChunkWorkerOnce(pool, storage)); pass++);
      const status = (await (
        await handlers.status(new Request(`http://local/files/${fileId}/upload-chunks`), context())
      ).json()) as { state: string; retryable: boolean; error_code?: string };
      const row = (
        await pool.query<{ mime_type: string; name: string; upload_status: string }>(
          `SELECT mime_type, name, upload_status FROM project_files WHERE id=$1`,
          [fileId],
        )
      ).rows[0];
      const stored = [...storage.objects.entries()].filter(([key]) => !key.startsWith("upload-staging/"));
      return { status, row, stored };
    };

    test("a PDF-compatible .ai is accepted and stored as a PDF under its .ai name", async () => {
      const pdf = "%PDF-1.6\n%\u00e2\u00e3\n1 0 obj<</Type/Catalog>>endobj\n%%EOF\n";
      const { status, row, stored } = await uploadAi("flyer_8,5x11in_print.ai", "application/postscript", pdf);
      expect(status.state).toBe("ready");
      expect(row).toMatchObject({
        mime_type: "application/pdf",
        name: "flyer_8,5x11in_print.ai",
        upload_status: "active",
      });
      expect(stored.map(([, bytes]) => new TextDecoder().decode(bytes))).toEqual([pdf]);
    });

    test("a PostScript-only .ai is refused with illustrator_not_pdf_compatible and never stored", async () => {
      const { status, row, stored } = await uploadAi(
        "legacy.ai",
        "application/postscript",
        "%!PS-Adobe-3.0\n%%Creator: Adobe Illustrator(R) 8.0\n",
      );
      expect(status).toMatchObject({ state: "failed", retryable: false, error_code: "illustrator_not_pdf_compatible" });
      expect(row?.upload_status).toBe("failed");
      expect(stored).toEqual([]);
    });

    test("HTML renamed to .ai is refused even when the client declares it a PDF", async () => {
      const { status, row, stored } = await uploadAi(
        "spoof.ai",
        "application/pdf",
        "<html><script>alert(document.cookie)</script></html>",
      );
      expect(status).toMatchObject({ state: "failed", error_code: "illustrator_not_pdf_compatible" });
      expect(row?.upload_status).not.toBe("active");
      expect(stored).toEqual([]);
    });

    test("PostScript and HTML stay refused at upload-init when the name is not .ai", async () => {
      const routes = createFilesRoutes(pool, { storage: new MemoryStorage() });
      for (const [name, mime] of [
        ["poster.eps", "application/postscript"],
        ["page.html", "text/html"],
      ] as const) {
        const response = await routes.uploadInit(
          new Request("http://local/files/upload-init", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              project_id: projectId,
              name,
              mime_type: mime,
              size_bytes: 10,
              idempotency_key: randomUUID(),
            }),
          }),
          context(),
        );
        expect(response.status).toBe(415);
        expect(await response.json()).toMatchObject({ error: "unsupported_media_type" });
      }
    });
  });

  test("retains recent terminal status and prunes only aged fully-cleaned manifests", async () => {
    const recent = randomUUID();
    const aged = randomUUID();
    await pool.query(
      `INSERT INTO project_file_upload_sessions(id,file_id,project_id,uploader_id,declared_size_bytes,state,error_code,updated_at)
       VALUES($1,gen_random_uuid(),$3,$4,1,'cancelled','file_deleted',now()),
             ($2,gen_random_uuid(),$3,$4,1,'cancelled','file_deleted',now()-interval '25 hours')`,
      [recent, aged, projectId, userId],
    );
    expect(await pruneTerminalUploadManifests(pool)).toBe(1);
    expect(
      (await pool.query(`SELECT id FROM project_file_upload_sessions WHERE id=ANY($1::uuid[])`, [[recent, aged]])).rows,
    ).toEqual([{ id: recent }]);
  });
});
