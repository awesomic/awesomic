import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { CHAT_ATTACHMENT_UPLOAD_PURPOSE } from "@/api/lib/workspace-chat-attachment-projection.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { jsonResponse } from "@/api/utils.ts";
import { loadProjectsConfig } from "@/config/projects-config.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import { PRIVATE_CHAT_FILE_STATUS } from "@/project-files/private-chat-files.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  assertProjectWorkspaceFilesMutationAllowed,
  assertProjectWorkspaceRolloutAdmissionAllowed,
} from "@/workspace-rollout/workspace-project-rollout-state.ts";

export const UPLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
export const UPLOAD_CHUNK_RESERVATION_MS = 60_000;
export const UPLOAD_SESSION_TTL_MS = 2 * 60 * 60 * 1_000;
/**
 * An upload that acknowledges no chunk for this long is abandoned (a closed
 * tab, a worker killed mid-upload): `expires_at` slides with each chunk, never
 * past `UPLOAD_SESSION_TTL_MS` from the start, so the existing expiry cleanup
 * fails the pending row and frees its name and its upload slot.
 */
export const UPLOAD_SESSION_IDLE_MS = 10 * 60 * 1_000;
export const MAX_ACTIVE_UPLOADS_PER_USER = 5;
export const MAX_ACTIVE_UPLOADS_PER_PROJECT = 100;
/**
 * The project byte budget stays 20 full-size uploads while the count rises to
 * 100, so a team can drop many files at once without raising the storage a
 * single project can hold in flight.
 */
export const MAX_ACTIVE_UPLOAD_BYTES_PER_PROJECT_SLOTS = 20;
/** Internal server-owned metadata key; never accepted from the upload request. */
export const UPLOAD_PROTOCOL_METADATA_KEY = "_upload_protocol";
const ACTIVE_STATES = "'uploading','assembly_queued','assembling','cancel_requested','cleanup_queued'";
const DIGEST = /^[a-f0-9]{64}$/;
const UUID_PATH = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Queryable = Pick<PoolClient, "query">;
type LeaseClient = PoolClient;

export interface UploadSessionRow {
  id: string;
  file_id: string;
  project_id: string;
  uploader_id: string;
  declared_size_bytes: string | number;
  chunk_bytes: number;
  acknowledged_bytes: string | number;
  next_index: number;
  state: string;
  error_code: string | null;
  expires_at: Date | string;
}

export type UploadProtocol = "legacy" | "chunk";

export interface UploadProtocolClaim {
  accepted: boolean;
  owner: UploadProtocol | null;
  session_id: string;
  state: string;
  upload_status: string;
  storage_path: string | null;
  size_bytes: string | number;
  mime_type: string | null;
  metadata: unknown;
}

function ids(req: Request): { fileId: string; index?: number } {
  const match = new URL(req.url).pathname.match(/^\/files\/([^/]+)\/upload-chunks(?:\/(\d+|complete))?$/);
  if (!match) throw new Error("invalid upload-chunks path");
  const fileId = match[1];
  if (!fileId || !UUID_PATH.test(fileId)) throw new Error("invalid upload-chunks path");
  return {
    fileId,
    index: match[2] && match[2] !== "complete" ? Number(match[2]) : undefined,
  };
}

