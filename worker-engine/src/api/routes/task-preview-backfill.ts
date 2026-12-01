import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { discoverArtifacts, discoverArtifactsFromFiles } from "@/agent/artifact-discovery.ts";
import { mimeFromPath } from "@/agent/mime-detect.ts";
import { listWorkspaceFiles, type WorkspaceFile } from "@/agent/workspace.ts";
import {
  hasTrustedWorkspaceDurableReadProvenance,
  WORKSPACE_DURABLE_READ_PROVENANCE,
  WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY,
} from "@/agent/workspace-sync.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  createProjectTreeFilesSource,
  filesArtifactDiscoveryTree,
  sessionTreeIsOnDrive,
} from "@/project-files/project-tree-files-source.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import {
  captureTaskPreview,
  createCaptureSemaphore,
  deriveContentKinds,
  hashTaskPreviewContent,
  type ReadTaskPreviewDurableFile,
  selectTaskPreviewImages,
  type TaskPreviewArtifact,
  type TaskPreviewCaptureResult,
} from "@/tools/task-preview-capture.ts";
import { realPathInside, sanitizeRel } from "./agent-cwd-paths.ts";

const log = createLogger("task-preview-backfill");

/** One list response can schedule at most this many private preview captures. */
export const MAX_TASK_PREVIEW_BACKFILL_PER_LIST_RESPONSE = 12;
/** Durable failure/blank retry throttle, including after a process restart. */
export const TASK_PREVIEW_RETRY_COOLDOWN_MS = 15 * 60 * 1000;
/** A changed artifact must settle before its stable card screenshot is refreshed. */
export const TASK_PREVIEW_MIN_STABILITY_MS = 15 * 60 * 1000;
export const MAX_CONCURRENT_TASK_PREVIEW_BACKFILLS = 2;
const MAX_DURABLE_PREVIEW_FILE_BYTES = 32 * 1024 * 1024;
/**
 * Ceiling on durable discovery candidates.
 *
 * This used to fetch `MAX + 1` rows and throw
 * `"Task preview durable discovery file limit exceeded"` when the extra row came
 * back. Because the failure was recorded as a retryable status, the 15-minute
 * cooldown re-admitted the task and it failed again — forever. Measured in
 * production 2026-08-07: two tasks in a project holding 11,941 rows carrying a
 * `source_path`, looping every 15 minutes for over a day.
 *
 * Filtering the population does not rescue that project. Of those 11,941 rows,
 * ZERO were tombstones, 11,930 had distinct source paths, and all had bytes —
 * and HTML plus images alone came to 9,405. The cap is simply smaller than a
 * long-lived project, and every long-lived project reaches it eventually.
 *
 * So the query now takes the NEWEST `MAX` candidates instead of throwing.
 * Preview wants the current artifact, so recency is the right axis; the previous
 * ordering was alphabetical, which is arbitrary with respect to that goal. Below
 * the cap the selected set is identical, so nothing changes for any project that
 * works today.
 *
 * Recency means `updated_at`, NOT `created_at`. Workspace sync repoints an
 * existing row's `current_version_id`, and `trg_project_files_updated_at`
 * (migration 056) bumps `updated_at` while `created_at` stays at first upload.
 * Ordering by creation would therefore rank a long-lived, actively edited
 * `index.html` behind every newer file. Measured on the project that triggered
 * this: 162 rows are newer than its `index.html` by `created_at`, but only 4 by
 * `updated_at`. It also matches `idx_project_files_project_updated`
 * (`project_id, updated_at DESC`), so the ordering is index-backed.
 */
export const MAX_TASK_PREVIEW_DISCOVERY_FILES = 2_000;
export const MAX_TASK_PREVIEW_DISCOVERY_ENTRIES = 4_000;
export const MAX_TASK_PREVIEW_DISCOVERY_DEPTH = 20;
const taskPreviewBackfillSemaphore = createCaptureSemaphore(MAX_CONCURRENT_TASK_PREVIEW_BACKFILLS);

type TaskPreviewQueryable = Pick<PgPool, "query">;

export interface PreviewTask {
  id: string;
  agent_session: { id: string } | null;
  preview_captured_at: Date | null;
  preview_status: "ready" | "blank" | "failed" | null;
  preview_source: "screenshot" | "collage" | "generated" | null;
  preview_source_content_hash: string | null;
  /**
   * When the backfill last looked at this preview and found nothing to capture
   * (`task_preview_screenshots.updated_at`); every capture write sets it too.
   */
  preview_checked_at: Date | null;
  /** The chat's canonical activity clock (migration 322). A capture never moves it. */
  last_activity_at: Date;
}

interface PreviewSource {
  sessionId: string;
  cwdPath: string;
  preferredPath: string | null;
  sourcePath: string;
  sourceHash: string;
  captureSource: "screenshot" | "collage";
  artifacts: readonly TaskPreviewArtifact[];
  readDurableFile?: ReadTaskPreviewDurableFile;
  /** The tree is a Drive project's Files mirror: never read its host folder. */
  treeInFiles?: boolean;
}

