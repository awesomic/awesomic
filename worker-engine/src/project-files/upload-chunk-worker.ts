import { createHash, randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { authorizeWorkspaceSyncProjection } from "@/agent/workspace-sync-admission.ts";
import {
  CHAT_ATTACHMENT_CHECKSUM_METADATA_KEY,
  CHAT_ATTACHMENT_READY_METADATA_KEY,
  CHAT_ATTACHMENT_UPLOAD_PURPOSE,
} from "@/api/lib/workspace-chat-attachment-projection.ts";
import {
  FIGMA_MIME,
  ILLUSTRATOR_NOT_PDF_COMPATIBLE,
  isIllustratorFileName,
  normalizeMimeType,
  prepareSvgUploadBytes,
  requireIllustratorPdf,
} from "@/api/routes/files-helpers.ts";
import type { PgPool } from "@/db/pool.ts";
import { FIGMA_PARSE_STATUS, FIGMA_PARSE_STATUS_KEY } from "@/figma/fig-parse-types.ts";
import { reportUploadFailure, type UploadFailure } from "@/monitoring/upload-failure-report.ts";
import { invalidateProjectContext } from "@/project-context/project-context-helpers.ts";
import {
  clearOwedDriveRows,
  inDriveMirrorProjection,
  lockProjectFilePaths,
  recordBootstrapSkippedRows,
} from "@/project-files/drive-mirror-files-store.ts";
import {
  type FilesDriveWrite,
  isProjectFilesWriteOnDrive,
  openBackgroundFilesWrite,
  resolveFolderChildDrivePath,
} from "@/project-files/drive-write-through.ts";
import { persistHeuristicForFile } from "@/project-files/folder-heuristic.ts";
import { PRIVATE_CHAT_FILE_STATUS } from "@/project-files/private-chat-files.ts";
import { UPLOAD_PROTOCOL_METADATA_KEY } from "@/project-files/upload-chunks.ts";
import {
  acquireUploadStorageLock,
  releaseUploadStorageLock,
  tryAcquireUploadStorageLock,
} from "@/project-files/upload-storage-lock.ts";
import { recordProjectActivity } from "@/projects/collaboration.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  assertProjectWorkspaceFilesMutationAllowed,
  assertProjectWorkspaceRolloutAdmissionAllowed,
} from "@/workspace-rollout/workspace-project-rollout-state.ts";

const log = createLogger("upload-chunk-worker");
export const UPLOAD_WORKER_POLL_MS = 1_000;
export const UPLOAD_WORKER_MAX_BACKOFF_MS = 10_000;
export const UPLOAD_WORKER_LEASE_MS = 60_000;
export const UPLOAD_WORKER_HEARTBEAT_MS = 20_000;
export const UPLOAD_WORKER_CONCURRENCY = 2;
export const UPLOAD_TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const UPLOAD_TERMINAL_PRUNE_BATCH = 100;

interface UploadClaim {
  session_id: string;
  file_id: string;
  project_id: string;
  uploader_id: string;
  declared_size_bytes: number | string;
  fence_token: string;
  state: "assembling" | "cleanup_queued" | "ready";
  error_code: string | null;
}

