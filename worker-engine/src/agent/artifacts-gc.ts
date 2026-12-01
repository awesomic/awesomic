/**
 * Artifacts GC daemon — the automated disk-hygiene backstop for the
 * `somic_artifacts` volume. Two sweeps, both reclaiming artifact bytes that
 * nothing else removes:
 *
 *  A) Orphan-dir reconciliation — `rm -rf` top-level `artifacts/{id}` and
 *     `artifacts/_checkpoints/{id}` directories whose id no longer maps to any
 *     `tasks` / `runs` / `agent_sessions` row. These leak when a task delete's
 *     best-effort `rm` in the DELETE handler fails (notably under the very
 *     disk-full condition we guard against), or when rows are dropped outside
 *     that route (direct SQL, admin scripts, the frozen legacy `runs` table).
 *     Prod 2026-07-04: 557 top-level + 7 checkpoint orphan dirs = 8G.
 *
 *  B) Age-based checkpoint retention — for tasks idle longer than
 *     `idleDays`, prune their non-user snapshots down to `keep` via
 *     `pruneTaskCheckpoints` (row + dir together, so the UI never lists a
 *     checkpoint whose snapshot is gone). The per-turn cap-3 prune only fires
 *     on LIVE tasks (after a turn), so a task that stops generating keeps its
 *     snapshots forever. Prod 2026-07-04: 586 idle tasks = 16G.
 *
 * Mirrors `imports/orphan-sweep.ts` (daemon shape) and the sandbox reaper
 * (main.ts §14b): a production feature must not depend on a human remembering
 * to run `scripts/prune-checkpoints.ts`. That CLI stays the manual/dry-run
 * entry; this daemon is the always-on backstop.
 *
 * SAFETY (orphan sweep):
 *   - Only UUID-named top-level dirs are candidates, so the reserved subtrees
 *     (`_checkpoints`, `_imports`, `projects`, `deploys`, `gallery`) are
 *     structurally excluded — a reserved name can never match `UUID_RE`.
 *   - The valid id-set is read fresh on every tick, immediately before the rm.
 *   - Only dirs whose mtime is older than `graceMs` are removed, so a task
 *     mid-first-turn (dir created before its row commits) is never swept.
 */