interface PreviewUnrenderableSource {
  unrenderable: true;
  sessionId: string;
  sourcePath: string;
  sourceHash: string;
  artifacts: readonly TaskPreviewArtifact[];
}

type PreviewSourceResolution = PreviewSource | PreviewUnrenderableSource | { deleted: true } | null;

interface PersistPreviewInput {
  taskId: string;
  sessionId: string;
  sourcePath: string;
  sourceHash: string;
  contentKinds: string[];
  capturedAt: Date;
  result: TaskPreviewCaptureResult | { status: "failed"; source: "screenshot" | "collage" };
}

export interface TaskPreviewBackfillDeps {
  now: () => Date;
  withLease: <T>(taskId: string, work: (queryable: TaskPreviewQueryable) => Promise<T>) => Promise<T | null>;
  refreshState: (task: PreviewTask, queryable: TaskPreviewQueryable) => Promise<PreviewTask>;
  resolveSource: (task: PreviewTask, queryable: TaskPreviewQueryable) => Promise<PreviewSourceResolution>;
  capture: (source: PreviewSource) => Promise<TaskPreviewCaptureResult>;
  persist: (input: PersistPreviewInput, queryable: TaskPreviewQueryable) => Promise<void>;
  persistResolutionFailure: (task: PreviewTask, capturedAt: Date, queryable: TaskPreviewQueryable) => Promise<void>;
  clearDeleted: (taskId: string, queryable: TaskPreviewQueryable) => Promise<void>;
  /** Records a check that found nothing to capture, so the list stops rescheduling it. */
  markChecked: (taskId: string, checkedAt: Date, queryable: TaskPreviewQueryable) => Promise<void>;
  warn: (event: string, fields: { taskId: string; stage?: string; error?: string }) => void;
}

export type TaskPreviewBackfillDecision =
  | "enqueued"
  | "no_session"
  | "no_preferred_path"
  | "generated"
  | "same_hash"
  | "cooldown"
  | "stability"
  | "deleted"
  | "locked";

import { previewFailureReason } from "./task-preview-failure-reason.ts";

/**
 * Decides from durable list-row state, then captures asynchronously when the
 * preferred artifact's exact bytes genuinely changed. No process-local
 * cooldown is used: blank/failed rows keep their own timestamp in PostgreSQL.
 */
export async function maybeBackfillTaskPreview(
  task: PreviewTask,
  deps: TaskPreviewBackfillDeps,
): Promise<TaskPreviewBackfillDecision> {
  if (task.preview_source === "generated") return "generated";
  if (!task.agent_session?.id) return "no_session";
  return (
    (await deps.withLease(task.id, async (queryable) => {
      const currentTask = await deps.refreshState(task, queryable);
      return maybeBackfillTaskPreviewWithLease(currentTask, deps, queryable);
    })) ?? "locked"
  );
}