async function claimNext(pool: PgPool): Promise<UploadClaim | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const selected = await client.query<{
      id: string;
      work: "assembly" | "cleanup" | "parts";
      terminal_error: string | null;
    }>(
      `SELECT s.id,
              CASE WHEN s.state='ready' AND f.id IS NOT NULL AND f.deleted_at IS NULL
                                      AND (f.upload_status IN ('active','${PRIVATE_CHAT_FILE_STATUS}') OR
                                           (f.upload_status='pending' AND f.purpose='${CHAT_ATTACHMENT_UPLOAD_PURPOSE}'
                                            AND f.metadata->'${CHAT_ATTACHMENT_READY_METADATA_KEY}' = 'true'::jsonb))
                                      AND p.id IS NOT NULL AND p.status='active'
                   THEN 'parts'
                   WHEN s.state='uploading' AND s.expires_at <= now()
                         OR f.id IS NULL OR f.deleted_at IS NOT NULL
                         OR p.id IS NULL OR p.status <> 'active'
                   THEN 'cleanup'
                   WHEN s.state='assembly_queued' OR (s.state='assembling' AND s.lease_until < now())
                   THEN 'assembly' ELSE 'cleanup' END AS work,
              CASE WHEN s.state='uploading' AND s.expires_at <= now() THEN 'upload_expired'
                   WHEN f.id IS NULL OR f.deleted_at IS NOT NULL THEN 'file_unavailable'
                   WHEN p.id IS NULL OR p.status <> 'active' THEN 'project_unavailable'
                   ELSE s.error_code END AS terminal_error
         FROM project_file_upload_sessions s
         LEFT JOIN project_files f ON f.id=s.file_id AND f.project_id=s.project_id
         LEFT JOIN projects p ON p.id=s.project_id
        WHERE s.state='assembly_queued'
           OR (s.state='assembling' AND s.lease_until < now())
           OR (s.state IN ('cancel_requested','cleanup_queued') AND
               (s.lease_until IS NULL OR s.lease_until < now()) AND
               NOT EXISTS (
                 SELECT 1 FROM project_file_upload_chunks c
                  WHERE c.session_id=s.id AND c.state='reserved' AND c.lease_until >= now()
               ))
           OR (s.state='ready' AND s.parts_cleaned_at IS NULL AND (s.lease_until IS NULL OR s.lease_until < now()))
           OR (s.state='uploading' AND
               (s.expires_at <= now() OR f.id IS NULL OR f.deleted_at IS NOT NULL OR p.id IS NULL OR p.status <> 'active') AND
               NOT EXISTS (
                 SELECT 1 FROM project_file_upload_chunks c
                  WHERE c.session_id=s.id AND c.state='reserved' AND c.lease_until >= now()
               ))
        ORDER BY s.updated_at,s.id FOR UPDATE OF s SKIP LOCKED LIMIT 1`,
    );
    const row = selected.rows[0];
    if (!row) {
      await client.query("COMMIT");
      return null;
    }
    const token = randomUUID();
    const nextState = row.work === "assembly" ? "assembling" : row.work === "parts" ? "ready" : "cleanup_queued";
    const claimed = await client.query<UploadClaim>(
      `UPDATE project_file_upload_sessions
          SET state=$2,fence_token=$3,lease_until=now()+($4::integer * interval '1 millisecond'),
              error_code=COALESCE($5,error_code),updated_at=now()
        WHERE id=$1 RETURNING id AS session_id,file_id,project_id,uploader_id,declared_size_bytes,
              fence_token,state,error_code`,
      [row.id, nextState, token, UPLOAD_WORKER_LEASE_MS, row.work === "parts" ? null : row.terminal_error],
    );
    await client.query("COMMIT");
    return claimed.rows[0] ?? null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function startHeartbeat(pool: PgPool, claim: UploadClaim) {
  let stopped = false,
    lost = false,
    active = false;
  const beat = async () => {
    if (stopped || active) return;
    active = true;
    try {
      const result = await pool.query(
        `UPDATE project_file_upload_sessions SET lease_until=now()+($3::integer * interval '1 millisecond'),updated_at=now()
          WHERE id=$1 AND fence_token=$2 AND state=$4`,
        [claim.session_id, claim.fence_token, UPLOAD_WORKER_LEASE_MS, claim.state],
      );
      if (result.rowCount !== 1) lost = true;
      if (!lost && claim.state === "assembling")
        await pool.query(
          `UPDATE project_file_upload_assembly_attempts SET lease_until=now()+($3::integer * interval '1 millisecond'),updated_at=now()
          WHERE session_id=$1 AND fence_token=$2 AND state='writing'`,
          [claim.session_id, claim.fence_token, UPLOAD_WORKER_LEASE_MS],
        );
    } finally {
      active = false;
    }
  };
  const timer = setInterval(
    () =>
      void beat().catch(() => {
        lost = true;
      }),
    UPLOAD_WORKER_HEARTBEAT_MS,
  );
  return {
    lost: () => lost,
    async stop() {
      stopped = true;
      clearInterval(timer);
      while (active) await Bun.sleep(5);
    },
  };
}

async function partStream(pool: PgPool, storage: StorageDriver, claim: UploadClaim, heartbeat: { lost(): boolean }) {
  const parts = await pool.query<{
    chunk_index: number;
    offset_bytes: string;
    size_bytes: number;
    checksum_sha256: string;
    staging_key: string;
  }>(
    `SELECT chunk_index,offset_bytes,size_bytes,checksum_sha256,staging_key FROM project_file_upload_chunks
      WHERE session_id=$1 AND state='stored' ORDER BY chunk_index`,
    [claim.session_id],
  );
  let expectedOffset = 0;
  for (const [index, part] of parts.rows.entries()) {
    if (part.chunk_index !== index || Number(part.offset_bytes) !== expectedOffset)
      throw new Error("chunk_manifest_gap");
    expectedOffset += Number(part.size_bytes);
  }
  if (expectedOffset !== Number(claim.declared_size_bytes)) throw new Error("chunk_manifest_size_mismatch");
  let partIndex = 0;
  let streamClosed = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let partBytes = 0;
  let partHash = createHash("sha256");
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (heartbeat.lost()) throw new Error("assembly_lease_lost");
        const part = parts.rows[partIndex];
        if (!part) {
          if (!streamClosed) {
            streamClosed = true;
            controller.close();
          }
          return;
        }
        reader ??= (await storage.getStream(part.staging_key)).getReader();
        const item = await reader.read();
        if (!item.done) {
          if (item.value) {
            partBytes += item.value.byteLength;
            partHash.update(item.value);
            controller.enqueue(item.value);
            return;
          }
          continue;
        }
        reader.releaseLock();
        reader = null;
        if (partBytes !== Number(part.size_bytes)) throw new Error("chunk_storage_size_mismatch");
        if (partHash.digest("hex") !== part.checksum_sha256) throw new Error("chunk_storage_checksum_mismatch");
        partBytes = 0;
        partHash = createHash("sha256");
        partIndex += 1;
      }
    },
    async cancel(reason) {
      if (reader) await reader.cancel(reason).catch(() => undefined);
    },
  });
}