export async function reserveUploadQuota(
  db: Queryable,
  input: { uploaderId: string; projectId: string; declaredSizeBytes: number },
): Promise<"uploader" | "project" | null> {
  const maxBytes = loadProjectsConfig().maxUploadBytes;
  const lockKeys = [`project-upload:${input.projectId}`, `user-upload:${input.uploaderId}`].sort();
  for (const key of lockKeys) await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
  const totals = await db.query<{
    uploader_count: number;
    uploader_bytes: string;
    project_count: number;
    project_bytes: string;
  }>(
    `SELECT COUNT(*) FILTER (WHERE uploader_id=$1)::int AS uploader_count,
            COALESCE(SUM(declared_size_bytes) FILTER (WHERE uploader_id=$1),0)::text AS uploader_bytes,
            COUNT(*) FILTER (WHERE project_id=$2)::int AS project_count,
            COALESCE(SUM(declared_size_bytes) FILTER (WHERE project_id=$2),0)::text AS project_bytes
       FROM project_file_upload_sessions WHERE state IN (${ACTIVE_STATES})`,
    [input.uploaderId, input.projectId],
  );
  const row = totals.rows[0];
  if (!row) throw new Error("upload quota query returned no row");
  if (
    Number(row.uploader_count) >= MAX_ACTIVE_UPLOADS_PER_USER ||
    Number(row.uploader_bytes) + input.declaredSizeBytes > MAX_ACTIVE_UPLOADS_PER_USER * maxBytes
  )
    return "uploader";
  if (
    Number(row.project_count) >= MAX_ACTIVE_UPLOADS_PER_PROJECT ||
    Number(row.project_bytes) + input.declaredSizeBytes > MAX_ACTIVE_UPLOAD_BYTES_PER_PROJECT_SLOTS * maxBytes
  )
    return "project";
  return null;
}

export async function createUploadSession(
  db: Queryable,
  input: {
    fileId: string;
    projectId: string;
    uploaderId: string;
    declaredSizeBytes: number;
  },
): Promise<UploadSessionRow> {
  const inserted = await db.query<UploadSessionRow>(
    `INSERT INTO project_file_upload_sessions
       (file_id,project_id,uploader_id,declared_size_bytes,chunk_bytes,expires_at)
     VALUES($1,$2,$3,$4,$5,now()+($6::integer * interval '1 millisecond')) RETURNING *`,
    [
      input.fileId,
      input.projectId,
      input.uploaderId,
      input.declaredSizeBytes,
      UPLOAD_CHUNK_BYTES,
      Math.min(UPLOAD_SESSION_IDLE_MS, UPLOAD_SESSION_TTL_MS),
    ],
  );
  const session = inserted.rows[0];
  if (!session) throw new Error("upload session insert returned no row");
  return session;
}

/**
 * Claim the one durable protocol allowed to settle an upload session.
 *
 * The session and file rows are locked together so a legacy stream and a
 * chunk writer cannot both decide that they own the same bytes. The first
 * writer claims a pending/uploading session; subsequent calls by that same
 * protocol are idempotent, while the other protocol receives a conflict.
 */
export async function claimUploadProtocol(
  db: Queryable,
  fileId: string,
  protocol: UploadProtocol,
): Promise<UploadProtocolClaim | null> {
  const result = await db.query<{
    session_id: string;
    state: string;
    upload_status: string;
    storage_path: string | null;
    size_bytes: string | number;
    mime_type: string | null;
    metadata: unknown;
  }>(
    `SELECT s.id AS session_id,s.state,
            f.upload_status,f.storage_path,f.size_bytes,f.mime_type,f.metadata
       FROM project_file_upload_sessions s
       JOIN project_files f ON f.id=s.file_id
      WHERE s.file_id=$1
      FOR UPDATE OF s,f`,
    [fileId],
  );
  const row = result.rows[0];
  if (!row) return null;

  const metadata =
    row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : {};
  const storedOwner = metadata[UPLOAD_PROTOCOL_METADATA_KEY];
  const owner: UploadProtocol | null = storedOwner === "legacy" || storedOwner === "chunk" ? storedOwner : null;
  if (owner && owner !== protocol) {
    return { accepted: false, owner, ...row };
  }

  if (!owner) {
    // A protocol only becomes durable while the session is still pending. Do
    // not claim an already-settled row whose historical owner is unavailable.
    if (row.state !== "uploading" || row.upload_status !== "pending") {
      return { accepted: false, owner: null, ...row };
    }
    await db.query(
      `UPDATE project_files
          SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),ARRAY[$2]::text[],to_jsonb($3::text),true)
        WHERE id=(SELECT file_id FROM project_file_upload_sessions WHERE id=$1)
          AND upload_status='pending'`,
      [row.session_id, UPLOAD_PROTOCOL_METADATA_KEY, protocol],
    );
    return { accepted: true, owner: protocol, ...row };
  }

  return { accepted: true, owner, ...row };
}

function publicState(state: string): string {
  return state === "cancel_requested" || state === "cleanup_queued" ? "cancelling" : state;
}