async function maybeBackfillTaskPreviewWithLease(
  task: PreviewTask,
  deps: TaskPreviewBackfillDeps,
  queryable: TaskPreviewQueryable,
): Promise<TaskPreviewBackfillDecision> {
  if (task.preview_source === "generated") return "generated";
  const now = deps.now();
  const previousCapture = task.preview_captured_at?.getTime();
  const retryableFailure = task.preview_status === "blank" || task.preview_status === "failed";
  if (
    retryableFailure &&
    previousCapture !== undefined &&
    now.getTime() - previousCapture < TASK_PREVIEW_RETRY_COOLDOWN_MS
  ) {
    return "cooldown";
  }

  let source: PreviewSourceResolution;
  let sourceError: unknown;
  try {
    source = await deps.resolveSource(task, queryable);
  } catch (error) {
    sourceError = error;
    // Source discovery is also optional list work. Record its failure before
    // returning so subsequent list requests observe the same durable cooldown
    // as capture failures instead of repeating an expensive broken scan.
    try {
      await deps.persistResolutionFailure(task, now, queryable);
    } catch {
      // Preserve fail-open list behavior if the cooldown row cannot be written.
    }
    // Name the stage and the error class. Previously this logged only a task
    // id, so production failures were undiagnosable: the catch swallowed the
    // reason and the durable cooldown then hid the symptom. Measured
    // 2026-08-06, this was the ONLY failure signature in the live worker log —
    // 4 warnings in 25 minutes across 2 tasks, each retrying and failing again.
    deps.warn("task_preview_backfill_failed", {
      taskId: task.id,
      stage: "resolve_source",
      error: previewFailureReason(sourceError),
    });
    return "enqueued";
  }
  if (!source) {
    await deps.markChecked(task.id, now, queryable);
    return "no_preferred_path";
  }
  if ("deleted" in source) {
    await deps.clearDeleted(task.id, queryable);
    return "deleted";
  }
  if ("unrenderable" in source) {
    if (task.preview_source_content_hash === source.sourceHash) {
      await deps.markChecked(task.id, now, queryable);
      return "same_hash";
    }
    await deps.persist(
      {
        taskId: task.id,
        sessionId: source.sessionId,
        sourcePath: source.sourcePath,
        sourceHash: source.sourceHash,
        contentKinds: deriveContentKinds(source.artifacts),
        capturedAt: deps.now(),
        result: { status: "blank", source: "screenshot", sourcePath: source.sourcePath },
      },
      queryable,
    );
    return "no_preferred_path";
  }

  if (!retryableFailure) {
    if (task.preview_source_content_hash === source.sourceHash) {
      await deps.markChecked(task.id, now, queryable);
      return "same_hash";
    }
    if (previousCapture !== undefined && now.getTime() - previousCapture < TASK_PREVIEW_MIN_STABILITY_MS) {
      return "stability";
    }
  }

  try {
    const result = await deps.capture(source);
    await deps.persist(
      {
        taskId: task.id,
        sessionId: source.sessionId,
        sourcePath: result.sourcePath,
        sourceHash: source.sourceHash,
        contentKinds: deriveContentKinds(source.artifacts),
        capturedAt: now,
        result,
      },
      queryable,
    );
  } catch (captureError) {
    // Capture is an optional list enhancement. Persist the durable cooldown
    // state but never let a non-essential failure affect this list response.
    try {
      await deps.persist(
        {
          taskId: task.id,
          sessionId: source.sessionId,
          sourcePath: source.sourcePath,
          sourceHash: source.sourceHash,
          contentKinds: deriveContentKinds(source.artifacts),
          capturedAt: now,
          result: { status: "failed", source: source.captureSource },
        },
        queryable,
      );
    } catch {
      // The original capture failure is already non-essential; retain only a
      // non-sensitive event marker below if durable cooldown persistence fails.
    }
    deps.warn("task_preview_backfill_failed", {
      taskId: task.id,
      stage: "capture",
      error: previewFailureReason(captureError),
    });
  }
  return "enqueued";
}

const taskPreviewBackfillsInFlight = new Set<string>();

/**
 * Whether a list row can still owe a capture, judged from the row alone.
 *
 * Every chat on the page used to be scheduled, and the client refetches the
 * whole list after any response that reports scheduled work, so nearly every
 * cold boot downloaded the list twice for previews that were already current.
 *
 * The time rules are the ones `maybeBackfillTaskPreview` applies under its
 * lease: a failed row retries after its cooldown, and a ready row inside its
 * stability window cannot be recaptured. Beyond those, a ready or blank row is
 * current until its chat moves past the last look at it. `last_activity_at`
 * covers every session, message, run and chat-row write, while preview writes
 * touch only `task_preview_screenshots`, so a capture or a check never makes
 * its own chat look stale.
 */
export function taskPreviewMayNeedBackfill(task: PreviewTask, now: Date): boolean {
  if (task.preview_source === "generated" || !task.agent_session?.id) return false;
  const capturedAt = task.preview_captured_at?.getTime();
  if (task.preview_status === null || capturedAt === undefined) return true;
  const sinceCapture = now.getTime() - capturedAt;
  if (task.preview_status === "failed") return sinceCapture >= TASK_PREVIEW_RETRY_COOLDOWN_MS;
  const window = task.preview_status === "blank" ? TASK_PREVIEW_RETRY_COOLDOWN_MS : TASK_PREVIEW_MIN_STABILITY_MS;
  if (sinceCapture < window) return false;
  const lastLook = Math.max(capturedAt, task.preview_checked_at?.getTime() ?? capturedAt);
  return task.last_activity_at.getTime() > lastLook;
}

/** Starts bounded, fail-open background work and reports how many rows were scheduled. */
export function scheduleTaskPreviewBackfills(tasks: readonly PreviewTask[], deps: TaskPreviewBackfillDeps): number {
  let scheduled = 0;
  const now = deps.now();
  const candidates = tasks.filter((task) => taskPreviewMayNeedBackfill(task, now));
  const pending = candidates.filter((task) => task.preview_status !== "ready");
  const ready = candidates.filter((task) => task.preview_status === "ready");
  const fairCandidates: PreviewTask[] = [];
  for (let index = 0; index < Math.max(pending.length, ready.length); index += 1) {
    const pendingTask = pending[index];
    const readyTask = ready[index];
    if (pendingTask) fairCandidates.push(pendingTask);
    if (readyTask) fairCandidates.push(readyTask);
  }
  for (const task of fairCandidates) {
    if (scheduled >= MAX_TASK_PREVIEW_BACKFILL_PER_LIST_RESPONSE) break;
    if (taskPreviewBackfillsInFlight.has(task.id)) continue;
    scheduled += 1;
    taskPreviewBackfillsInFlight.add(task.id);
    void runScheduledTaskPreviewBackfill(task, deps)
      .catch((error) => {
        // This is the outer safety net for failures outside the two handled
        // source/capture stages. Keep the list fail-open, but retain the same
        // bounded reason contract so an unhandled warning is actionable.
        deps.warn("task_preview_backfill_unhandled", {
          taskId: task.id,
          stage: "backfill",
          error: previewFailureReason(error),
        });
      })
      .finally(() => taskPreviewBackfillsInFlight.delete(task.id));
  }
  return scheduled;
}