async function assemble(pool: PgPool, storage: StorageDriver, claim: UploadClaim): Promise<void> {
  const file = await pool.query<AssembledFile>(
    `SELECT mime_type, name, upload_idempotency_key, purpose, private_chat_id FROM project_files WHERE id=$1 AND project_id=$2`,
    [claim.file_id, claim.project_id],
  );
  const mime = file.rows[0]?.mime_type;
  const illustrator = isIllustratorFileName(file.rows[0]?.name ?? "");
  if (!mime) return failClaim(pool, claim, "file_unavailable", file.rows[0] ?? null);
  const candidate = `upload-candidates/${claim.session_id}/${claim.fence_token}`;
  const manifestLock = await pool.connect();
  await acquireUploadStorageLock(manifestLock, candidate);
  const heartbeat = startHeartbeat(pool, claim);
  try {
    await pool.query(
      `INSERT INTO project_file_upload_assembly_attempts(session_id,fence_token,candidate_key,state,lease_until)
       VALUES($1,$2,$3,'writing',now()+($4::integer * interval '1 millisecond'))`,
      [claim.session_id, claim.fence_token, candidate, UPLOAD_WORKER_LEASE_MS],
    );
    const source = await partStream(pool, storage, claim, heartbeat);
    const inputHash = createHash("sha256");
    let inputSize = 0;
    const hashed = source.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          inputHash.update(chunk);
          inputSize += chunk.byteLength;
          controller.enqueue(chunk);
        },
      }),
    );
    const measured = illustrator ? await requireIllustratorPdf(hashed) : hashed;
    const safeSvg = await prepareSvgUploadBytes(mime, measured);
    const safeSvgBody = safeSvg ? new Response(safeSvg).body : null;
    if (safeSvg && !safeSvgBody) throw new Error("assembly_stream_unavailable");
    const output = safeSvgBody ?? measured;
    const outputSize = safeSvg ? safeSvg.byteLength : Number(claim.declared_size_bytes);
    const put = await storage.put(candidate, output, { contentType: mime, sizeBytes: outputSize });
    if (inputSize !== Number(claim.declared_size_bytes)) throw new Error("assembly_size_mismatch");
    const expectedDigest = safeSvg ? createHash("sha256").update(safeSvg).digest("hex") : inputHash.digest("hex");
    if (heartbeat.lost()) throw new Error("assembly_lease_lost");
    const head = await storage.head(candidate);
    if (!head || head.size !== outputSize || put.etag !== expectedDigest || head.etag !== expectedDigest)
      throw new Error("assembly_verification_failed");
    await pool.query(
      `UPDATE project_file_upload_assembly_attempts SET state='stored',size_bytes=$3,checksum_sha256=$4,updated_at=now() WHERE session_id=$1 AND fence_token=$2 AND state='writing'`,
      [claim.session_id, claim.fence_token, head.size, head.etag],
    );
    const activated = await activate(pool, claim, candidate, head.size, head.etag, mime);
    if (!activated) {
      await storage.delete(candidate);
      await pool.query(
        `UPDATE project_file_upload_assembly_attempts SET state='discarded',updated_at=now() WHERE session_id=$1 AND fence_token=$2 AND state<>'activated'`,
        [claim.session_id, claim.fence_token],
      );
    }
  } catch (error) {
    await storage.delete(candidate).catch(() => undefined);
    await pool
      .query(
        `UPDATE project_file_upload_assembly_attempts SET state='discarded',updated_at=now() WHERE session_id=$1 AND fence_token=$2 AND state<>'activated'`,
        [claim.session_id, claim.fence_token],
      )
      .catch(() => undefined);
    const code = publicAssemblyError(error);
    if (code !== "assembly_lease_lost") await failClaim(pool, claim, code, file.rows[0] ?? null);
  } finally {
    await heartbeat.stop();
    await releaseUploadStorageLock(manifestLock, candidate).catch(() => undefined);
    manifestLock.release();
  }
}

