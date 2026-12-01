/** Host-only authorization and accepted-version reads. The queue never writes a parent runtime. */
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { loadAgentTaskScope } from "@/project-files/agent-project-file-sync.ts";
import { WorkerError } from "@/shared/errors.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  type GeneratedMediaReceipt,
  generatedMediaIdentitySchema,
  parseGeneratedMediaReceipt,
} from "./agent-broker-contract.ts";
import { installGeneratedMedia, readGeneratedMediaBytes } from "./generated-media-delivery.ts";

export async function loadCanonicalGenerationScope(pool: PgPool, input: { sessionId: string; taskId: string }) {
  const scope = await loadAgentTaskScope(pool, input);
  if (
    scope.sessionId !== input.sessionId ||
    scope.taskId !== input.taskId ||
    !scope.claimedCwdPath ||
    !isAbsolute(scope.claimedCwdPath)
  ) {
    throw new WorkerError("Video generation session workspace scope is missing", "VIDEO_STUDIO_SCOPE_DENIED", 403);
  }
  if (!scope.projectId)
    throw new WorkerError(
      "This chat has no project; video generation works inside a project",
      "VIDEO_PROJECT_REQUIRED",
      400,
    );
  const owner = await pool.query<{ team_id: string }>(`SELECT team_id FROM projects WHERE id = $1`, [scope.projectId]);
  if (!owner.rows[0] || owner.rows[0].team_id !== scope.teamId) {
    throw new WorkerError("project is outside this task's team scope", "VIDEO_STUDIO_SCOPE_DENIED", 403);
  }
  return { ...scope, projectId: scope.projectId, claimedCwdPath: scope.claimedCwdPath };
}

/** What a canonical video job was asked for, enough to answer for it again. */
export interface SessionVideoJob {
  jobId: string;
  shotId: string;
  aspectRatio?: string;
  seconds?: number;
}

/**
 * This chat's own canonical video job with this id, or null. A sandboxed
 * agent told its video is still generating calls again naming the job id, and
 * that call collects the job instead of queueing (and paying for) another.
 * Scoped to the project and session the caller's token proved.
 */
export async function findSessionVideoJob(
  pool: PgPool,
  input: { projectId: string; sessionId: string; jobId: string },
): Promise<SessionVideoJob | null> {
  const result = await pool.query<{ id: string; input: unknown }>(
    `SELECT id, input FROM video_generation_jobs
      WHERE id = $1 AND project_id = $2 AND session_id = $3 AND job_type = 'video'`,
    [input.jobId, input.projectId, input.sessionId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const raw = typeof row.input === "string" ? JSON.parse(row.input) : row.input;
  const jobInput = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const shotId = typeof jobInput.shotId === "string" && jobInput.shotId ? jobInput.shotId : row.id;
  return {
    jobId: row.id,
    shotId,
    ...(typeof jobInput.aspect_ratio === "string" ? { aspectRatio: jobInput.aspect_ratio } : {}),
    ...(typeof jobInput.seconds === "number" ? { seconds: jobInput.seconds } : {}),
  };
}

export async function loadAcceptedGeneratedMedia(
  pool: PgPool,
  input: {
    sessionId: string;
    taskId: string;
    jobId: string;
    identity?: { job_id: string; file_id: string; version_id: string };
  },
): Promise<{ receipt: GeneratedMediaReceipt; storagePath: string }> {
  const scope = await loadCanonicalGenerationScope(pool, input);
  const identity = input.identity ? generatedMediaIdentitySchema.parse(input.identity) : null;
  const result = await pool.query<{
    job_id: string;
    file_id: string;
    version_id: string;
    file_path: string;
    mime_type: string;
    size_bytes: string | number;
    sha256: string;
    storage_path: string;
  }>(
    `SELECT j.id AS job_id, pf.id AS file_id, v.id AS version_id,
            pf.metadata->>'source_path' AS file_path, pf.mime_type, v.size_bytes,
            v.checksum_sha256 AS sha256, v.storage_path
       FROM video_generation_jobs j
       JOIN project_files pf ON pf.id = j.result_file_id AND pf.project_id = j.project_id
       JOIN project_file_versions v ON v.id = pf.current_version_id AND v.file_id = pf.id
      WHERE j.id = $1 AND j.session_id = $2 AND j.task_id = $3 AND j.project_id = $4
        AND j.status = 'completed' AND j.job_type IN ('video', 'image')
        AND pf.deleted_at IS NULL AND pf.upload_status = 'active'
        AND pf.metadata->>'generation_job_id' = j.id::text
        AND ($5::uuid IS NULL OR pf.id = $5) AND ($6::uuid IS NULL OR v.id = $6)`,
    [
      input.jobId,
      input.sessionId,
      input.taskId,
      scope.projectId,
      identity?.file_id ?? null,
      identity?.version_id ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row || (identity && identity.job_id !== input.jobId)) {
    throw new WorkerError(
      "Accepted generated media is unavailable for this session and version",
      "VIDEO_RESULT_UNAVAILABLE",
      409,
    );
  }
  const { storage_path: storagePath, ...raw } = row;
  return { receipt: parseGeneratedMediaReceipt({ ...raw, size_bytes: Number(row.size_bytes) }), storagePath };
}

export async function readAcceptedGeneratedMedia(
  pool: PgPool,
  input: {
    sessionId: string;
    taskId: string;
    identity: { job_id: string; file_id: string; version_id: string };
  },
  storage: StorageDriver = getStorageDriver(),
) {
  const accepted = await loadAcceptedGeneratedMedia(pool, { ...input, jobId: input.identity.job_id });
  const bytes = await readGeneratedMediaBytes(await storage.getStream(accepted.storagePath), accepted.receipt);
  return { receipt: accepted.receipt, bytes };
}

export async function assertHostGenerationWorkspace(
  pool: PgPool,
  input: {
    sessionId: string;
    taskId: string;
    workspaceCwd: string;
  },
) {
  const scope = await loadCanonicalGenerationScope(pool, input);
  if ((await realpath(scope.claimedCwdPath)) !== (await realpath(input.workspaceCwd))) {
    throw new WorkerError(
      "Video generation cwd does not match the requesting session",
      "VIDEO_STUDIO_SCOPE_DENIED",
      403,
    );
  }
}

export async function installHostGeneratedMedia(
  pool: PgPool,
  input: { sessionId: string; taskId: string; workspaceCwd: string; receipt: GeneratedMediaReceipt },
) {
  await assertHostGenerationWorkspace(pool, input);
  const { job_id, file_id, version_id } = input.receipt;
  const accepted = await readAcceptedGeneratedMedia(pool, { ...input, identity: { job_id, file_id, version_id } });
  await installGeneratedMedia(input.workspaceCwd, accepted.receipt, accepted.bytes);
}
