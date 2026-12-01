import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, link, lstat, mkdir, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { DatabaseError, ForbiddenError, NotFoundError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import { AGENT_SESSION_COMPACTING_STATUS } from "@/shared/types/events.ts";
import { discoverArtifacts } from "./artifact-discovery.ts";

const log = createLogger("agent-checkpoints");

export const CHECKPOINT_PRESERVE_DIRS = [".git", "checkpoints"] as const;
const CHECKPOINT_PRESERVE_DIR_SET = new Set<string>(CHECKPOINT_PRESERVE_DIRS);

/**
 * How many most-recent checkpoints to retain per task. A checkpoint is a full workspace
 * snapshot taken after every agent turn; without a cap they accumulate without bound (the
 * snapshots are only ever read by `restoreCheckpoint`). Older ones beyond this count are
 * pruned — dir + row — after each new checkpoint and by `scripts/prune-checkpoints.ts`.
 */
export const CHECKPOINT_RETENTION_PER_TASK = 3;
/** Flag-enabled sibling chats share this one automatic-checkpoint quota. */
export const CHECKPOINT_RETENTION_PER_PROJECT = CHECKPOINT_RETENTION_PER_TASK;
export const PROJECT_CHECKPOINT_DEDUP_EVENT = "project_checkpoint_content_deduplicated";
const CHECKPOINT_DEDUP_SOURCE_LIMIT = CHECKPOINT_RETENTION_PER_PROJECT;

export interface ProjectCheckpointDedupMetrics {
  collisionCount: number;
  bytesSaved: number;
}

const projectCheckpointDedupMetrics = new Map<string, ProjectCheckpointDedupMetrics>();

export function recordProjectCheckpointDedupMetrics(projectId: string, delta: ProjectCheckpointDedupMetrics): void {
  const current = projectCheckpointDedupMetrics.get(projectId) ?? { collisionCount: 0, bytesSaved: 0 };
  projectCheckpointDedupMetrics.set(projectId, {
    collisionCount: current.collisionCount + Math.max(0, delta.collisionCount),
    bytesSaved: current.bytesSaved + Math.max(0, delta.bytesSaved),
  });
}

export function getProjectCheckpointDedupMetrics(projectId: string): ProjectCheckpointDedupMetrics {
  return projectCheckpointDedupMetrics.get(projectId) ?? { collisionCount: 0, bytesSaved: 0 };
}

/** Test-only: process-lifetime telemetry must not leak between cases. */
export function resetProjectCheckpointDedupMetricsForTest(): void {
  projectCheckpointDedupMetrics.clear();
}

export interface Checkpoint {
  id: string;
  task_id: string;
  session_id: string | null;
  parent_checkpoint_id: string | null;
  cwd_snapshot_path: string;
  preview_path: string | null;
  triggered_by: "user" | "agent" | "imported";
  note: string | null;
  created_at: Date;
}

export interface CheckpointSnapshotRef {
  id: string;
  cwd_snapshot_path: string;
}

interface CheckpointRow {
  id: string;
  task_id: string;
  session_id: string | null;
  parent_checkpoint_id: string | null;
  cwd_snapshot_path: string;
  preview_path: string | null;
  triggered_by: "user" | "agent" | "imported";
  note: string | null;
  created_at: Date;
}

export interface CreateCheckpointInput {
  id?: string;
  taskId: string;
  sessionId?: string | null;
  cwdPath: string;
  note?: string | null;
  triggeredBy?: "user" | "agent" | "imported";
  artifactsRoot?: string;
  parentCheckpointId?: string | null;
}

interface RestoreSessionRow {
  id: string;
  task_id: string;
  cwd_path: string;
  status: string;
}

const CHECKPOINT_RESTORE_ACTIVE_STATUSES = new Set([
  "queued",
  "running",
  "awaiting_user",
  AGENT_SESSION_COMPACTING_STATUS,
]);

export interface RestoreCheckpointResult {
  safetyCheckpoint: Checkpoint;
  restoredCheckpoint: Checkpoint;
  restoredFrom: Checkpoint;
}

export function rowToCheckpoint(row: CheckpointRow): Checkpoint {
  return { ...row };
}

export async function createCheckpoint(pool: PgPool, input: CreateCheckpointInput): Promise<Checkpoint> {
  const id = input.id ?? randomUUID();
  const root = resolve(input.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  const snapshotPath = join(root, "_checkpoints", input.taskId, id);
  await mkdir(snapshotPath, { recursive: true });
  await cp(input.cwdPath, snapshotPath, {
    recursive: true,
    force: true,
    filter: checkpointCopyFilter(input.cwdPath),
  });
  try {
    const dedupScope = await loadProjectCheckpointDedupSources(pool, input.taskId);
    if (dedupScope) {
      const checkpointsRoot = join(root, "_checkpoints");
      const snapshotPaths = dedupScope.snapshotPaths.filter((path) => isCheckpointSnapshotPath(checkpointsRoot, path));
      const deduplicated = await deduplicateCheckpointSnapshot(snapshotPath, snapshotPaths);
      if (deduplicated.collisionCount > 0) {
        recordProjectCheckpointDedupMetrics(dedupScope.projectId, deduplicated);
        log.info("project checkpoint content deduplicated", {
          event: PROJECT_CHECKPOINT_DEDUP_EVENT,
          project_id: dedupScope.projectId,
          collision_count: deduplicated.collisionCount,
          bytes_saved: deduplicated.bytesSaved,
        });
      }
    }
  } catch (err) {
    // Dedup is an optimization. A scan/link failure must never discard the
    // already-complete snapshot or abort the user-visible turn.
    log.warn("project checkpoint dedup failed; keeping the independent snapshot", {
      task_id: input.taskId,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    });
  }
  const discovery = await discoverArtifacts(input.cwdPath);
  const parent =
    input.parentCheckpointId !== undefined ? input.parentCheckpointId : await latestCheckpointId(pool, input.taskId);
  const inserted = await pool.query<CheckpointRow>(
    `INSERT INTO checkpoints
       (id, task_id, session_id, parent_checkpoint_id, cwd_snapshot_path, preview_path, triggered_by, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     RETURNING id, task_id, session_id, parent_checkpoint_id, cwd_snapshot_path, preview_path, triggered_by, note, created_at`,
    [
      id,
      input.taskId,
      input.sessionId ?? null,
      parent,
      snapshotPath,
      discovery.preferredPath,
      input.triggeredBy ?? "user",
      input.note ?? null,
    ],
  );
  const row = inserted.rows[0];
  if (!row) throw new DatabaseError(`checkpoint insert returned no row for task ${input.taskId}`);
  return rowToCheckpoint(row);
}

export async function restoreCheckpoint(
  pool: PgPool,
  sessionId: string,
  checkpointId: string,
  options: { artifactsRoot?: string } = {},
): Promise<RestoreCheckpointResult> {
  const session = await loadSessionForRestore(pool, sessionId);
  if (CHECKPOINT_RESTORE_ACTIVE_STATUSES.has(session.status)) {
    throw new WorkerError("Stop the agent before restoring a checkpoint", "SESSION_RUNNING", 409);
  }
  const previousStatus = session.status;

  await claimSessionForCheckpointRestore(pool, session, previousStatus);

  try {
    const checkpoint = await loadCheckpoint(pool, checkpointId);
    if (checkpoint.task_id !== session.task_id) {
      throw new ForbiddenError("Checkpoint does not belong to this agent session");
    }
    // Restore clears the live workspace before copying the snapshot in, so a row that
    // outlived its dir would wipe the user's files and then fail on the copy. Retention
    // deletes dir-first, row-second, so an interrupted prune can strand exactly such a row.
    const root = resolve(options.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
    const checkpointsRoot = join(root, "_checkpoints");
    if (
      !isCheckpointSnapshotPath(checkpointsRoot, checkpoint.cwd_snapshot_path) ||
      !(await snapshotDirExists(checkpoint.cwd_snapshot_path))
    ) {
      throw new NotFoundError("Checkpoint snapshot", checkpointId);
    }

    const safetyCheckpoint = await createCheckpoint(pool, {
      taskId: session.task_id,
      sessionId: session.id,
      cwdPath: session.cwd_path,
      note: "pre-restore safety snapshot",
      triggeredBy: "agent",
      artifactsRoot: options.artifactsRoot,
    });

    await clearWorkspaceForRestore(session.cwd_path);
    await copySnapshotToWorkspace(checkpoint.cwd_snapshot_path, session.cwd_path);

    try {
      const restoredCheckpoint = await createCheckpoint(pool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: session.cwd_path,
        note: `Restored from ${checkpoint.id}`,
        triggeredBy: "user",
        artifactsRoot: options.artifactsRoot,
        parentCheckpointId: checkpoint.id,
      });
      return { safetyCheckpoint, restoredCheckpoint, restoredFrom: checkpoint };
    } catch (err) {
      log.error("Workspace restored but failed to persist restore checkpoint history", {
        session_id: session.id,
        restored_from_checkpoint_id: checkpoint.id,
        safety_checkpoint_id: safetyCheckpoint.id,
        err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
      throw err;
    }
  } finally {
    await releaseSessionForCheckpointRestore(pool, session, previousStatus).catch((err) => {
      log.error("failed to release checkpoint restore session status", {
        session_id: session.id,
        previous_status: previousStatus,
        err: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    });
  }
}

async function claimSessionForCheckpointRestore(
  pool: PgPool,
  session: RestoreSessionRow,
  previousStatus: string,
): Promise<void> {
  const result = await pool.query<{ id: string }>(
    `UPDATE agent_sessions
        SET status = 'running', updated_at = NOW()
      WHERE id = $1
        AND status = $2
      RETURNING id`,
    [session.id, previousStatus],
  );
  if (!result.rows[0]) {
    throw new WorkerError("Stop the agent before restoring a checkpoint", "SESSION_RUNNING", 409);
  }
}

async function releaseSessionForCheckpointRestore(
  pool: PgPool,
  session: RestoreSessionRow,
  previousStatus: string,
): Promise<void> {
  await pool.query(
    `UPDATE agent_sessions
        SET status = $2, updated_at = NOW()
      WHERE id = $1
        AND status = 'running'`,
    [session.id, previousStatus],
  );
}

export async function listCheckpoints(pool: PgPool, sessionId: string): Promise<Checkpoint[]> {
  const result = await pool.query<CheckpointRow>(
    `SELECT id, task_id, session_id, parent_checkpoint_id, cwd_snapshot_path, preview_path, triggered_by, note, created_at
       FROM checkpoints
      WHERE session_id = $1
      ORDER BY created_at DESC`,
    [sessionId],
  );
  return result.rows.map(rowToCheckpoint);
}

/**
 * Trigger classes whose newest snapshot is never prunable, at any `keep`. `imported`
 * snapshots come from the legacy V1 backfill and are the only carrier of `legacy/runs/`
 * history: the live workspace only ever held `legacy/cur/`, so dropping the last one
 * destroys content that exists nowhere else. Verified on prod 2026-07-31 — of the 795
 * idle tasks, 300 had checkpoint-only files and `legacy/runs` was the sole unique dir.
 */
export const CHECKPOINT_CARRIER_TRIGGERS = ["imported"] as const;

/**
 * Auto/imported snapshots beyond the latest `keep` (oldest first) in the
 * requested task's retention scope. Flag-enabled project workspaces share one
 * project scope; flag-off/projectless tasks keep the legacy per-task scope.
 * `triggered_by = 'user'` checkpoints are explicit user intent and are NEVER
 * prunable. `keep = 0` drops even the newest agent snapshot, but the newest
 * checkpoint for every task and `CHECKPOINT_CARRIER_TRIGGERS` class survives.
 */
export async function selectPrunableCheckpoints(
  pool: PgPool,
  taskId: string,
  keep: number,
): Promise<CheckpointSnapshotRef[]> {
  const result = await pool.query<CheckpointSnapshotRef>(
    `WITH requested_task AS (
       SELECT t.id AS task_id,
              t.project_id,
              COALESCE(p.workspace_model_enabled, false) AS project_scoped
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
        WHERE t.id = $1
     ),
     scoped_checkpoints AS (
       SELECT c.id, c.task_id, c.cwd_snapshot_path, c.triggered_by, c.created_at
         FROM checkpoints c
         JOIN tasks checkpoint_task ON checkpoint_task.id = c.task_id
         CROSS JOIN requested_task requested
        WHERE c.triggered_by <> 'user'
          AND (
            (requested.project_scoped AND checkpoint_task.project_id = requested.project_id)
            OR
            (NOT requested.project_scoped AND c.task_id = requested.task_id)
          )
     )
     SELECT id, cwd_snapshot_path
       FROM scoped_checkpoints
      WHERE id NOT IN (
        SELECT id
          FROM scoped_checkpoints
         ORDER BY created_at DESC, id DESC
         LIMIT $2
      )
        AND id NOT IN (
          SELECT id
            FROM (
              SELECT id,
                     ROW_NUMBER() OVER (
                       PARTITION BY task_id, triggered_by
                       ORDER BY created_at DESC, id DESC
                     ) AS carrier_rank
                FROM scoped_checkpoints
               WHERE triggered_by = ANY($3::text[])
            ) carrier_checkpoints
           WHERE carrier_rank = 1
        )
      ORDER BY created_at ASC, id ASC`,
    [taskId, Math.max(0, keep), [...CHECKPOINT_CARRIER_TRIGGERS]],
  );
  return result.rows;
}

/**
 * Delete checkpoint snapshot dirs and their rows, one at a time. Shared by
 * normal keep-N pruning and storage-sweep rules so both paths preserve the
 * same dir-first, continue-on-error behavior. `bytesFreed` is measured before
 * each `rm` so a retention rollout is observable in the sweep logs.
 */
export async function deleteCheckpointSnapshotsAndRows(
  pool: PgPool,
  checkpoints: CheckpointSnapshotRef[],
  options: { artifactsRoot?: string } = {},
): Promise<{ deleted: number; failed: number; bytesFreed: number }> {
  const root = resolve(options.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  const checkpointsRoot = join(root, "_checkpoints");
  let deleted = 0;
  let failed = 0;
  let bytesFreed = 0;
  for (const cp of checkpoints) {
    if (!isCheckpointSnapshotPath(checkpointsRoot, cp.cwd_snapshot_path)) {
      failed += 1;
      log.warn("refusing to prune checkpoint path outside the checkpoint root", {
        checkpoint_id: cp.id,
      });
      continue;
    }
    try {
      const bytes = await snapshotDirBytes(cp.cwd_snapshot_path);
      await rm(cp.cwd_snapshot_path, { recursive: true, force: true });
      await pool.query(`DELETE FROM checkpoints WHERE id = $1`, [cp.id]);
      deleted += 1;
      bytesFreed += bytes;
    } catch (err) {
      failed += 1;
      log.warn("failed to prune checkpoint; leaving it for the next sweep", {
        checkpoint_id: cp.id,
        error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
      });
    }
  }
  return { deleted, failed, bytesFreed };
}

/**
 * Delete every prunable checkpoint in `taskId`'s retention scope (see
 * `selectPrunableCheckpoints`) — the on-disk workspace snapshot
 * (`cwd_snapshot_path`) and DB row. Each row is removed dir-first then row,
 * one at a time, so a filesystem failure cannot strand a retained checkpoint;
 * a failed row stays for the next sweep. Idempotent (`rm` with `force` ignores
 * an already-gone dir).
 */
export async function pruneTaskCheckpoints(
  pool: PgPool,
  taskId: string,
  opts: { keep?: number; artifactsRoot?: string } = {},
): Promise<{ deleted: number; bytesFreed: number }> {
  const keep = opts.keep ?? CHECKPOINT_RETENTION_PER_TASK;
  const prunable = await selectPrunableCheckpoints(pool, taskId, keep);
  const { deleted, bytesFreed } = await deleteCheckpointSnapshotsAndRows(pool, prunable, {
    artifactsRoot: opts.artifactsRoot,
  });
  return { deleted, bytesFreed };
}

interface ProjectCheckpointDedupScope {
  projectId: string;
  snapshotPaths: string[];
}

interface ProjectCheckpointDedupSourceRow {
  project_id: string;
  cwd_snapshot_path: string;
}

async function loadProjectCheckpointDedupSources(
  pool: PgPool,
  taskId: string,
): Promise<ProjectCheckpointDedupScope | null> {
  const result = await pool.query<ProjectCheckpointDedupSourceRow>(
    `/* checkpoint_dedup_sources */
     SELECT requested.project_id, c.cwd_snapshot_path
       FROM tasks requested
       JOIN projects p
         ON p.id = requested.project_id
        AND p.workspace_model_enabled IS TRUE
       JOIN tasks sibling ON sibling.project_id = requested.project_id
       JOIN checkpoints c ON c.task_id = sibling.id
      WHERE requested.id = $1
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $2`,
    [taskId, CHECKPOINT_DEDUP_SOURCE_LIMIT],
  );
  const projectId = result.rows[0]?.project_id;
  if (!projectId) return null;
  return {
    projectId,
    snapshotPaths: [...new Set(result.rows.map((row) => row.cwd_snapshot_path))],
  };
}

interface SnapshotRegularFile {
  absolutePath: string;
  mode: number;
  size: number;
}

async function deduplicateCheckpointSnapshot(
  snapshotPath: string,
  priorSnapshotPaths: string[],
): Promise<ProjectCheckpointDedupMetrics> {
  if (priorSnapshotPaths.length === 0) return { collisionCount: 0, bytesSaved: 0 };

  const priorByHashAndMode = new Map<string, SnapshotRegularFile>();
  for (const priorSnapshotPath of priorSnapshotPaths) {
    for (const file of await listSnapshotRegularFiles(priorSnapshotPath)) {
      const digest = await hashSnapshotFile(file.absolutePath);
      const key = `${digest}:${file.mode}`;
      if (!priorByHashAndMode.has(key)) priorByHashAndMode.set(key, file);
    }
  }

  let collisionCount = 0;
  let bytesSaved = 0;
  for (const file of await listSnapshotRegularFiles(snapshotPath)) {
    const digest = await hashSnapshotFile(file.absolutePath);
    const prior = priorByHashAndMode.get(`${digest}:${file.mode}`);
    if (!prior || prior.size !== file.size) continue;
    if (await replaceWithHardLink(prior.absolutePath, file.absolutePath)) {
      collisionCount += 1;
      bytesSaved += file.size;
    }
  }
  return { collisionCount, bytesSaved };
}

async function listSnapshotRegularFiles(root: string): Promise<SnapshotRegularFile[]> {
  const files: SnapshotRegularFile[] = [];

  async function walk(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(path);
        continue;
      }
      if (!entry.isFile()) continue;
      const metadata = await lstat(path);
      if (metadata.isFile()) files.push({ absolutePath: path, mode: metadata.mode, size: metadata.size });
    }
  }

  try {
    const rootMetadata = await lstat(root);
    if (!rootMetadata.isDirectory() || rootMetadata.isSymbolicLink()) return [];
    await walk(root);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  return files;
}

export function isCheckpointSnapshotPath(root: string, candidate: string): boolean {
  const rel = relative(resolve(root), resolve(candidate));
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !rel.startsWith("/");
}

async function hashSnapshotFile(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function replaceWithHardLink(sourcePath: string, destinationPath: string): Promise<boolean> {
  const source = await lstat(sourcePath);
  const destination = await lstat(destinationPath);
  if (source.dev === destination.dev && source.ino === destination.ino) return false;
  if (source.mode !== destination.mode) return false;

  const tempPath = join(dirname(destinationPath), `.${basename(destinationPath)}.dedup-${randomUUID()}`);
  try {
    await link(sourcePath, tempPath);
    await rename(tempPath, destinationPath);
    return true;
  } catch (err) {
    await unlink(tempPath).catch(() => undefined);
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EXDEV" || code === "EPERM" || code === "EACCES" || code === "ENOENT") return false;
    throw err;
  }
}

async function latestCheckpointId(pool: PgPool, taskId: string): Promise<string | null> {
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM checkpoints WHERE task_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [taskId],
  );
  return result.rows[0]?.id ?? null;
}

async function loadSessionForRestore(pool: PgPool, sessionId: string): Promise<RestoreSessionRow> {
  const result = await pool.query<RestoreSessionRow>(
    `SELECT id, task_id, cwd_path, status
       FROM agent_sessions
      WHERE id = $1`,
    [sessionId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Session", sessionId);
  return row;
}

async function loadCheckpoint(pool: PgPool, checkpointId: string): Promise<Checkpoint> {
  const result = await pool.query<CheckpointRow>(
    `SELECT id, task_id, session_id, parent_checkpoint_id, cwd_snapshot_path, preview_path, triggered_by, note, created_at
       FROM checkpoints
      WHERE id = $1`,
    [checkpointId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Checkpoint", checkpointId);
  return rowToCheckpoint(row);
}

async function snapshotDirExists(snapshotPath: string): Promise<boolean> {
  try {
    const metadata = await lstat(snapshotPath);
    return metadata.isDirectory() && !metadata.isSymbolicLink();
  } catch {
    return false;
  }
}

/** Best-effort size of a snapshot dir; a measurement failure must never block the prune. */
async function snapshotDirBytes(snapshotPath: string): Promise<number> {
  let total = 0;
  try {
    const entries = await readdir(snapshotPath, { withFileTypes: true, recursive: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        total += (await stat(join(entry.parentPath ?? snapshotPath, entry.name))).size;
      } catch {
        // entry vanished mid-walk — skip it
      }
    }
  } catch {
    return 0;
  }
  return total;
}

async function clearWorkspaceForRestore(cwdPath: string): Promise<void> {
  await mkdir(cwdPath, { recursive: true });
  const entries = await readdir(cwdPath, { withFileTypes: true });
  await Promise.all(
    entries.map(async (entry) => {
      if (CHECKPOINT_PRESERVE_DIR_SET.has(entry.name)) return;
      await rm(join(cwdPath, entry.name), { recursive: true, force: true });
    }),
  );
}

async function copySnapshotToWorkspace(snapshotPath: string, cwdPath: string): Promise<void> {
  await cp(snapshotPath, cwdPath, {
    recursive: true,
    force: true,
    filter: checkpointCopyFilter(snapshotPath),
  });
}

function checkpointCopyFilter(root: string): (src: string) => boolean {
  return (src) => {
    const rel = relative(root, src);
    if (!rel) return true;
    return !rel.split(/[\\/]+/).some((segment) => CHECKPOINT_PRESERVE_DIR_SET.has(segment));
  };
}