async function activate(
  pool: PgPool,
  claim: UploadClaim,
  key: string,
  size: number,
  digest: string,
  mime: string,
): Promise<boolean> {
  // A Files upload on a project VM streams into a hidden temp file on the
  // Drive BEFORE the transaction: no lock is held while up to 2 GiB move. The
  // transaction re-checks that the row still names the planned path, claims a
  // name free in Files and on the Drive, and commits the row under it, owed to
  // the Drive. Only then is the temp renamed into place (`placeClaimedUpload`),
  // so a Drive file at that name is the upload's because its row claimed it
  // first, never because its bytes happen to match a file already there.
  const before = await pool.query<{
    name: string;
    parent_folder_id: string | null;
    purpose: string | null;
    private_chat_id: string | null;
    workspace_model_enabled: boolean;
  }>(
    `SELECT f.name, f.parent_folder_id, f.purpose, f.private_chat_id, p.workspace_model_enabled
       FROM project_files f JOIN projects p ON p.id = f.project_id
      WHERE f.id = $1 AND f.project_id = $2`,
    [claim.file_id, claim.project_id],
  );
  const planned = before.rows[0];
  // A DM file never touches the Drive or the project tree: it is stored and served by id only.
  const plannedPrivate = planned?.private_chat_id != null;
  const plannedChat =
    plannedPrivate || (planned?.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE && planned.workspace_model_enabled);
  // A Drive project admits the Files write even when it goes to the store
  // before the first bootstrap (`drive` null): the bootstrap then copies it.
  const filesOnDrive = planned && !plannedChat ? await isProjectFilesWriteOnDrive(claim.project_id) : false;
  // A finished upload never wakes a sleeping VM nor fails on an unreachable
  // Drive: its row is then marked owed, and the next attach copies it.
  await using filesWrite = planned && !plannedChat ? await openBackgroundFilesWrite(claim.project_id) : null;
  const drive = filesWrite?.drive ?? null;
  let owed = filesWrite?.owed === true;
  const plannedPath =
    drive && planned
      ? await resolveFolderChildDrivePath(pool, claim.project_id, planned.parent_folder_id, planned.name)
      : null;
  const staged =
    drive && plannedPath
      ? await drive
          .stageStored({ path: plannedPath, fileId: claim.file_id, storageKey: key, sizeBytes: size })
          .catch((error) => {
            log.warn("upload could not reach the Drive; it stays owed", { error: String(error) });
            owed = true;
            return null;
          })
      : null;
  const client = await pool.connect();
  let chat = false,
    privateChat = false,
    parentFolder: string | null = null,
    fileName = "",
    version: string | null = null,
    placeAt: string | null = null,
    committed = false;
  try {
    await client.query("BEGIN");
    // Claiming a free name reads the folder's Files names, probes the Drive,
    // then renames the row: no other Files writer may commit one of those names
    // in between, or this row's rename hits the unique name index. Taken before
    // any row lock, as every holder of this lock does.
    if (staged) await lockProjectFilePaths(client, claim.project_id, "exclusive");
    const session = await client.query(`SELECT * FROM project_file_upload_sessions WHERE id=$1 FOR UPDATE`, [
      claim.session_id,
    ]);
    if (session.rows[0]?.state !== "assembling" || session.rows[0]?.fence_token !== claim.fence_token) {
      await client.query("ROLLBACK");
      return false;
    }
    const project = await client.query<{ workspace_model_enabled: boolean }>(
      `SELECT workspace_model_enabled FROM projects WHERE id=$1 AND status='active' FOR KEY SHARE`,
      [claim.project_id],
    );
    if (!project.rows[0]) throw new Error("project_unavailable");
    const target = await client.query<{
      id: string;
      name: string;
      parent_folder_id: string | null;
      purpose: string | null;
      private_chat_id: string | null;
      upload_status: string;
      deleted_at: string | null;
      purge_started_at: string | null;
      workspace_model_enabled: boolean;
    }>(
      `SELECT f.id,f.name,f.parent_folder_id,f.purpose,f.private_chat_id,f.upload_status,f.deleted_at::text,
              f.purge_started_at::text,$4::boolean AS workspace_model_enabled
         FROM project_files f
        WHERE f.id=$1 AND f.project_id=$2 AND f.uploaded_by=$3 FOR UPDATE OF f`,
      [claim.file_id, claim.project_id, claim.uploader_id, project.rows[0].workspace_model_enabled],
    );
    const file = target.rows[0];
    // A purge claim (an unsent DM file the sweep is removing) ends the upload like a delete.
    if (!file || file.deleted_at || file.purge_started_at || file.upload_status !== "pending")
      throw new Error("file_unavailable");
    privateChat = file.private_chat_id !== null;
    if (privateChat !== plannedPrivate) throw new Error("file_unavailable");
    chat = file.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE && file.workspace_model_enabled;
    if (privateChat) {
      await assertProjectWorkspaceRolloutAdmissionAllowed(client, claim.project_id);
      if (file.workspace_model_enabled) await authorizeWorkspaceSyncProjection(client);
    } else if (chat) {
      await assertProjectWorkspaceRolloutAdmissionAllowed(client, claim.project_id);
      await authorizeWorkspaceSyncProjection(client);
    } else {
      if (
        plannedPath !== null &&
        plannedPath !== (await resolveFolderChildDrivePath(client, claim.project_id, file.parent_folder_id, file.name))
      ) {
        throw new Error("file_unavailable");
      }
      await assertProjectWorkspaceFilesMutationAllowed(client, claim.project_id, {
        allowUnderWorkspaceModel: filesOnDrive,
      });
      if (project.rows[0].workspace_model_enabled && !filesOnDrive)
        throw new Error("project_workspace_files_mutation_unavailable");
      if (project.rows[0].workspace_model_enabled) await authorizeWorkspaceSyncProjection(client);
    }
    parentFolder = file.parent_folder_id;
    fileName = file.name;
    if (privateChat) {
      // No version row and no Drive copy: only the DM's members read it, by id.
      await client.query(
        `UPDATE project_files SET upload_status='${PRIVATE_CHAT_FILE_STATUS}',storage_path=$2,size_bytes=$3,metadata=COALESCE(metadata,'{}'::jsonb) - $4::text WHERE id=$1 AND upload_status='pending'`,
        [claim.file_id, key, size, UPLOAD_PROTOCOL_METADATA_KEY],
      );
    } else if (chat) {
      await client.query(
        `UPDATE project_files SET storage_path=$2,size_bytes=$3,metadata=(COALESCE(metadata,'{}'::jsonb) - $5::text)||$4::jsonb WHERE id=$1 AND upload_status='pending'`,
        [
          claim.file_id,
          key,
          size,
          JSON.stringify({
            [CHAT_ATTACHMENT_READY_METADATA_KEY]: true,
            [CHAT_ATTACHMENT_CHECKSUM_METADATA_KEY]: digest,
          }),
          UPLOAD_PROTOCOL_METADATA_KEY,
        ],
      );
    } else {
      const next = await client.query<{ n: number }>(
        `SELECT COALESCE(MAX(version_number),0)+1 AS n FROM project_file_versions WHERE file_id=$1`,
        [claim.file_id],
      );
      version = randomUUID();
      await client.query(
        `INSERT INTO project_file_versions(id,file_id,version_number,storage_path,size_bytes,checksum_sha256,created_by) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [version, claim.file_id, next.rows[0]?.n ?? 1, key, size, digest, claim.uploader_id],
      );
      await client.query(
        `UPDATE project_files SET upload_status='active',storage_path=$2,size_bytes=$3,metadata=COALESCE(metadata,'{}'::jsonb) - $5::text,current_version_id=$4 WHERE id=$1 AND upload_status='pending'`,
        [claim.file_id, key, size, version, UPLOAD_PROTOCOL_METADATA_KEY],
      );
      if (normalizeMimeType(mime) === FIGMA_MIME)
        await client.query(
          `UPDATE project_files SET metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),$2::text[],to_jsonb($3::text)) WHERE id=$1`,
          [claim.file_id, [FIGMA_PARSE_STATUS_KEY], FIGMA_PARSE_STATUS.QUEUED],
        );
    }
    await client.query(
      `UPDATE project_file_upload_sessions SET state='ready',final_checksum_sha256=$2,lease_until=NULL,updated_at=now() WHERE id=$1 AND fence_token=$3 AND state='assembling'`,
      [claim.session_id, digest, claim.fence_token],
    );
    await client.query(
      `UPDATE project_file_upload_assembly_attempts SET state='activated',lease_until=NULL,updated_at=now() WHERE session_id=$1 AND fence_token=$2 AND state='stored'`,
      [claim.session_id, claim.fence_token],
    );
    if (drive && staged && plannedPath) {
      // Never replace: the Drive may hold an agent's file Files has not mirrored
      // yet, whose bytes exist nowhere else, even bytes equal to the upload's.
      // The row claims a name free in both, and stays owed until its bytes land.
      const folder = plannedPath.slice(0, -(file.name.length + 1)) || null;
      const siblings = await client.query<{ name: string }>(
        `SELECT name FROM project_files
          WHERE project_id=$1 AND id<>$2 AND parent_folder_id IS NOT DISTINCT FROM $3 AND deleted_at IS NULL`,
        [claim.project_id, claim.file_id, file.parent_folder_id],
      );
      const name = await drive
        .freeName({ folder, name: file.name, taken: siblings.rows.map((row) => row.name) })
        .catch((error) => {
          log.warn("upload could not pick a free Drive name; it stays owed", { error: String(error) });
          return null;
        });
      owed = true;
      if (name !== null) {
        placeAt = folder ? `${folder}/${name}` : name;
        if (name !== file.name) {
          fileName = name;
          await client.query(
            `UPDATE project_files SET name=$2,metadata=COALESCE(metadata,'{}'::jsonb)||jsonb_build_object('source_path',$3::text) WHERE id=$1`,
            [claim.file_id, name, placeAt],
          );
        }
      }
    }
    if (owed && version)
      await recordBootstrapSkippedRows(client, claim.project_id, [{ fileId: claim.file_id, versionId: version }]);
    await client.query("COMMIT");
    committed = true;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    if (drive && staged && !(committed && placeAt)) await drive.lease.remove(staged).catch(() => undefined);
  }
  if (drive && staged && placeAt && version) await placeClaimedUpload(pool, drive, claim, version, staged, placeAt);
  // A DM file is no project activity: the project's members must not learn it exists.
  if (!chat && !privateChat) {
    if (parentFolder)
      await persistHeuristicForFile(pool, claim.file_id, parentFolder).catch((error) =>
        log.warn("upload heuristic failed", { error: String(error) }),
      );
    await recordProjectActivity(pool, {
      projectId: claim.project_id,
      actorUserId: claim.uploader_id,
      entityKind: "file",
      entityId: claim.file_id,
      action: "uploaded",
      summary: `Uploaded file ${fileName}`,
      metadata: { version_number: 1, size_bytes: size },
    }).catch((error) => log.warn("upload activity failed", { error: String(error) }));
    invalidateProjectContext(claim.project_id);
  }
  return true;
}

/**
 * Land a committed upload's staged bytes at the path its row claimed, then drop
 * its owed mark. Under the file-path lock and only while the row still names
 * that path at that version: a rename, move or delete since leaves it owed, and
 * so does a Drive that refuses or fails the rename. Never throws: the row is
 * already active, and the next attach copies an owed row to the Drive.
 */
async function placeClaimedUpload(
  pool: PgPool,
  drive: FilesDriveWrite,
  claim: UploadClaim,
  versionId: string,
  temp: string,
  path: string,
): Promise<void> {
  try {
    await inDriveMirrorProjection(pool, async (client) => {
      await lockProjectFilePaths(client, claim.project_id, "exclusive");
      const row = await client.query<{ name: string; parent_folder_id: string | null }>(
        `SELECT name, parent_folder_id FROM project_files
          WHERE id=$1 AND current_version_id=$2 AND deleted_at IS NULL FOR UPDATE`,
        [claim.file_id, versionId],
      );
      const current = row.rows[0];
      const claimed =
        current &&
        (await resolveFolderChildDrivePath(client, claim.project_id, current.parent_folder_id, current.name)) === path;
      if (claimed && (await drive.placeStaged(temp, path)) === "renamed")
        await clearOwedDriveRows(client, claim.project_id, [{ fileId: claim.file_id, versionId }]);
    });
  } catch (error) {
    log.warn("upload could not be placed on the Drive; it stays owed", { error: String(error) });
  } finally {
    await drive.lease.remove(temp).catch(() => undefined);
  }
}

export interface AssembledFile {
  mime_type: string | null;
  name: string;
  upload_idempotency_key: string | null;
  purpose: string | null;
  private_chat_id: string | null;
}

/** Codes about what the file is: the same bytes are refused again, so they are refusals, not faults. */
const REFUSED_CONTENT_CODES = [ILLUSTRATOR_NOT_PDF_COMPATIBLE, "invalid_svg"];

/**
 * The Sentry report for an upload whose assembly failed (issue #5038). The uploader may have
 * closed the tab by now, so the worker reports it for them, under the upload-init idempotency key
 * the browser used. Plan and trial facts ride on the browser's own event for the attempt.
 */
export function assemblyUploadFailure(
  claim: Pick<UploadClaim, "file_id" | "project_id" | "uploader_id" | "declared_size_bytes">,
  errorCode: string,
  file: AssembledFile | null,
  teamId: string | null,
): UploadFailure {
  return {
    stage: "assembly",
    reason: errorCode.split(":")[0] ?? errorCode,
    refused: REFUSED_CONTENT_CODES.some((code) => errorCode.startsWith(code)),
    files: [
      { name: file?.name ?? "", mimeType: file?.mime_type ?? null, sizeBytes: Number(claim.declared_size_bytes) },
    ],
    userId: claim.uploader_id,
    teamId,
    projectId: claim.project_id,
    chatId: file?.private_chat_id ?? null,
    uploadPurpose: uploadPurposeOf(file),
    taskKind: file?.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE ? "agent" : null,
    fileId: claim.file_id,
    attemptId: file?.upload_idempotency_key ?? null,
  };
}

function uploadPurposeOf(file: AssembledFile | null): string | null {
  if (!file) return null;
  if (file.private_chat_id) return "private_chat_file";
  return file.purpose === CHAT_ATTACHMENT_UPLOAD_PURPOSE ? CHAT_ATTACHMENT_UPLOAD_PURPOSE : "project_file";
}

async function failClaim(pool: PgPool, claim: UploadClaim, errorCode: string, file: AssembledFile | null) {
  const failed = await pool.query(
    `UPDATE project_file_upload_sessions SET state='cleanup_queued',error_code=$2,lease_until=NULL,updated_at=now() WHERE id=$1 AND fence_token=$3 AND state='assembling'`,
    [claim.session_id, errorCode, claim.fence_token],
  );
  // A fenced-out worker no longer owns the claim; the one that does reports it.
  if (!failed.rowCount) return;
  const team = await pool
    .query<{ team_id: string | null }>(`SELECT team_id FROM projects WHERE id=$1`, [claim.project_id])
    .catch(() => null);
  reportUploadFailure(assemblyUploadFailure(claim, errorCode, file, team?.rows[0]?.team_id ?? null));
}

// Validator reasons the uploader may see. Anything else (e.g. a parser message
// that could quote the file) collapses to the bare code.
const PUBLIC_SVG_REASON =
  /^invalid_svg: (?:svg too large|not an svg document|disallowed construct in svg|disallowed content in style attribute|disallowed content in <style> element|file exceeds the SVG size limit|unsafe reference in (?:href|xlink:href|src)|forbidden element: [a-z]+|event handler attribute: on[a-z0-9_:-]{1,40})$/;

export function publicAssemblyError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message.startsWith("invalid_svg")) return PUBLIC_SVG_REASON.test(message) ? message : "invalid_svg";
  if (
    [
      ILLUSTRATOR_NOT_PDF_COMPATIBLE,
      "assembly_size_mismatch",
      "assembly_verification_failed",
      "assembly_lease_lost",
      "chunk_manifest_gap",
      "chunk_manifest_size_mismatch",
      "chunk_storage_size_mismatch",
      "chunk_storage_checksum_mismatch",
      "file_unavailable",
      "project_unavailable",
      "project_workspace_files_mutation_unavailable",
    ].includes(message)
  )
    return message;
  return "assembly_failed";
}

async function cleanup(pool: PgPool, storage: StorageDriver, claim: UploadClaim) {
  const heartbeat = startHeartbeat(pool, claim);
  try {
    const keys = await pool.query<{ storage_key: string }>(
      `SELECT staging_key AS storage_key FROM project_file_upload_chunks WHERE session_id=$1
         UNION SELECT candidate_key AS storage_key FROM project_file_upload_assembly_attempts WHERE session_id=$1`,
      [claim.session_id],
    );
    for (const row of keys.rows) {
      if (heartbeat.lost()) return;
      const lock = await pool.connect();
      let acquired = false;
      try {
        const locked = await tryAcquireUploadStorageLock(lock, row.storage_key);
        // A live writer retains ownership. Leave this cleanup claim
        // retryable; its lease expiry will make it claimable again.
        if (!locked) return;
        acquired = true;
        await storage.delete(row.storage_key);
      } finally {
        if (acquired) await releaseUploadStorageLock(lock, row.storage_key).catch(() => undefined);
        lock.release();
      }
    }
    if (heartbeat.lost()) return;
    await pool.query(`DELETE FROM project_file_upload_chunks WHERE session_id=$1`, [claim.session_id]);
    await pool.query(`DELETE FROM project_file_upload_assembly_attempts WHERE session_id=$1`, [claim.session_id]);
    const terminal =
      claim.error_code === "upload_expired"
        ? "expired"
        : claim.error_code && claim.error_code !== "file_deleted"
          ? "failed"
          : "cancelled";
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE project_file_upload_sessions SET state=$2,lease_until=NULL,updated_at=now() WHERE id=$1 AND fence_token=$3 AND state='cleanup_queued' RETURNING file_id`,
        [claim.session_id, terminal, claim.fence_token],
      );
      if (updated.rows[0]) {
        // Cleanup is a server-owned projection of the upload lifecycle. The
        // rollout trigger still requires the transaction-local admission
        // marker when the pending attachment belongs to shared mode.
        await authorizeWorkspaceSyncProjection(client);
        await client.query(
          `UPDATE project_files SET upload_status='failed',metadata=COALESCE(metadata,'{}'::jsonb) - $2::text WHERE id=$1 AND upload_status='pending'`,
          [claim.file_id, UPLOAD_PROTOCOL_METADATA_KEY],
        );
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await heartbeat.stop();
  }
}