async function runScheduledTaskPreviewBackfill(task: PreviewTask, deps: TaskPreviewBackfillDeps): Promise<void> {
  await taskPreviewBackfillSemaphore.acquire();
  try {
    await maybeBackfillTaskPreview(task, deps);
  } finally {
    taskPreviewBackfillSemaphore.release();
  }
}

export function createTaskPreviewBackfillDeps(
  pool: PgPool,
  storage: StorageDriver = getStorageDriver(),
): TaskPreviewBackfillDeps {
  const artifactsDir = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
  return {
    now: () => new Date(),
    withLease: (taskId, work) => withTaskPreviewLease(pool, taskId, work),
    refreshState: (task, queryable) => refreshTaskPreviewState(task, queryable),
    resolveSource: (task, queryable) => resolveTaskPreviewSource(queryable, storage, task),
    capture: async (source) =>
      captureTaskPreview({
        sessionId: source.sessionId,
        cwdPath: source.cwdPath,
        relPath: source.preferredPath,
        artifacts: source.artifacts,
        readDurableFile: source.readDurableFile,
        treeInFiles: source.treeInFiles,
      }),
    persist: async (input, queryable) => persistTaskPreview(queryable, artifactsDir, input),
    persistResolutionFailure: async (task, capturedAt, queryable) =>
      persistTaskPreviewResolutionFailure(queryable, task, capturedAt),
    clearDeleted: async (taskId, queryable) => clearDeletedTaskPreview(queryable, artifactsDir, taskId),
    markChecked: async (taskId, checkedAt, queryable) => markTaskPreviewChecked(queryable, taskId, checkedAt),
    warn: (event, fields) => log.warn(event, { task_id: fields.taskId, stage: fields.stage, error: fields.error }),
  };
}

/** Only an existing row is touched: inserting one would end a new chat's live-preview bridge. */
export async function markTaskPreviewChecked(
  pool: TaskPreviewQueryable,
  taskId: string,
  checkedAt: Date,
): Promise<void> {
  await pool.query(`UPDATE task_preview_screenshots SET updated_at = $2 WHERE task_id = $1`, [taskId, checkedAt]);
}

export async function persistTaskPreviewResolutionFailure(
  pool: TaskPreviewQueryable,
  task: PreviewTask,
  capturedAt: Date,
): Promise<void> {
  const sessionId = task.agent_session?.id;
  if (!sessionId) return;
  await pool.query(
    `INSERT INTO task_preview_screenshots (
       task_id, agent_session_id, source_path, thumbnail_url, status, captured_at, updated_at,
       source, source_content_hash, content_kinds, last_good_thumbnail_url
     ) VALUES ($1, $2, '__task_preview_resolution_failed__', NULL, 'failed', $3, $3,
               'screenshot', '__task_preview_resolution_failed__', '{}'::text[], NULL)
     ON CONFLICT (task_id) DO UPDATE SET
       status = 'failed',
       captured_at = EXCLUDED.captured_at,
       updated_at = EXCLUDED.updated_at`,
    [task.id, sessionId, capturedAt],
  );
}

export async function withTaskPreviewLease<T>(
  pool: PgPool,
  taskId: string,
  work: (queryable: TaskPreviewQueryable) => Promise<T>,
): Promise<T | null> {
  const client = await pool.connect();
  let acquired = false;
  try {
    const result = await client.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_lock(hashtextextended('task-preview:' || $1, 0)) AS acquired`,
      [taskId],
    );
    acquired = result.rows[0]?.acquired === true;
    if (!acquired) return null;
    return await work(client as unknown as TaskPreviewQueryable);
  } finally {
    let releaseError: Error | undefined;
    if (acquired) {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtextextended('task-preview:' || $1, 0))`, [taskId]);
      } catch (error) {
        releaseError = error instanceof Error ? error : new Error("Task preview advisory unlock failed");
      }
    }
    client.release(releaseError);
  }
}