import { lstat, readdir, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { createLogger } from "@/shared/logger.ts";
import { CHAT_CONTEXT_STORE_DIRECTORY } from "./chat-context-paths.ts";
import {
  CHECKPOINT_RETENTION_PER_PROJECT,
  CHECKPOINT_RETENTION_PER_TASK,
  getProjectCheckpointDedupMetrics,
  isCheckpointSnapshotPath,
  pruneTaskCheckpoints,
} from "./checkpoints.ts";
import {
  HOST_RESEED_RECORD_STORE_DIRECTORY,
  PROJECT_DRIVE_RECORD_STORE_DIRECTORY,
} from "./workspace-platform-files.ts";

const log = createLogger("artifacts-gc");

/** Canonical lowercase UUID v4 shape — the naming scheme of every task/run/checkpoint dir. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Named non-UUID subtrees of `artifacts/` that must never be swept. Defense in
 * depth only: none of these match `UUID_RE`, so `isOrphanArtifactDir` already
 * excludes them — this set makes the intent explicit and survives a future
 * relaxation of the name filter.
 */
export const ARTIFACT_GC_RESERVED_DIRS: ReadonlySet<string> = new Set([
  "_checkpoints",
  ARTIFACT_PATHS.IMPORTS_DIR, // "_imports"
  "projects",
  "deploys",
  "gallery",
  CHAT_CONTEXT_STORE_DIRECTORY,
  PROJECT_DRIVE_RECORD_STORE_DIRECTORY,
  HOST_RESEED_RECORD_STORE_DIRECTORY,
  ARTIFACT_PATHS.MEDIA_REQUEST_REPLAY_DIR,
]);

const DEFAULT_INTERVAL_MS = 60 * 60 * 1000; // 1h
const DEFAULT_GRACE_MS = 2 * 60 * 60 * 1000; // 2h — wider than any single agent turn
const DEFAULT_IDLE_DAYS = 30;
const DEFAULT_IDLE_KEEP = 1;
const DEFAULT_PROJECT_STORAGE_MAX_ENTRIES = 50_000;

export const PROJECT_STORAGE_SOAK_EVENT = "workspace_project_storage_soak";
export const PROJECT_STORAGE_TELEMETRY_FIELDS = {
  projectId: "project_id",
  diskUsageBytes: "disk_usage_bytes",
  checkpointDedupCollisionCount: "checkpoint_dedup_collision_count",
  checkpointDedupBytesSaved: "checkpoint_dedup_bytes_saved",
  checkpointRetentionLimit: "checkpoint_retention_limit",
  entriesScanned: "entries_scanned",
  scanTruncated: "scan_truncated",
} as const;

export type ProjectStorageTelemetryEvent = {
  event: typeof PROJECT_STORAGE_SOAK_EVENT;
  project_id: string;
  disk_usage_bytes: number;
  checkpoint_dedup_collision_count: number;
  checkpoint_dedup_bytes_saved: number;
  checkpoint_retention_limit: number;
  entries_scanned: number;
  scan_truncated: boolean;
};

/**
 * The one line the default sink writes per soak cycle.
 *
 * The per-project events above keep their exact shape and message but move to
 * `debug`: prod 2026-08-10 measured `artifacts-gc` at 756 of every 1000 worker
 * log lines — one `info` per flag-enabled project per cycle, ~313 projects —
 * which collapsed the retrievable log window (the read-only log tool caps `--tail` at 1000)
 * to ~2h and left a 07:20 incident unreachable at 12:30. Set `LOG_LEVEL=debug`
 * to restore the per-project stream.
 */
export const PROJECT_STORAGE_SOAK_SUMMARY_EVENT = "workspace_project_storage_soak_summary";

/** How many of the largest projects the per-cycle summary carries. */
export const PROJECT_STORAGE_SOAK_SUMMARY_TOP_N = 10;

export const PROJECT_STORAGE_SOAK_SUMMARY_FIELDS = {
  projects: "projects",
  totalDiskUsageBytes: "total_disk_usage_bytes",
  checkpointDedupCollisionCount: "checkpoint_dedup_collision_count",
  checkpointDedupBytesSaved: "checkpoint_dedup_bytes_saved",
  checkpointRetentionLimit: "checkpoint_retention_limit",
  entriesScanned: "entries_scanned",
  truncatedProjects: "truncated_projects",
  largestProjects: "largest_projects",
} as const;

export type ProjectStorageSoakTopProject = {
  project_id: string;
  disk_usage_bytes: number;
  scan_truncated: boolean;
};

export type ProjectStorageSoakSummary = {
  event: typeof PROJECT_STORAGE_SOAK_SUMMARY_EVENT;
  projects: number;
  total_disk_usage_bytes: number;
  checkpoint_dedup_collision_count: number;
  checkpoint_dedup_bytes_saved: number;
  checkpoint_retention_limit: number;
  entries_scanned: number;
  truncated_projects: number;
  largest_projects: ProjectStorageSoakTopProject[];
};

/**
 * Fold per-project soak observations into the single line the default sink
 * logs per cycle. `largest_projects` is the signal workspace-restore
 * investigations need ("which projects are largest"), so it survives the
 * volume reduction; each entry keeps its own `scan_truncated` because a
 * truncated walk reports a lower bound that must not be read as a healthy
 * size. Ties break on `project_id` so consecutive cycles stay diffable.
 */
export function buildProjectStorageSoakSummary(
  metrics: readonly ProjectStorageTelemetryEvent[],
  topN: number = PROJECT_STORAGE_SOAK_SUMMARY_TOP_N,
): ProjectStorageSoakSummary {
  let totalDiskUsageBytes = 0;
  let collisionCount = 0;
  let bytesSaved = 0;
  let entriesScanned = 0;
  let truncatedProjects = 0;
  for (const metric of metrics) {
    totalDiskUsageBytes += metric.disk_usage_bytes;
    collisionCount += metric.checkpoint_dedup_collision_count;
    bytesSaved += metric.checkpoint_dedup_bytes_saved;
    entriesScanned += metric.entries_scanned;
    if (metric.scan_truncated) truncatedProjects += 1;
  }

  return {
    event: PROJECT_STORAGE_SOAK_SUMMARY_EVENT,
    projects: metrics.length,
    total_disk_usage_bytes: totalDiskUsageBytes,
    checkpoint_dedup_collision_count: collisionCount,
    checkpoint_dedup_bytes_saved: bytesSaved,
    checkpoint_retention_limit: CHECKPOINT_RETENTION_PER_PROJECT,
    entries_scanned: entriesScanned,
    truncated_projects: truncatedProjects,
    largest_projects: [...metrics]
      .sort((a, b) => b.disk_usage_bytes - a.disk_usage_bytes || a.project_id.localeCompare(b.project_id))
      .slice(0, Math.max(0, topN))
      .map(({ project_id, disk_usage_bytes, scan_truncated }) => ({ project_id, disk_usage_bytes, scan_truncated })),
  };
}

export interface ArtifactsGcOptions {
  /** Root of the artifacts volume. Defaults to `cwd/artifacts`. */
  artifactsRoot?: string;
  /** Only orphan dirs older than this are removed (create-before-insert race guard). Default 2h. */
  graceMs?: number;
  /** Retention scopes idle longer than this get their checkpoints pruned to `idleKeep`. Default 30d. */
  idleDays?: number;
  /** Non-user checkpoints to retain per idle task/project scope. Default 1. */
  idleKeep?: number;
  /** Bound each project telemetry walk. Default 50,000 regular files. */
  projectStorageMaxEntries?: number;
  /**
   * Test/consumer seam for the structured project-storage soak event. Receives
   * every per-project event and fully replaces the default sink, so an injected
   * collector emits no `artifacts-gc` log lines of its own.
   */
  emitProjectStorageMetric?: (metric: ProjectStorageTelemetryEvent) => void;
}

/**
 * Pure predicate: a top-level `artifacts/` directory is an orphan-removal
 * candidate iff it is UUID-named, not a reserved subtree, and its id is absent
 * from the live id-set. `validIds` MUST be lowercased.
 */
export function isOrphanArtifactDir(name: string, validIds: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  if (!UUID_RE.test(lower)) return false;
  if (ARTIFACT_GC_RESERVED_DIRS.has(name)) return false;
  return !validIds.has(lower);
}

async function loadValidIds(pool: PgPool): Promise<Set<string>> {
  // tasks ∪ runs ∪ agent_session cwd basenames — every id an on-disk artifact
  // dir can legitimately be named after. cwd_path = `.../artifacts/{task_id}`.
  const result = await pool.query<{ id: string }>(
    `SELECT lower(id::text) AS id FROM tasks
     UNION SELECT lower(id::text) FROM runs
     UNION SELECT lower(regexp_replace(cwd_path, '^.*/', '')) FROM agent_sessions WHERE cwd_path IS NOT NULL`,
  );
  return new Set(result.rows.map((r) => r.id));
}

async function loadTaskIds(pool: PgPool): Promise<Set<string>> {
  const result = await pool.query<{ id: string }>(`SELECT lower(id::text) AS id FROM tasks`);
  return new Set(result.rows.map((r) => r.id));
}

async function listDirNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

async function isOlderThan(dir: string, graceMs: number): Promise<boolean> {
  try {
    const s = await stat(dir);
    return Date.now() - s.mtimeMs >= graceMs;
  } catch {
    return false; // vanished mid-scan — let the next tick handle it
  }
}

async function rmOrphan(dir: string): Promise<boolean> {
  try {
    await rm(dir, { recursive: true, force: true });
    return true;
  } catch (err) {
    log.warn("orphan artifact dir removal failed", {
      dir,
      error: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export interface OrphanSweepCounts {
  scanned: number;
  removed: number;
}

/**
 * Remove orphan `artifacts/{id}` and `artifacts/_checkpoints/{id}` dirs.
 * Idempotent; safe to run on a clean volume (returns removed=0).
 */
export async function sweepOrphanArtifactDirs(
  pool: PgPool,
  options: ArtifactsGcOptions = {},
): Promise<OrphanSweepCounts> {
  const root = resolve(options.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const checkpointsRoot = join(root, "_checkpoints");

  const [validIds, taskIds] = await Promise.all([loadValidIds(pool), loadTaskIds(pool)]);

  let scanned = 0;
  let removed = 0;

  for (const name of await listDirNames(root)) {
    scanned += 1;
    if (!isOrphanArtifactDir(name, validIds)) continue;
    const dir = join(root, name);
    if (!(await isOlderThan(dir, graceMs))) continue;
    if (await rmOrphan(dir)) removed += 1;
  }

  for (const name of await listDirNames(checkpointsRoot)) {
    scanned += 1;
    const lower = name.toLowerCase();
    if (!UUID_RE.test(lower) || taskIds.has(lower)) continue;
    const dir = join(checkpointsRoot, name);
    if (!(await isOlderThan(dir, graceMs))) continue;
    if (await rmOrphan(dir)) removed += 1;
  }

  if (removed > 0) log.info("orphan artifact dirs swept", { scanned, removed });
  return { scanned, removed };
}

export interface IdleCheckpointSweepCounts {
  tasks: number;
  deleted: number;
  bytesFreed: number;
}

/**
 * For every task/project retention scope idle longer than `idleDays` whose
 * non-user snapshots exceed `idleKeep`, prune the excess (row + dir together
 * via `pruneTaskCheckpoints`). Project activity is the newest sibling task
 * update, so one live chat protects the shared scope from idle pruning.
 */
export async function sweepIdleTaskCheckpoints(
  pool: PgPool,
  options: ArtifactsGcOptions = {},
): Promise<IdleCheckpointSweepCounts> {
  const idleDays = options.idleDays ?? DEFAULT_IDLE_DAYS;
  const keep = Math.min(options.idleKeep ?? DEFAULT_IDLE_KEEP, CHECKPOINT_RETENTION_PER_TASK);

  const overCap = await pool.query<{ task_id: string }>(
    `WITH task_scopes AS (
       SELECT t.id AS task_id,
              t.updated_at,
              CASE
                WHEN p.workspace_model_enabled IS TRUE AND t.project_id IS NOT NULL
                  THEN 'project:' || t.project_id::text
                ELSE 'task:' || t.id::text
              END AS retention_scope
         FROM tasks t
         LEFT JOIN projects p ON p.id = t.project_id
     ),
     scope_activity AS (
       SELECT retention_scope, MAX(updated_at) AS updated_at
         FROM task_scopes
        GROUP BY retention_scope
     )
     SELECT MIN(scope.task_id::text)::uuid AS task_id
       FROM checkpoints c
       JOIN task_scopes scope ON scope.task_id = c.task_id
       JOIN scope_activity activity ON activity.retention_scope = scope.retention_scope
      WHERE activity.updated_at < NOW() - INTERVAL '1 day' * $1
      GROUP BY scope.retention_scope
     HAVING count(*) FILTER (WHERE c.triggered_by <> 'user') > $2`,
    [idleDays, keep],
  );

  let tasks = 0;
  let deleted = 0;
  let bytesFreed = 0;
  for (const { task_id } of overCap.rows) {
    const result = await pruneTaskCheckpoints(pool, task_id, {
      keep,
      artifactsRoot: options.artifactsRoot,
    });
    deleted += result.deleted;
    bytesFreed += result.bytesFreed;
    if (result.deleted > 0) tasks += 1;
  }

  if (deleted > 0)
    log.info("idle-task checkpoints pruned", { tasks, deleted, bytes_freed: bytesFreed, idle_days: idleDays, keep });
  return { tasks, deleted, bytesFreed };
}

interface ProjectStorageScopeRow {
  project_id: string;
  checkpoint_paths: string[] | null;
}

export interface ProjectStorageTelemetrySweepCounts {
  projects: number;
  truncated: number;
}

/**
 * Produces one bounded, log-safe storage observation per flag-enabled project.
 * Hard-linked checkpoint files are counted once by device/inode so the metric
 * reflects deduplicated bytes rather than multiplying them per chat snapshot.
 *
 * The default sink writes the per-project detail at `debug` and exactly one
 * `info` summary per cycle (see `PROJECT_STORAGE_SOAK_SUMMARY_EVENT`), so log
 * volume is O(1) in project count instead of O(n). An injected
 * `emitProjectStorageMetric` replaces the sink entirely and still receives
 * every per-project event.
 */
export async function sweepProjectStorageTelemetry(
  pool: PgPool,
  options: ArtifactsGcOptions = {},
): Promise<ProjectStorageTelemetrySweepCounts> {
  const root = resolve(options.artifactsRoot ?? join(process.cwd(), ARTIFACT_PATHS.ROOT_DIR));
  const scopes = await pool.query<ProjectStorageScopeRow>(
    `/* project_storage_telemetry */
     SELECT p.id AS project_id,
            COALESCE(
              array_agg(DISTINCT c.cwd_snapshot_path) FILTER (WHERE c.cwd_snapshot_path IS NOT NULL),
              ARRAY[]::text[]
            ) AS checkpoint_paths
       FROM projects p
       LEFT JOIN tasks t ON t.project_id = p.id
       LEFT JOIN checkpoints c ON c.task_id = t.id
      WHERE p.workspace_model_enabled IS TRUE
      GROUP BY p.id
      ORDER BY p.id`,
  );
  const injectedSink = options.emitProjectStorageMetric ?? null;
  const emit =
    injectedSink ?? ((metric: ProjectStorageTelemetryEvent) => log.debug("project workspace storage observed", metric));
  /** Only the default sink summarizes; an injected collector owns its own aggregation. */
  const summarized: ProjectStorageTelemetryEvent[] = [];
  const maxEntries = Math.max(1, options.projectStorageMaxEntries ?? DEFAULT_PROJECT_STORAGE_MAX_ENTRIES);
  let truncated = 0;

  for (const scope of scopes.rows) {
    const checkpointsRoot = join(root, "_checkpoints");
    const checkpointPaths = (Array.isArray(scope.checkpoint_paths) ? scope.checkpoint_paths : []).filter((path) =>
      isCheckpointSnapshotPath(checkpointsRoot, path),
    );
    const paths = [
      join(root, "projects", scope.project_id),
      join(root, CHAT_CONTEXT_STORE_DIRECTORY, scope.project_id),
      ...new Set(checkpointPaths),
    ];
    const usage = await measureUniqueRegularFileBytes(paths, maxEntries);
    const dedup = getProjectCheckpointDedupMetrics(scope.project_id);
    if (usage.truncated) truncated += 1;
    const metric: ProjectStorageTelemetryEvent = {
      event: PROJECT_STORAGE_SOAK_EVENT,
      project_id: scope.project_id,
      disk_usage_bytes: usage.bytes,
      checkpoint_dedup_collision_count: dedup.collisionCount,
      checkpoint_dedup_bytes_saved: dedup.bytesSaved,
      checkpoint_retention_limit: CHECKPOINT_RETENTION_PER_PROJECT,
      entries_scanned: usage.entries,
      scan_truncated: usage.truncated,
    };
    if (!injectedSink) summarized.push(metric);
    emit(metric);
  }

  if (summarized.length > 0) log.info("project workspace storage soak", buildProjectStorageSoakSummary(summarized));
  return { projects: scopes.rows.length, truncated };
}

interface DiskUsageMeasurement {
  bytes: number;
  entries: number;
  truncated: boolean;
}

async function measureUniqueRegularFileBytes(roots: string[], maxEntries: number): Promise<DiskUsageMeasurement> {
  const inodes = new Set<string>();
  let bytes = 0;
  let entries = 0;
  let truncated = false;

  async function walk(path: string): Promise<void> {
    if (truncated) return;
    let metadata: Awaited<ReturnType<typeof lstat>>;
    try {
      metadata = await lstat(path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    if (metadata.isSymbolicLink()) return;
    if (metadata.isFile()) {
      if (entries >= maxEntries) {
        truncated = true;
        return;
      }
      entries += 1;
      const inode = `${metadata.dev}:${metadata.ino}`;
      if (!inodes.has(inode)) {
        inodes.add(inode);
        bytes += metadata.size;
      }
      return;
    }
    if (!metadata.isDirectory()) return;
    const children = await readdir(path);
    for (const child of children) {
      await walk(join(path, child));
      if (truncated) return;
    }
  }

  for (const root of new Set(roots)) {
    await walk(root);
    if (truncated) break;
  }
  return { bytes, entries, truncated };
}

export interface ArtifactsGcDaemon {
  start(): void;
  stop(): void;
}

/**
 * Long-running daemon — call once at engine boot next to the other reapers.
 * Runs both sweeps every `intervalMs`. Each tick is independently guarded so a
 * failure in one sweep never blocks the other or crashes the loop.
 */
export function createArtifactsGcDaemon(
  pool: PgPool,
  options: ArtifactsGcOptions & { intervalMs?: number } = {},
): ArtifactsGcDaemon {
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  let timer: ReturnType<typeof setInterval> | null = null;
  let sweeping = false;

  async function tick(): Promise<void> {
    // Sweep cost grows with table and volume size. Once a pass outlives the
    // interval, overlapping passes stack unbounded scans on the shared pool.
    if (sweeping) return;
    sweeping = true;
    try {
      try {
        await sweepOrphanArtifactDirs(pool, options);
      } catch (err) {
        log.error("orphan artifact sweep failed", { error: err instanceof Error ? err.message : String(err) });
      }
      try {
        await sweepIdleTaskCheckpoints(pool, options);
      } catch (err) {
        log.error("idle checkpoint sweep failed", { error: err instanceof Error ? err.message : String(err) });
      }
      try {
        await sweepProjectStorageTelemetry(pool, options);
      } catch (err) {
        log.error("project storage telemetry sweep failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      sweeping = false;
    }
  }

  return {
    start(): void {
      if (timer) return;
      log.info("started", {
        interval_ms: intervalMs,
        grace_ms: options.graceMs ?? DEFAULT_GRACE_MS,
        idle_days: options.idleDays ?? DEFAULT_IDLE_DAYS,
        idle_keep: options.idleKeep ?? DEFAULT_IDLE_KEEP,
      });
      timer = setInterval(() => {
        void tick();
      }, intervalMs);
      timer.unref();
    },
    stop(): void {
      if (timer) {
        clearInterval(timer);
        timer = null;
        log.info("stopped");
      }
    },
  };
}