async function cleanupReadyParts(pool: PgPool, storage: StorageDriver, claim: UploadClaim) {
  const heartbeat = startHeartbeat(pool, claim);
  try {
    const staging = await pool.query<{ storage_key: string }>(
      `SELECT staging_key AS storage_key FROM project_file_upload_chunks WHERE session_id=$1
       UNION ALL
       SELECT candidate_key AS storage_key FROM project_file_upload_assembly_attempts
        WHERE session_id=$1 AND state<>'activated'`,
      [claim.session_id],
    );
    for (const item of staging.rows) {
      if (heartbeat.lost()) return;
      const lock = await pool.connect();
      let acquired = false;
      try {
        const locked = await tryAcquireUploadStorageLock(lock, item.storage_key);
        if (!locked) return;
        acquired = true;
        await storage.delete(item.storage_key);
      } finally {
        if (acquired) await releaseUploadStorageLock(lock, item.storage_key).catch(() => undefined);
        lock.release();
      }
    }
    if (heartbeat.lost()) return;
    await pool.query(
      `UPDATE project_file_upload_assembly_attempts SET state='discarded',lease_until=NULL,updated_at=now()
        WHERE session_id=$1 AND state<>'activated'`,
      [claim.session_id],
    );
    await pool.query(`DELETE FROM project_file_upload_chunks WHERE session_id=$1`, [claim.session_id]);
    await pool.query(`DELETE FROM project_file_upload_assembly_attempts WHERE session_id=$1`, [claim.session_id]);
    await pool.query(
      `UPDATE project_file_upload_sessions SET parts_cleaned_at=now(),lease_until=NULL,updated_at=now()
        WHERE id=$1 AND state='ready' AND fence_token=$2`,
      [claim.session_id, claim.fence_token],
    );
  } finally {
    await heartbeat.stop();
  }
}