async function refreshTaskPreviewState(task: PreviewTask, queryable: TaskPreviewQueryable): Promise<PreviewTask> {
  const result = await queryable.query(
    `SELECT status, source, captured_at, source_content_hash
       FROM task_preview_screenshots
      WHERE task_id = $1`,
    [task.id],
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  return {
    ...task,
    preview_captured_at: row?.captured_at instanceof Date ? row.captured_at : null,
    preview_status: row?.status === "ready" || row?.status === "blank" || row?.status === "failed" ? row.status : null,
    preview_source:
      row?.source === "screenshot" || row?.source === "collage" || row?.source === "generated" ? row.source : null,
    preview_source_content_hash: typeof row?.source_content_hash === "string" ? row.source_content_hash : null,
  };
}

interface DurablePreviewRow {
  source_path: string | null;
  storage_path: string | null;
  mime_type: string | null;
  size_bytes: number | string | null;
  metadata: unknown;
  deleted_at: Date | null;
}

/**
 * Rows for ONE source path, tombstones included.
 *
 * Discovery's main query is active-only: a soft delete bumps `updated_at`
 * through `trg_project_files_updated_at`, so a bulk deletion would otherwise
 * fill the recency-ordered cap with tombstones and crowd out a live artifact
 * sitting just below it — reintroducing the permanent-failure this fix removes.
 * Deletion detection still needs to see tombstones, so it asks for only the
 * selected path(s) rather than paying for them project-wide.
 */
async function durableRowsForSourcePaths(
  pool: TaskPreviewQueryable,
  projectId: string | null,
  sourcePaths: readonly string[],
): Promise<DurablePreviewRow[]> {
  if (!projectId) return [];
  const uniqueSourcePaths = [...new Set(sourcePaths.filter((path) => path.length > 0))];
  if (uniqueSourcePaths.length === 0) return [];
  const result = await pool.query<DurablePreviewRow>(
    `SELECT pf.metadata ->> 'source_path' AS source_path,
            pfv.storage_path, pf.mime_type, pfv.size_bytes, pf.metadata, pf.deleted_at
       FROM project_files pf
       LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
      WHERE pf.project_id = $1
        AND pf.metadata ->> 'source_path' = ANY($2::text[])
      ORDER BY pf.metadata ->> 'source_path', pf.updated_at DESC, pf.id DESC`,
    [projectId, uniqueSourcePaths],
  );
  return result.rows;
}

/**
 * Neutral result for a disk scan that could not complete. Discovery then rests on
 * the durable rows alone, which is strictly better than failing the whole turn.
 */
const EMPTY_DISK_DISCOVERY: Awaited<ReturnType<typeof discoverArtifacts>> = {
  previews: [],
  downloads: [],
  items: [],
  preferredPath: null,
  preferredDownloadPath: null,
  preferredItem: null,
  manifestPreferredPath: null,
};

export async function resolveTaskPreviewSource(
  pool: TaskPreviewQueryable,
  storage: StorageDriver,
  task: PreviewTask,
): Promise<PreviewSourceResolution> {
  const sessionId = task.agent_session?.id;
  if (!sessionId) return null;
  const sessionResult = await pool.query<{
    id: string;
    cwd_path: string;
    project_id: string | null;
    previous_source_path: string | null;
  }>(
    `SELECT s.id, s.cwd_path, t.project_id, tps.source_path AS previous_source_path
       FROM agent_sessions s
       JOIN tasks t ON t.id = s.task_id
       LEFT JOIN task_preview_screenshots tps ON tps.task_id = t.id
      WHERE s.id = $1 AND s.task_id = $2
      LIMIT 1`,
    [sessionId, task.id],
  );
  const session = sessionResult.rows[0];
  if (!session) return null;

  const allDurableRows = session.project_id
    ? (
        await pool.query<DurablePreviewRow>(
          `SELECT pf.metadata ->> 'source_path' AS source_path,
                  pfv.storage_path, pf.mime_type, pfv.size_bytes, pf.metadata, pf.deleted_at
             FROM project_files pf
             LEFT JOIN project_file_versions pfv ON pfv.id = pf.current_version_id
            WHERE pf.project_id = $1
              AND pf.metadata ->> 'source_path' IS NOT NULL
              AND pf.metadata ->> $2 = ANY($3::text[])
              AND pf.deleted_at IS NULL
              AND pfv.storage_path IS NOT NULL
            ORDER BY pf.updated_at DESC, pf.id DESC
            LIMIT $4`,
          [
            session.project_id,
            WORKSPACE_DURABLE_READ_PROVENANCE_METADATA_KEY,
            Object.values(WORKSPACE_DURABLE_READ_PROVENANCE),
            MAX_TASK_PREVIEW_DISCOVERY_FILES,
          ],
        )
      ).rows
    : [];
  const trustedDurableRows = allDurableRows.filter((row) => {
    if (!row.source_path || !hasTrustedWorkspaceDurableReadProvenance(row.metadata)) {
      return false;
    }
    try {
      return sanitizeRel(session.cwd_path, row.source_path) === row.source_path;
    } catch {
      return false;
    }
  });
  const activeDurablePathCounts = new Map<string, number>();
  for (const row of trustedDurableRows) {
    if (row.deleted_at === null && row.storage_path) {
      activeDurablePathCounts.set(
        row.source_path as string,
        (activeDurablePathCounts.get(row.source_path as string) ?? 0) + 1,
      );
    }
  }
  const durableRows = trustedDurableRows.filter(
    (row) =>
      row.deleted_at === null &&
      Boolean(row.storage_path) &&
      activeDurablePathCounts.get(row.source_path as string) === 1,
  );
  const durableByPath = new Map(durableRows.map((row) => [row.source_path as string, row]));
  const durableFiles: WorkspaceFile[] = durableRows.map((row) => ({
    path: row.source_path as string,
    size: Number(row.size_bytes ?? 0),
    mimeType: row.mime_type ?? "application/octet-stream",
    mtimeMs: 0,
  }));
  // A Drive project's host folder is empty or a frozen old copy: its tree is read from Files.
  const filesTree =
    session.project_id && (await sessionTreeIsOnDrive(session.project_id, session.cwd_path))
      ? createProjectTreeFilesSource(pool, storage, session.project_id)
      : null;
  const listTreeFiles = (options: Parameters<typeof listWorkspaceFiles>[1]) =>
    filesTree
      ? filesTree.list({ maxFiles: MAX_TASK_PREVIEW_DISCOVERY_FILES }).then((files) => {
          if (options?.requireComplete && files.length >= MAX_TASK_PREVIEW_DISCOVERY_FILES) {
            throw new Error("project files over the preview discovery cap");
          }
          return files;
        })
      : listWorkspaceFiles(session.cwd_path, options);
  const [diskDiscovery, completeDiskFiles] = await Promise.all([
    // Degrade, do not throw. A workspace above the scan caps raises
    // WorkspaceScanLimitError, and because a preview failure is recorded as a
    // RETRYABLE status the 15-minute cooldown re-admits the task and it fails
    // again, forever. Measured in production 2026-08-10: three tasks looping on
    // `other (35 chars)` — the exact shape #1677 removed from the durable query
    // and left here. Durable discovery can still find the artifact, so an
    // oversized disk tree must not take the whole resolution down with it.
    discoverArtifacts(session.cwd_path, {
      fileListOptions: {
        maxFiles: MAX_TASK_PREVIEW_DISCOVERY_FILES,
        maxEntries: MAX_TASK_PREVIEW_DISCOVERY_ENTRIES,
        maxDepth: MAX_TASK_PREVIEW_DISCOVERY_DEPTH,
      },
      ...(filesTree
        ? { tree: filesArtifactDiscoveryTree(filesTree, { maxFiles: MAX_TASK_PREVIEW_DISCOVERY_FILES }) }
        : {}),
    }).catch(() => EMPTY_DISK_DISCOVERY),
    listTreeFiles({
      requireComplete: true,
      maxFiles: MAX_TASK_PREVIEW_DISCOVERY_FILES,
      maxEntries: MAX_TASK_PREVIEW_DISCOVERY_ENTRIES,
      maxDepth: MAX_TASK_PREVIEW_DISCOVERY_DEPTH,
    }).catch(() => null),
  ]);
  const diskFiles =
    completeDiskFiles ??
    // Same reasoning as above: the `requireComplete` attempt on line ~461 is
    // already guarded, and this fallback must be too or the guard above is moot.
    (await listTreeFiles({
      maxFiles: MAX_TASK_PREVIEW_DISCOVERY_FILES,
      maxEntries: MAX_TASK_PREVIEW_DISCOVERY_ENTRIES,
      maxDepth: MAX_TASK_PREVIEW_DISCOVERY_DEPTH,
    }).catch(() => [] as WorkspaceFile[]));
  const durableDiscovery = discoverArtifactsFromFiles(durableFiles);
  const artifacts = mergePreviewArtifacts(
    diskDiscovery.items,
    durableDiscovery.items,
    artifactCandidatesFromFiles(durableFiles),
    artifactCandidatesFromFiles(diskFiles),
  );
  const preferredPath = diskDiscovery.preferredPath ?? durableDiscovery.preferredPath;
  const imageSelection = selectTaskPreviewImages(artifacts);
  const sourcePaths = preferredPath ? [preferredPath] : [...imageSelection.paths];

  if (sourcePaths.length === 0) {
    if (
      session.previous_source_path &&
      (await isDeletedPreviewSource(
        session.cwd_path,
        session.previous_source_path,
        diskFiles,
        completeDiskFiles !== null,
        // The discovery query above is active-only so the cap measures usable
        // candidates. Deletion detection still needs tombstones, so fetch just
        // the selected path(s) instead of carrying every tombstone in the
        // project through the cap.
        await durableRowsForSourcePaths(pool, session.project_id, session.previous_source_path.split("|")),
      ))
    ) {
      return { deleted: true };
    }
    if (completeDiskFiles === null && trustedDurableRows.length === 0) return null;
    const catalog = artifacts
      .map((artifact) => `${artifact.path}\0${artifact.mimeType ?? ""}`)
      .sort()
      .join("\0");
    const sourcePath = "__task_preview_unrenderable__";
    return {
      unrenderable: true,
      sessionId: session.id,
      sourcePath,
      sourceHash: hashTaskPreviewContent(sourcePath, Buffer.from(catalog)),
      artifacts,
    };
  }

  const readDurableFile: ReadTaskPreviewDurableFile = async (safePath) => {
    if (filesTree) {
      const bytes = await filesTree.read(safePath, MAX_DURABLE_PREVIEW_FILE_BYTES);
      return bytes ? { bytes, mimeType: mimeFromPath(safePath) } : null;
    }
    const row = durableByPath.get(safePath);
    if (!row?.storage_path) return null;
    const bytes = await readDurableBytes(storage, row.storage_path, Number(row.size_bytes ?? 0));
    if (!bytes) return null;
    return { bytes, mimeType: row.mime_type };
  };
  const componentHashes: string[] = [];
  for (const path of sourcePaths) {
    const bytes = await readPreviewSourceBytes(session.cwd_path, path, readDurableFile, filesTree !== null);
    if (!bytes) return null;
    componentHashes.push(hashTaskPreviewContent(path, bytes));
  }
  const sourcePath = sourcePaths.join("|");
  return {
    sessionId: session.id,
    cwdPath: session.cwd_path,
    preferredPath,
    sourcePath,
    sourceHash: hashTaskPreviewContent(sourcePath, Buffer.from(componentHashes.join("\0"))),
    captureSource: !preferredPath && imageSelection.kind === "collage" ? "collage" : "screenshot",
    artifacts,
    readDurableFile,
    ...(filesTree ? { treeInFiles: true } : {}),
  };
}

function mergePreviewArtifacts(...groups: ReadonlyArray<readonly TaskPreviewArtifact[]>): TaskPreviewArtifact[] {
  const byPath = new Map<string, TaskPreviewArtifact>();
  for (const group of groups) {
    for (const artifact of group) byPath.set(artifact.path, artifact);
  }
  return [...byPath.values()];
}

function artifactCandidatesFromFiles(files: readonly WorkspaceFile[]): TaskPreviewArtifact[] {
  return files
    .filter(
      (file) =>
        file.size > 0 &&
        file.path !== "brief.md" &&
        file.path !== "design.md" &&
        file.path !== "somic-artifacts.json" &&
        !file.path.startsWith("legacy/runs/"),
    )
    .map((file) => ({ path: file.path, mimeType: file.mimeType }));
}

async function readPreviewSourceBytes(
  cwdPath: string,
  sourcePath: string,
  readDurableFile: ReadTaskPreviewDurableFile,
  treeInFiles = false,
): Promise<Buffer | null> {
  let safePath: string;
  try {
    safePath = sanitizeRel(cwdPath, sourcePath);
  } catch {
    return null;
  }
  if (treeInFiles) return (await readDurableFile(safePath))?.bytes ?? null;
  try {
    const realPath = await realPathInside(cwdPath, resolve(cwdPath, safePath));
    return await readBoundedDiskFile(realPath);
  } catch {
    return (await readDurableFile(safePath))?.bytes ?? null;
  }
}

async function readBoundedDiskFile(path: string): Promise<Buffer | null> {
  const handle = await open(path, "r");
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.size > MAX_DURABLE_PREVIEW_FILE_BYTES) return null;
    const bytes = Buffer.alloc(metadata.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const result = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    return offset === bytes.byteLength ? bytes : null;
  } finally {
    await handle.close();
  }
}