export function uploadInitPayload(fileId: string, session: UploadSessionRow) {
  return {
    file_id: fileId,
    upload: {
      chunk_bytes: Number(session.chunk_bytes),
      next_index: Number(session.next_index),
      next_offset: Number(session.acknowledged_bytes),
      state: publicState(session.state),
    },
  };
}

export async function readUploadChunkBody(request: Request, exactBytes: number) {
  if (!request.body) return { error: "chunk_size_mismatch" as const };
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  const hash = createHash("sha256");
  let total = 0;
  try {
    for (;;) {
      if (request.signal.aborted) return { error: "request_aborted" as const };
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > exactBytes || total > UPLOAD_CHUNK_BYTES) {
        await reader.cancel("chunk exceeds server allowance").catch(() => undefined);
        return { error: "chunk_too_large" as const };
      }
      hash.update(value);
      chunks.push(value);
    }
  } catch (error) {
    if (request.signal.aborted || (error instanceof DOMException && error.name === "AbortError"))
      return { error: "request_aborted" as const };
    throw error;
  } finally {
    reader.releaseLock();
  }
  if (total !== exactBytes) return { error: "chunk_size_mismatch" as const };
  const bytes = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return { bytes, digest: hash.digest("hex") };
}

function startChunkReservationHeartbeat(pool: PgPool, stagingKey: string, reservationToken: string) {
  let stopped = false;
  let active = false;
  let lost = false;
  const beat = async () => {
    if (stopped || active) return;
    active = true;
    try {
      const result = await pool.query(
        `UPDATE project_file_upload_chunks
            SET lease_until=now()+($3::integer * interval '1 millisecond')
          WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
        [stagingKey, reservationToken, UPLOAD_CHUNK_RESERVATION_MS],
      );
      if (result.rowCount !== 1) lost = true;
    } catch {
      lost = true;
    } finally {
      active = false;
    }
  };
  const timer = setInterval(() => void beat(), UPLOAD_CHUNK_RESERVATION_MS / 3);
  return {
    lost: () => lost,
    async stop() {
      stopped = true;
      clearInterval(timer);
      while (active) await Bun.sleep(5);
    },
  };
}

async function authorizedSession(db: Queryable, fileId: string, ctx: ProjectAccessContext, lock: boolean) {
  const result = await db.query<
    UploadSessionRow & {
      upload_status: string;
      deleted_at: string | null;
      project_status: string;
      purpose: string | null;
      private_chat_id: string | null;
      workspace_model_enabled: boolean;
    }
  >(
    `SELECT s.*,f.upload_status,f.deleted_at::text,f.purpose,f.private_chat_id,p.status AS project_status,p.workspace_model_enabled
       FROM project_file_upload_sessions s
       JOIN project_files f ON f.id=s.file_id AND f.project_id=s.project_id
       JOIN projects p ON p.id=s.project_id
      WHERE s.file_id=$1 AND s.project_id=$2 AND s.uploader_id=$3 AND f.uploaded_by=s.uploader_id
      ${lock ? "FOR UPDATE OF s, f" : ""}`,
    [fileId, ctx.projectId, ctx.userId],
  );
  const row = result.rows[0];
  if (!row || row.deleted_at || row.project_status !== "active") return null;
  // A DM file stages like a chat attachment: it never reaches the project tree.
  if (row.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE || row.private_chat_id) {
    await assertProjectWorkspaceRolloutAdmissionAllowed(db, row.project_id);
  } else {
    // On the project VM a Files upload lands on the Drive (the one tree), so
    // shared mode admits it, exactly as upload-init's mutation lease does.
    const onDrive = await isProjectFilesWriteOnDrive(row.project_id);
    await assertProjectWorkspaceFilesMutationAllowed(db, row.project_id, { allowUnderWorkspaceModel: onDrive });
    if (row.workspace_model_enabled && !onDrive) return null;
  }
  if (
    ["uploading", "assembly_queued", "assembling", "cancel_requested", "cleanup_queued"].includes(row.state) &&
    row.upload_status !== "pending"
  )
    return null;
  if (["failed", "cancelled", "expired"].includes(row.state) && !["pending", "failed"].includes(row.upload_status))
    return null;
  if (row.state === "ready" && !["pending", "active", PRIVATE_CHAT_FILE_STATUS].includes(row.upload_status))
    return null;
  return row;
}

function acknowledgement(session: UploadSessionRow) {
  return {
    acknowledged_bytes: Number(session.acknowledged_bytes),
    next_index: Number(session.next_index),
    next_offset: Number(session.acknowledged_bytes),
    state: publicState(session.state),
  };
}

export function createUploadChunkHandlers(
  pool: PgPool,
  storage: StorageDriver,
  loadFile?: (fileId: string) => Promise<unknown>,
) {
  async function putChunk(req: Request, ctx: ProjectAccessContext, leaseClient?: LeaseClient): Promise<Response> {
    const { fileId, index } = ids(req);
    if (index === undefined || !Number.isSafeInteger(index) || index < 0)
      return jsonResponse({ error: "invalid_chunk_index" }, 400);
    const checksum = req.headers.get("x-chunk-sha256") ?? "";
    const rawOffset = req.headers.get("x-upload-offset");
    const offset = rawOffset === null ? NaN : Number(rawOffset);
    if (!DIGEST.test(checksum) || !Number.isSafeInteger(offset) || offset < 0)
      return jsonResponse({ error: "invalid_chunk_headers" }, 400);
    const contentLength = req.headers.get("content-length");
    if (contentLength !== null && (!/^\d+$/.test(contentLength) || Number(contentLength) > UPLOAD_CHUNK_BYTES))
      return jsonResponse({ error: "chunk_too_large" }, 413);

    const client = leaseClient ?? (await pool.connect());
    const ownsTransaction = !leaseClient;
    let session!: UploadSessionRow;
    let token = "";
    let key = "";
    let manifestLocked = false;
    let exactBytes = 0;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const current = await authorizedSession(client, fileId, ctx, true);
      if (!current) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "not_found" }, 404);
      }
      session = current;
      const ownership = await claimUploadProtocol(client, fileId, "chunk");
      if (!ownership?.accepted) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "upload_session_unavailable", state: publicState(session.state) }, 409);
      }
      if (session.state === "uploading" && new Date(session.expires_at).getTime() <= Date.now()) {
        await client.query(
          `UPDATE project_file_upload_sessions
              SET state='cleanup_queued',error_code='upload_expired',updated_at=now()
            WHERE id=$1 AND state='uploading'`,
          [session.id],
        );
        if (ownsTransaction) await client.query("COMMIT");
        return jsonResponse({ error: "upload_expired" }, 410);
      }
      const prior = await client.query<{
        state: string;
        offset_bytes: string;
        size_bytes: number;
        checksum_sha256: string;
        lease_live: boolean;
      }>(
        `SELECT state,offset_bytes,size_bytes,checksum_sha256,(lease_until > now()) AS lease_live
           FROM project_file_upload_chunks WHERE session_id=$1 AND chunk_index=$2 AND state IN ('reserved','stored')
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [session.id, index],
      );
      const attempt = prior.rows[0];
      const same = Boolean(attempt && Number(attempt.offset_bytes) === offset && attempt.checksum_sha256 === checksum);
      if (attempt?.state === "stored") {
        if (ownsTransaction) await client.query("COMMIT");
        return same ? jsonResponse(acknowledgement(session)) : jsonResponse({ error: "chunk_conflict" }, 409);
      }
      if (attempt?.state === "reserved" && attempt.lease_live) {
        if (ownsTransaction) await client.query("COMMIT");
        return same
          ? jsonResponse(
              {
                error: "upload_in_progress",
                retryable: true,
                ...acknowledgement(session),
              },
              425,
            )
          : jsonResponse({ error: "chunk_conflict" }, 409);
      }
      if (attempt?.state === "reserved")
        await client.query(
          `UPDATE project_file_upload_chunks SET state='superseded' WHERE session_id=$1 AND chunk_index=$2 AND state='reserved'`,
          [session.id, index],
        );
      if (session.state !== "uploading") {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse(
          {
            error: "upload_session_unavailable",
            state: publicState(session.state),
          },
          409,
        );
      }
      if (index !== Number(session.next_index) || offset !== Number(session.acknowledged_bytes)) {
        if (ownsTransaction) await client.query("ROLLBACK");
        if (["failed", "cancelled", "expired"].includes(session.state)) {
          return jsonResponse(
            {
              error: "upload_session_unavailable",
              state: session.state,
              ...(session.error_code ? { error_code: session.error_code } : {}),
            },
            409,
          );
        }
        return jsonResponse({ error: "chunk_cursor_conflict", ...acknowledgement(session) }, 409);
      }
      exactBytes = Math.min(Number(session.chunk_bytes), Number(session.declared_size_bytes) - offset);
      if (exactBytes <= 0) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "chunk_cursor_conflict", ...acknowledgement(session) }, 409);
      }
      if (contentLength !== null && Number(contentLength) !== exactBytes) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "chunk_size_mismatch", expected_bytes: exactBytes }, 422);
      }
      token = randomUUID();
      key = `upload-staging/${session.id}/${index}-${token}`;
      // Session-scoped manifest lock serializes writers and cleanup for this
      // exact staging key. It is acquired before the reservation row becomes
      // visible and held through storage put/head and the final DB fence.
      await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [key]);
      manifestLocked = true;
      await client.query(
        `INSERT INTO project_file_upload_chunks(session_id,chunk_index,offset_bytes,size_bytes,checksum_sha256,staging_key,reservation_token,state,lease_until)
         VALUES($1,$2,$3,$4,$5,$6,$7,'reserved',now()+($8::integer * interval '1 millisecond'))`,
        [session.id, index, offset, exactBytes, checksum, key, token, UPLOAD_CHUNK_RESERVATION_MS],
      );
      if (ownsTransaction) await client.query("COMMIT");
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
      if (manifestLocked) {
        await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [key]).catch(() => undefined);
        manifestLocked = false;
      }
      throw error;
    } finally {
      if (ownsTransaction && !manifestLocked) client.release();
    }

    const reservationHeartbeat = leaseClient
      ? { lost: () => false, stop: async () => undefined }
      : startChunkReservationHeartbeat(pool, key, token);
    try {
      const body = await readUploadChunkBody(req, exactBytes);
      if ("error" in body) {
        await (leaseClient ?? pool).query(
          `UPDATE project_file_upload_chunks SET state='superseded' WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
          [key, token],
        );
        return jsonResponse(
          { error: body.error, expected_bytes: exactBytes },
          body.error === "chunk_too_large" ? 413 : body.error === "request_aborted" ? 499 : 422,
        );
      }
      if (body.digest !== checksum) {
        await (leaseClient ?? pool).query(
          `UPDATE project_file_upload_chunks SET state='superseded' WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
          [key, token],
        );
        return jsonResponse({ error: "chunk_checksum_mismatch" }, 422);
      }
      if (reservationHeartbeat.lost()) {
        await (leaseClient ?? pool)
          .query(
            `UPDATE project_file_upload_chunks SET state='superseded' WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
            [key, token],
          )
          .catch(() => undefined);
        return jsonResponse({ error: "upload_session_unavailable" }, 409);
      }
      const storedBody = new Response(body.bytes).body;
      if (!storedBody) throw new Error("chunk body stream unavailable");
      const stored = await storage.put(key, storedBody, {
        contentType: "application/octet-stream",
        sizeBytes: exactBytes,
      });
      const storedHead = await storage.head(key);
      if (stored.etag !== checksum || !storedHead || storedHead.size !== exactBytes || storedHead.etag !== checksum)
        throw new Error("chunk_storage_verification_failed");
      if (reservationHeartbeat.lost()) {
        await (leaseClient ?? pool)
          .query(
            `UPDATE project_file_upload_chunks SET state='superseded' WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
            [key, token],
          )
          .catch(() => undefined);
        await storage.delete(key).catch(() => undefined);
        return jsonResponse({ error: "upload_session_unavailable" }, 409);
      }

      const finish = leaseClient ?? (await pool.connect());
      const ownsFinish = !leaseClient;
      try {
        if (ownsFinish) await finish.query("BEGIN");
        const current = await authorizedSession(finish, fileId, ctx, true);
        const attempt = await finish.query<{ state: string }>(
          `SELECT state FROM project_file_upload_chunks WHERE staging_key=$1 AND reservation_token=$2 FOR UPDATE`,
          [key, token],
        );
        if (
          !current ||
          current.state !== "uploading" ||
          Number(current.next_index) !== index ||
          Number(current.acknowledged_bytes) !== offset ||
          attempt.rows[0]?.state !== "reserved"
        ) {
          await finish.query(
            `UPDATE project_file_upload_chunks SET state='superseded' WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
            [key, token],
          );
          if (ownsFinish) await finish.query("COMMIT");
          await storage.delete(key).catch(() => undefined);
          return jsonResponse(
            {
              error: "upload_session_unavailable",
              state: current ? publicState(current.state) : "failed",
            },
            409,
          );
        }
        const nextOffset = offset + exactBytes;
        await finish.query(
          `UPDATE project_file_upload_chunks SET state='stored',stored_at=now(),lease_until=NULL WHERE staging_key=$1 AND reservation_token=$2 AND state='reserved'`,
          [key, token],
        );
        const advanced = await finish.query<UploadSessionRow>(
          `UPDATE project_file_upload_sessions
              SET acknowledged_bytes=$2,next_index=$3,updated_at=now(),
                  expires_at=LEAST(created_at+($6::integer * interval '1 millisecond'),
                                   now()+($7::integer * interval '1 millisecond'))
            WHERE id=$1 AND state='uploading' AND acknowledged_bytes=$4 AND next_index=$5 RETURNING *`,
          [current.id, nextOffset, index + 1, offset, index, UPLOAD_SESSION_TTL_MS, UPLOAD_SESSION_IDLE_MS],
        );
        if (!advanced.rows[0]) throw new Error("upload cursor fence lost");
        if (ownsFinish) await finish.query("COMMIT");
        return jsonResponse(acknowledgement(advanced.rows[0]));
      } catch (error) {
        if (ownsFinish) await finish.query("ROLLBACK").catch(() => undefined);
        await storage.delete(key).catch(() => undefined);
        throw error;
      } finally {
        if (ownsFinish) finish.release();
      }
    } catch (error) {
      await (leaseClient ?? pool)
        .query(
          `UPDATE project_file_upload_chunks SET state='superseded' WHERE staging_key=$1 AND reservation_token=$2`,
          [key, token],
        )
        .catch(() => undefined);
      await storage.delete(key).catch(() => undefined);
      throw error;
    } finally {
      await reservationHeartbeat.stop();
      await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [key]).catch(() => undefined);
      if (!leaseClient) client.release();
    }
  }

  async function complete(req: Request, ctx: ProjectAccessContext, leaseClient?: LeaseClient): Promise<Response> {
    const { fileId } = ids(req);
    const client = leaseClient ?? (await pool.connect());
    const ownsTransaction = !leaseClient;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const session = await authorizedSession(client, fileId, ctx, true);
      if (!session) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "not_found" }, 404);
      }
      // A terminal session is no longer settled by an upload protocol. The
      // worker removes the protocol marker when it activates the file, so
      // retries must be served before attempting to claim ownership again.
      if (session.state === "ready") {
        if (ownsTransaction) await client.query("COMMIT");
        return jsonResponse({
          state: "ready",
          ...(loadFile ? { file: await loadFile(fileId) } : {}),
        });
      }
      const ownership = await claimUploadProtocol(client, fileId, "chunk");
      if (!ownership?.accepted) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "upload_session_unavailable", state: publicState(session.state) }, 409);
      }
      if (["assembly_queued", "assembling"].includes(session.state)) {
        if (ownsTransaction) await client.query("COMMIT");
        return jsonResponse({ state: publicState(session.state) }, 202);
      }
      if (session.state === "uploading" && new Date(session.expires_at).getTime() <= Date.now()) {
        await client.query(
          `UPDATE project_file_upload_sessions SET state='cleanup_queued',error_code='upload_expired',updated_at=now()
            WHERE id=$1 AND state='uploading'`,
          [session.id],
        );
        if (ownsTransaction) await client.query("COMMIT");
        return jsonResponse({ error: "upload_expired" }, 410);
      }
      if (session.state !== "uploading" || Number(session.acknowledged_bytes) !== Number(session.declared_size_bytes)) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "upload_incomplete", ...acknowledgement(session) }, 409);
      }
      await client.query(
        `UPDATE project_file_upload_sessions SET state='assembly_queued',updated_at=now() WHERE id=$1 AND state='uploading'`,
        [session.id],
      );
      if (ownsTransaction) await client.query("COMMIT");
      return jsonResponse({ state: "assembly_queued" }, 202);
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }
  async function status(req: Request, ctx: ProjectAccessContext, leaseClient?: LeaseClient): Promise<Response> {
    const { fileId } = ids(req);
    const db = leaseClient ?? pool;
    const session = await authorizedSession(db, fileId, ctx, false);
    if (!session) return jsonResponse({ error: "not_found" }, 404);
    if (session.state === "uploading" && new Date(session.expires_at).getTime() <= Date.now()) {
      await db.query(
        `UPDATE project_file_upload_sessions
            SET state='cleanup_queued',error_code='upload_expired',updated_at=now()
          WHERE id=$1 AND state='uploading' AND expires_at<=now()`,
        [session.id],
      );
      return jsonResponse({
        ...acknowledgement({ ...session, state: "cleanup_queued" }),
        retryable: false,
        error_code: "upload_expired",
      });
    }
    return jsonResponse({
      ...acknowledgement(session),
      retryable: session.state === "uploading",
      ...(session.error_code ? { error_code: session.error_code } : {}),
      ...(session.state === "ready" && loadFile ? { file: await loadFile(fileId) } : {}),
    });
  }
  async function cancel(req: Request, ctx: ProjectAccessContext, leaseClient?: LeaseClient): Promise<Response> {
    const { fileId } = ids(req);
    const client = leaseClient ?? (await pool.connect());
    const ownsTransaction = !leaseClient;
    try {
      if (ownsTransaction) await client.query("BEGIN");
      const session = await authorizedSession(client, fileId, ctx, true);
      if (!session) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "not_found" }, 404);
      }
      if (session.state === "ready") {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "ready" }, 409);
      }
      const ownership = await claimUploadProtocol(client, fileId, "chunk");
      if (!ownership?.accepted) {
        if (ownsTransaction) await client.query("ROLLBACK");
        return jsonResponse({ error: "upload_session_unavailable", state: publicState(session.state) }, 409);
      }
      if (["cancelled", "expired", "failed"].includes(session.state)) {
        if (ownsTransaction) await client.query("COMMIT");
        return jsonResponse({ state: session.state });
      }
      await client.query(
        `UPDATE project_file_upload_sessions
            SET state='cancel_requested',
                fence_token=CASE WHEN state='assembling' THEN fence_token ELSE NULL END,
                lease_until=CASE WHEN state='assembling' THEN lease_until ELSE NULL END,
                updated_at=now()
          WHERE id=$1 AND state IN (${ACTIVE_STATES})`,
        [session.id],
      );
      if (ownsTransaction) await client.query("COMMIT");
      return jsonResponse({ state: "cancelling" }, 202);
    } catch (error) {
      if (ownsTransaction) await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      if (ownsTransaction) client.release();
    }
  }
  return { putChunk, complete, status, cancel };
}

export async function queueUploadCleanupForFile(db: Queryable, fileId: string, errorCode = "file_deleted") {
  await db.query(
    `UPDATE project_file_upload_sessions
        SET state='cleanup_queued',error_code=COALESCE(error_code,$2),
            fence_token=CASE WHEN state IN ('assembling','ready') THEN fence_token ELSE NULL END,
            lease_until=CASE WHEN state IN ('assembling','ready') THEN lease_until ELSE NULL END,
            updated_at=now()
      WHERE file_id=$1 AND (
        state IN (${ACTIVE_STATES}) OR (
          state='ready' AND EXISTS (
            SELECT 1 FROM project_files f
             WHERE f.id=project_file_upload_sessions.file_id AND f.upload_status='pending'
          )
        )
      )`,
    [fileId, errorCode],
  );
}