export async function pruneTerminalUploadManifests(pool: PgPool): Promise<number> {
  const result = await pool.query<{ id: string }>(
    `WITH expired AS (
       SELECT id FROM project_file_upload_sessions
        WHERE state IN ('ready','failed','cancelled','expired')
          AND updated_at < now()-($1::integer * interval '1 millisecond')
          AND (state<>'ready' OR parts_cleaned_at IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM project_file_upload_chunks c WHERE c.session_id=project_file_upload_sessions.id)
          AND NOT EXISTS (SELECT 1 FROM project_file_upload_assembly_attempts a WHERE a.session_id=project_file_upload_sessions.id)
        ORDER BY updated_at,id LIMIT $2
     ) DELETE FROM project_file_upload_sessions s USING expired WHERE s.id=expired.id RETURNING s.id`,
    [UPLOAD_TERMINAL_RETENTION_MS, UPLOAD_TERMINAL_PRUNE_BATCH],
  );
  return result.rowCount ?? 0;
}

export async function runUploadChunkWorkerOnce(pool: PgPool, storage: StorageDriver): Promise<boolean> {
  if ((await pruneTerminalUploadManifests(pool)) > 0) return true;
  const claim = await claimNext(pool);
  if (!claim) return false;
  if (claim.state === "assembling") await assemble(pool, storage, claim);
  else if (claim.state === "ready") await cleanupReadyParts(pool, storage, claim);
  else await cleanup(pool, storage, claim);
  return true;
}