async function readDurableBytes(
  storage: StorageDriver,
  storagePath: string,
  expectedSize: number,
): Promise<Buffer | null> {
  try {
    const head = await storage.head(storagePath).catch(() => null);
    if (!head || head.size !== expectedSize || head.size > MAX_DURABLE_PREVIEW_FILE_BYTES) return null;
    const reader = (await storage.getStream(storagePath)).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > expectedSize) {
          await reader.cancel().catch(() => undefined);
          return null;
        }
        chunks.push(next.value);
      }
    } finally {
      reader.releaseLock();
    }
    return total === expectedSize ? Buffer.concat(chunks) : null;
  } catch {
    return null;
  }
}

async function isDeletedPreviewSource(
  cwdPath: string,
  previousSourcePath: string,
  diskFiles: readonly WorkspaceFile[],
  diskSnapshotComplete: boolean,
  durableRows: readonly DurablePreviewRow[],
): Promise<boolean> {
  const previousPaths = previousSourcePath.split("|");
  const diskRootExists = await stat(cwdPath)
    .then((entry) => entry.isDirectory())
    .catch(() => false);
  const diskPaths = new Set(diskFiles.map((file) => file.path));
  if (diskRootExists && diskSnapshotComplete && previousPaths.every((path) => !diskPaths.has(path))) return true;
  const tombstonedPaths = new Set(
    durableRows.filter((row) => row.deleted_at !== null).map((row) => row.source_path as string),
  );
  return previousPaths.length > 0 && previousPaths.every((path) => tombstonedPaths.has(path));
}