export function startUploadChunkWorker(args: {
  pool: PgPool;
  redis?: Redis;
  storage?: StorageDriver;
  pollIntervalMs?: number;
  concurrency?: number;
}) {
  const storage = args.storage ?? getStorageDriver();
  const base = args.pollIntervalMs ?? UPLOAD_WORKER_POLL_MS;
  const concurrency = args.concurrency ?? UPLOAD_WORKER_CONCURRENCY;
  let stopped = false,
    timer: ReturnType<typeof setTimeout> | null = null,
    emptyRuns = 0,
    ticking = false;
  const running = new Set<Promise<void>>();
  const schedule = (delay: number) => {
    if (!stopped) timer = setTimeout(() => void tick(), delay);
  };
  const launch = () => {
    const promise = runUploadChunkWorkerOnce(args.pool, storage)
      .then((found) => {
        emptyRuns = found ? 0 : Math.min(emptyRuns + 1, 4);
      })
      .catch((error) => {
        emptyRuns = Math.min(emptyRuns + 1, 4);
        log.error("upload worker task failed", { error: String(error) });
      })
      .finally(() => running.delete(promise));
    running.add(promise);
  };
  const tick = async () => {
    if (stopped || ticking) return;
    ticking = true;
    try {
      while (running.size < concurrency) launch();
    } finally {
      ticking = false;
      schedule(Math.min(UPLOAD_WORKER_MAX_BACKOFF_MS, base * 2 ** emptyRuns));
    }
  };
  schedule(0);
  return {
    async shutdown() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await Promise.allSettled([...running]);
    },
  };
}