export async function clearDeletedTaskPreview(
  pool: TaskPreviewQueryable,
  artifactsDir: string,
  taskId: string,
): Promise<void> {
  await pool.query(
    `UPDATE task_preview_screenshots
        SET thumbnail_url = NULL,
            last_good_thumbnail_url = NULL,
            status = 'failed',
            captured_at = now(),
            updated_at = now()
      WHERE task_id = $1`,
    [taskId],
  );
  await unlink(resolve(artifactsDir, "task-previews", `${taskId}.jpg`)).catch((error: unknown) => {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
  });
}

export async function persistTaskPreview(
  pool: TaskPreviewQueryable,
  artifactsDir: string,
  input: PersistPreviewInput,
): Promise<void> {
  const thumbnailUrl = `/artifacts/task-previews/${input.taskId}.jpg`;
  if (input.result.status === "ready") {
    const previousJpeg = await readExistingTaskPreviewJpeg(artifactsDir, input.taskId);
    await writeTaskPreviewJpegAtomically(artifactsDir, input.taskId, input.result.jpeg);
    try {
      await pool.query(
        `INSERT INTO task_preview_screenshots (
         task_id, agent_session_id, source_path, thumbnail_url, status, captured_at, updated_at,
         source, source_content_hash, content_kinds, last_good_thumbnail_url
       ) VALUES ($1, $2, $3, $4, 'ready', $5, $5, $6, $7, $8::text[], $4)
       ON CONFLICT (task_id) DO UPDATE SET
         agent_session_id = EXCLUDED.agent_session_id,
         source_path = EXCLUDED.source_path,
         thumbnail_url = EXCLUDED.thumbnail_url,
         status = EXCLUDED.status,
         captured_at = EXCLUDED.captured_at,
         updated_at = EXCLUDED.updated_at,
         source = EXCLUDED.source,
         source_content_hash = EXCLUDED.source_content_hash,
         content_kinds = EXCLUDED.content_kinds,
         last_good_thumbnail_url = EXCLUDED.last_good_thumbnail_url`,
        [
          input.taskId,
          input.sessionId,
          input.sourcePath,
          thumbnailUrl,
          input.capturedAt,
          input.result.source,
          input.sourceHash,
          input.contentKinds,
        ],
      );
    } catch (error) {
      try {
        await restoreTaskPreviewJpeg(artifactsDir, input.taskId, previousJpeg);
      } catch (restoreError) {
        throw new AggregateError([error, restoreError], "Task preview DB write failed and JPEG rollback failed");
      }
      throw error;
    }
    return;
  }

  await pool.query(
    `INSERT INTO task_preview_screenshots (
       task_id, agent_session_id, source_path, thumbnail_url, status, captured_at, updated_at,
       source, source_content_hash, content_kinds, last_good_thumbnail_url
     ) VALUES ($1, $2, $3, NULL, $4, $5, $5, $6, $7, $8::text[], NULL)
     ON CONFLICT (task_id) DO UPDATE SET
       agent_session_id = EXCLUDED.agent_session_id,
       source_path = EXCLUDED.source_path,
       status = EXCLUDED.status,
       captured_at = EXCLUDED.captured_at,
       updated_at = EXCLUDED.updated_at,
       source = EXCLUDED.source,
       source_content_hash = EXCLUDED.source_content_hash,
       content_kinds = EXCLUDED.content_kinds`,
    [
      input.taskId,
      input.sessionId,
      input.sourcePath,
      input.result.status,
      input.capturedAt,
      input.result.source,
      input.sourceHash,
      input.contentKinds,
    ],
  );
}

async function writeTaskPreviewJpegAtomically(artifactsDir: string, taskId: string, jpeg: Buffer): Promise<void> {
  const previewDir = resolve(artifactsDir, "task-previews");
  await mkdir(previewDir, { recursive: true });
  const destination = resolve(previewDir, `${taskId}.jpg`);
  const temporary = resolve(previewDir, `.${taskId}.${crypto.randomUUID()}.tmp`);
  await writeFile(temporary, jpeg);
  await rename(temporary, destination);
}

async function readExistingTaskPreviewJpeg(artifactsDir: string, taskId: string): Promise<Buffer | null> {
  try {
    return await readFile(resolve(artifactsDir, "task-previews", `${taskId}.jpg`));
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
    throw error;
  }
}

async function restoreTaskPreviewJpeg(
  artifactsDir: string,
  taskId: string,
  previousJpeg: Buffer | null,
): Promise<void> {
  if (previousJpeg) {
    await writeTaskPreviewJpegAtomically(artifactsDir, taskId, previousJpeg);
    return;
  }
  await unlink(resolve(artifactsDir, "task-previews", `${taskId}.jpg`)).catch((error: unknown) => {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error;
  });
}
