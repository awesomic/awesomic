import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { access, link, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { overrideLogLevelForTest } from "@/shared/logger.ts";
import {
  ARTIFACT_GC_RESERVED_DIRS,
  buildProjectStorageSoakSummary,
  isOrphanArtifactDir,
  PROJECT_STORAGE_SOAK_EVENT,
  PROJECT_STORAGE_SOAK_SUMMARY_EVENT,
  PROJECT_STORAGE_SOAK_SUMMARY_FIELDS,
  PROJECT_STORAGE_SOAK_SUMMARY_TOP_N,
  PROJECT_STORAGE_TELEMETRY_FIELDS,
  type ProjectStorageTelemetryEvent,
  sweepIdleTaskCheckpoints,
  sweepOrphanArtifactDirs,
  sweepProjectStorageTelemetry,
} from "../artifacts-gc.ts";
import { CHAT_CONTEXT_STORE_DIRECTORY } from "../chat-context-paths.ts";
import {
  CHECKPOINT_RETENTION_PER_PROJECT,
  recordProjectCheckpointDedupMetrics,
  resetProjectCheckpointDedupMetricsForTest,
} from "../checkpoints.ts";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const UUID_C = "33333333-3333-4333-8333-333333333333";

describe("isOrphanArtifactDir (pure)", () => {
  test("UUID dir absent from the id-set is an orphan", () => {
    expect(isOrphanArtifactDir(UUID_A, new Set([UUID_B]))).toBe(true);
  });

  test("UUID dir present in the id-set is kept", () => {
    expect(isOrphanArtifactDir(UUID_A, new Set([UUID_A]))).toBe(false);
  });

  test("id-set membership is case-insensitive", () => {
    expect(isOrphanArtifactDir(UUID_A.toUpperCase(), new Set([UUID_A]))).toBe(false);
  });

  test("reserved non-UUID subtrees are never orphans", () => {
    for (const name of ARTIFACT_GC_RESERVED_DIRS) {
      expect(isOrphanArtifactDir(name, new Set())).toBe(false);
    }
  });

  test("the external chat context store is explicitly reserved", () => {
    expect(ARTIFACT_GC_RESERVED_DIRS.has(CHAT_CONTEXT_STORE_DIRECTORY)).toBe(true);
    expect(ARTIFACT_GC_RESERVED_DIRS.has(".somic-project-drive")).toBe(true);
    expect(ARTIFACT_GC_RESERVED_DIRS.has(".somic-host-reseed")).toBe(true);
  });

  test("non-UUID names are never orphans (structural exclusion of reserved dirs)", () => {
    for (const name of ["projects", "_checkpoints", "index.html", "not-a-uuid", ""]) {
      expect(isOrphanArtifactDir(name, new Set())).toBe(false);
    }
  });
});

/** Minimal PgPool double: answers only the queries the GC sweeps issue. */
class FakeGcPool {
  deletedCheckpointIds: string[] = [];

  constructor(
    private readonly opts: {
      validIds?: string[];
      taskIds?: string[];
      overCapTaskIds?: string[];
      prunable?: Record<string, Array<{ id: string; cwd_snapshot_path: string }>>;
      projectStorageScopes?: Array<{ project_id: string; checkpoint_paths: string[] }>;
    } = {},
  ) {}

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    const rows = (r: unknown[]): { rows: T[]; rowCount: number } => ({ rows: r as T[], rowCount: r.length });

    if (sql.includes("UNION")) {
      return rows((this.opts.validIds ?? []).map((id) => ({ id: id.toLowerCase() })));
    }
    if (sql.includes("HAVING count(*)")) {
      return rows((this.opts.overCapTaskIds ?? []).map((task_id) => ({ task_id })));
    }
    if (sql.includes("project_storage_telemetry")) {
      return rows(this.opts.projectStorageScopes ?? []);
    }
    if (sql.includes("id NOT IN")) {
      const taskId = params[0] as string;
      return rows(this.opts.prunable?.[taskId] ?? []);
    }
    if (sql.startsWith("DELETE FROM checkpoints")) {
      this.deletedCheckpointIds.push(params[0] as string);
      return rows([]);
    }
    if (sql.includes("FROM tasks")) {
      return rows((this.opts.taskIds ?? []).map((id) => ({ id: id.toLowerCase() })));
    }
    return rows([]);
  }
}

async function makeDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "blob.bin"), "x");
}

async function backdate(path: string, msAgo: number): Promise<void> {
  const t = new Date(Date.now() - msAgo);
  await utimes(path, t, t);
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function observeProjectStorage(
  root: string,
  projectId = UUID_A,
  projectStorageMaxEntries?: number,
): Promise<{
  result: Awaited<ReturnType<typeof sweepProjectStorageTelemetry>>;
  metric: Record<string, unknown>;
}> {
  const pool = new FakeGcPool({
    projectStorageScopes: [{ project_id: projectId, checkpoint_paths: [] }],
  });
  const emitted: Array<Record<string, unknown>> = [];
  const result = await sweepProjectStorageTelemetry(pool as unknown as PgPool, {
    artifactsRoot: root,
    projectStorageMaxEntries,
    emitProjectStorageMetric: (metric) => emitted.push(metric),
  });
  const [metric] = emitted;
  if (!metric) throw new Error("expected one project storage telemetry event");
  return { result, metric };
}

/** One `artifacts/projects/{id}` tree per entry, sized so byte totals are exact. */
async function makeProjectStorageRoot(sizes: Record<string, number>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "artifacts-gc-soak-volume-"));
  for (const [projectId, bytes] of Object.entries(sizes)) {
    const dir = join(root, "projects", projectId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "blob.bin"), "x".repeat(bytes));
  }
  return root;
}

/**
 * Collect the structured lines a sweep actually writes to stdout. The whole
 * point of this packet is log VOLUME, so the assertion has to be on emitted
 * bytes, not on an in-process sink. Parsing happens after the stream is
 * restored so a failing expectation still prints.
 */
async function captureStdoutLines<T>(
  run: () => Promise<T>,
): Promise<{ result: T; lines: Array<Record<string, unknown>> }> {
  const chunks: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
    return true;
  }) as typeof process.stdout.write;
  let result: T;
  try {
    result = await run();
  } finally {
    process.stdout.write = original;
  }
  const lines = chunks
    .join("")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { result, lines };
}

function soakMetric(
  projectId: string,
  overrides: Partial<ProjectStorageTelemetryEvent> = {},
): ProjectStorageTelemetryEvent {
  return {
    event: PROJECT_STORAGE_SOAK_EVENT,
    project_id: projectId,
    disk_usage_bytes: 0,
    checkpoint_dedup_collision_count: 0,
    checkpoint_dedup_bytes_saved: 0,
    checkpoint_retention_limit: CHECKPOINT_RETENTION_PER_PROJECT,
    entries_scanned: 0,
    scan_truncated: false,
    ...overrides,
  };
}

describe("sweepOrphanArtifactDirs", () => {
  test("removes only aged UUID orphans; keeps live, reserved, and too-young dirs", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-"));
    try {
      // live (in id-set), aged orphan, young orphan, reserved subtrees
      await makeDir(join(root, UUID_A)); // live
      await makeDir(join(root, UUID_B)); // aged orphan -> remove
      await makeDir(join(root, UUID_C)); // young orphan -> keep (grace)
      await makeDir(join(root, "projects", "teams", "t1")); // reserved -> keep
      await makeDir(join(root, "_checkpoints", UUID_A)); // live checkpoint -> keep
      await makeDir(join(root, "_checkpoints", UUID_B)); // orphan checkpoint (aged) -> remove

      const threeHours = 3 * 60 * 60 * 1000;
      await backdate(join(root, UUID_B), threeHours);
      await backdate(join(root, "_checkpoints", UUID_B), threeHours);

      const pool = new FakeGcPool({ validIds: [UUID_A], taskIds: [UUID_A] });
      const result = await sweepOrphanArtifactDirs(pool as unknown as PgPool, {
        artifactsRoot: root,
        graceMs: 60 * 60 * 1000, // 1h
      });

      expect(result.removed).toBe(2);
      expect(await exists(join(root, UUID_A))).toBe(true);
      expect(await exists(join(root, UUID_C))).toBe(true);
      expect(await exists(join(root, "projects"))).toBe(true);
      expect(await exists(join(root, "_checkpoints", UUID_A))).toBe(true);
      expect(await exists(join(root, UUID_B))).toBe(false);
      expect(await exists(join(root, "_checkpoints", UUID_B))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("no-op on a clean/missing volume", async () => {
    const pool = new FakeGcPool({ validIds: [], taskIds: [] });
    const result = await sweepOrphanArtifactDirs(pool as unknown as PgPool, {
      artifactsRoot: join(tmpdir(), `does-not-exist-${randomUUID()}`),
    });
    expect(result).toEqual({ scanned: 0, removed: 0 });
  });
});

describe("sweepIdleTaskCheckpoints", () => {
  test("prunes row + dir for over-cap idle tasks", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-ck-"));
    try {
      const snapA = join(root, "_checkpoints", UUID_A, "ck-old");
      await makeDir(snapA);

      const pool = new FakeGcPool({
        overCapTaskIds: [UUID_A],
        prunable: { [UUID_A]: [{ id: "ck-old", cwd_snapshot_path: snapA }] },
      });

      const result = await sweepIdleTaskCheckpoints(pool as unknown as PgPool, {
        artifactsRoot: root,
        idleDays: 30,
        idleKeep: 1,
      });

      expect(result).toEqual({ tasks: 1, deleted: 1, bytesFreed: 1 });
      expect(pool.deletedCheckpointIds).toEqual(["ck-old"]);
      expect(await exists(snapA)).toBe(false); // dir removed too
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("no idle over-cap tasks -> no deletions", async () => {
    const pool = new FakeGcPool({ overCapTaskIds: [] });
    const result = await sweepIdleTaskCheckpoints(pool as unknown as PgPool, {});
    expect(result).toEqual({ tasks: 0, deleted: 0, bytesFreed: 0 });
  });
});

describe("buildProjectStorageSoakSummary (pure)", () => {
  test("keeps the top-N largest projects, largest first", () => {
    const metrics = Array.from({ length: 25 }, (_, index) =>
      soakMetric(`project-${String(index).padStart(2, "0")}`, { disk_usage_bytes: index }),
    );

    const summary = buildProjectStorageSoakSummary(metrics, 3);

    expect(summary.event).toBe(PROJECT_STORAGE_SOAK_SUMMARY_EVENT);
    expect(summary.projects).toBe(25);
    expect(summary.largest_projects).toEqual([
      { project_id: "project-24", disk_usage_bytes: 24, scan_truncated: false },
      { project_id: "project-23", disk_usage_bytes: 23, scan_truncated: false },
      { project_id: "project-22", disk_usage_bytes: 22, scan_truncated: false },
    ]);
  });

  test("defaults to the named top-N and leaves the caller's array order alone", () => {
    const metrics = Array.from({ length: PROJECT_STORAGE_SOAK_SUMMARY_TOP_N + 5 }, (_, index) =>
      soakMetric(`project-${String(index).padStart(2, "0")}`, { disk_usage_bytes: index }),
    );
    const originalOrder = metrics.map((metric) => metric.project_id);

    const summary = buildProjectStorageSoakSummary(metrics);

    expect(summary.largest_projects).toHaveLength(PROJECT_STORAGE_SOAK_SUMMARY_TOP_N);
    expect(metrics.map((metric) => metric.project_id)).toEqual(originalOrder);
  });

  test("breaks equal-size ties on project_id so consecutive cycles stay diffable", () => {
    const metrics = [UUID_C, UUID_A, UUID_B].map((projectId) => soakMetric(projectId, { disk_usage_bytes: 7 }));

    const summary = buildProjectStorageSoakSummary(metrics, 2);

    expect(summary.largest_projects.map((entry) => entry.project_id)).toEqual([UUID_A, UUID_B]);
  });

  test("sums bytes, dedup counters, and entries, and counts truncated projects", () => {
    const summary = buildProjectStorageSoakSummary([
      soakMetric(UUID_A, {
        disk_usage_bytes: 10,
        checkpoint_dedup_collision_count: 1,
        checkpoint_dedup_bytes_saved: 100,
        entries_scanned: 3,
      }),
      soakMetric(UUID_B, {
        disk_usage_bytes: 32,
        checkpoint_dedup_collision_count: 4,
        checkpoint_dedup_bytes_saved: 20,
        entries_scanned: 9,
        scan_truncated: true,
      }),
    ]);

    expect(summary.total_disk_usage_bytes).toBe(42);
    expect(summary.checkpoint_dedup_collision_count).toBe(5);
    expect(summary.checkpoint_dedup_bytes_saved).toBe(120);
    expect(summary.entries_scanned).toBe(12);
    expect(summary.truncated_projects).toBe(1);
    expect(summary.checkpoint_retention_limit).toBe(CHECKPOINT_RETENTION_PER_PROJECT);
  });

  test("carries per-project truncation into the top list (a truncated size is a lower bound)", () => {
    const summary = buildProjectStorageSoakSummary([
      soakMetric(UUID_A, { disk_usage_bytes: 99, scan_truncated: true }),
      soakMetric(UUID_B, { disk_usage_bytes: 1 }),
    ]);

    expect(summary.largest_projects[0]).toEqual({
      project_id: UUID_A,
      disk_usage_bytes: 99,
      scan_truncated: true,
    });
  });

  test("an empty cycle summarizes to zeros", () => {
    const summary = buildProjectStorageSoakSummary([]);

    expect(summary.projects).toBe(0);
    expect(summary.total_disk_usage_bytes).toBe(0);
    expect(summary.truncated_projects).toBe(0);
    expect(summary.largest_projects).toEqual([]);
  });
});

describe("sweepProjectStorageTelemetry log volume", () => {
  let restoreLogLevel: () => void;
  beforeEach(() => {
    restoreLogLevel = overrideLogLevelForTest("info");
  });
  afterEach(() => restoreLogLevel());

  test("the default sink logs one aggregate per cycle, not one info line per project", async () => {
    const root = await makeProjectStorageRoot({ [UUID_A]: 3, [UUID_B]: 9, [UUID_C]: 5 });
    resetProjectCheckpointDedupMetricsForTest();
    try {
      const pool = new FakeGcPool({
        projectStorageScopes: [UUID_A, UUID_B, UUID_C].map((project_id) => ({ project_id, checkpoint_paths: [] })),
      });

      const { result, lines } = await captureStdoutLines(() =>
        sweepProjectStorageTelemetry(pool as unknown as PgPool, { artifactsRoot: root }),
      );

      expect(result).toEqual({ projects: 3, truncated: 0 });
      // Prod 2026-08-10: one info line per project (~313) per cycle was 756/1000 worker log lines.
      expect(lines.filter((line) => line.event === PROJECT_STORAGE_SOAK_EVENT)).toEqual([]);
      expect(lines).toHaveLength(1);

      const summary = lines[0];
      expect(summary?.level).toBe("info");
      expect(summary?.component).toBe("artifacts-gc");
      expect(summary?.event).toBe(PROJECT_STORAGE_SOAK_SUMMARY_EVENT);
      expect(summary?.[PROJECT_STORAGE_SOAK_SUMMARY_FIELDS.projects]).toBe(3);
      expect(summary?.[PROJECT_STORAGE_SOAK_SUMMARY_FIELDS.totalDiskUsageBytes]).toBe(17);
      expect(summary?.[PROJECT_STORAGE_SOAK_SUMMARY_FIELDS.truncatedProjects]).toBe(0);
      // The "which projects are largest" signal survives the volume reduction.
      expect(summary?.[PROJECT_STORAGE_SOAK_SUMMARY_FIELDS.largestProjects]).toEqual([
        { project_id: UUID_B, disk_usage_bytes: 9, scan_truncated: false },
        { project_id: UUID_C, disk_usage_bytes: 5, scan_truncated: false },
        { project_id: UUID_A, disk_usage_bytes: 3, scan_truncated: false },
      ]);
    } finally {
      resetProjectCheckpointDedupMetricsForTest();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an injected sink still receives every per-project event and logs nothing itself", async () => {
    const root = await makeProjectStorageRoot({ [UUID_A]: 3, [UUID_B]: 9 });
    resetProjectCheckpointDedupMetricsForTest();
    try {
      const pool = new FakeGcPool({
        projectStorageScopes: [UUID_A, UUID_B].map((project_id) => ({ project_id, checkpoint_paths: [] })),
      });
      const emitted: ProjectStorageTelemetryEvent[] = [];

      const { result, lines } = await captureStdoutLines(() =>
        sweepProjectStorageTelemetry(pool as unknown as PgPool, {
          artifactsRoot: root,
          emitProjectStorageMetric: (metric) => emitted.push(metric),
        }),
      );

      expect(result).toEqual({ projects: 2, truncated: 0 });
      expect(lines).toEqual([]);
      expect(emitted.map((metric) => metric.project_id)).toEqual([UUID_A, UUID_B]);
      expect(emitted.map((metric) => metric.event)).toEqual([PROJECT_STORAGE_SOAK_EVENT, PROJECT_STORAGE_SOAK_EVENT]);
      expect(emitted.map((metric) => metric.disk_usage_bytes)).toEqual([3, 9]);
    } finally {
      resetProjectCheckpointDedupMetricsForTest();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a cycle with no flag-enabled project logs nothing at all", async () => {
    const { result, lines } = await captureStdoutLines(() =>
      sweepProjectStorageTelemetry(new FakeGcPool() as unknown as PgPool, {}),
    );

    expect(result).toEqual({ projects: 0, truncated: 0 });
    expect(lines).toEqual([]);
  });
});

describe("sweepProjectStorageTelemetry", () => {
  test("counts own-project external context bytes and entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-own-context-"));
    try {
      await makeDir(join(root, "projects", UUID_A));
      const contextRoot = join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_A, "chat-a");
      await mkdir(contextRoot, { recursive: true });
      await writeFile(join(contextRoot, "context.bin"), "xyz");

      const { metric } = await observeProjectStorage(root);

      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]).toBe(4);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not count a foreign project's external context", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-foreign-context-"));
    try {
      await makeDir(join(root, "projects", UUID_A));
      await makeDir(join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_A, "chat-a"));
      const foreignContext = join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_B, "chat-b");
      await mkdir(foreignContext, { recursive: true });
      await writeFile(join(foreignContext, "foreign.bin"), "not-owned");

      const { metric } = await observeProjectStorage(root);

      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]).toBe(2);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not follow external context symlinks outside the measured roots", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-context-symlink-"));
    const outside = await mkdtemp(join(tmpdir(), "artifacts-gc-outside-"));
    try {
      const contextRoot = join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_A, "chat-a");
      await makeDir(contextRoot);
      const outsideFile = join(outside, "outside.bin");
      await writeFile(outsideFile, "must-not-count");
      await symlink(outsideFile, join(contextRoot, "outside-link.bin"));

      const { metric } = await observeProjectStorage(root);

      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]).toBe(1);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]).toBe(1);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("counts a hardlink shared by the project and external context roots once", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-context-hardlink-"));
    try {
      const projectRoot = join(root, "projects", UUID_A);
      const contextRoot = join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_A, "chat-a");
      await makeDir(projectRoot);
      await mkdir(contextRoot, { recursive: true });
      await link(join(projectRoot, "blob.bin"), join(contextRoot, "same-inode.bin"));

      const { metric } = await observeProjectStorage(root);

      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]).toBe(1);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("counts equal external context and project bytes on different inodes separately", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-context-inodes-"));
    try {
      await makeDir(join(root, "projects", UUID_A));
      await makeDir(join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_A, "chat-a"));

      const { metric } = await observeProjectStorage(root);

      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]).toBe(2);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]).toBe(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("shares projectStorageMaxEntries with external contexts and reports truncation", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-context-budget-"));
    try {
      const contextRoot = join(root, CHAT_CONTEXT_STORE_DIRECTORY, UUID_A, "chat-a");
      await mkdir(contextRoot, { recursive: true });
      await writeFile(join(contextRoot, "a.bin"), "a");
      await writeFile(join(contextRoot, "b.bin"), "b");

      const { result, metric } = await observeProjectStorage(root, UUID_A, 1);

      expect(result).toEqual({ projects: 1, truncated: 1 });
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]).toBe(1);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]).toBe(1);
      expect(metric[PROJECT_STORAGE_TELEMETRY_FIELDS.scanTruncated]).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("emits bounded per-project disk usage and named dedup collision counters", async () => {
    const root = await mkdtemp(join(tmpdir(), "artifacts-gc-project-metrics-"));
    resetProjectCheckpointDedupMetricsForTest();
    try {
      const projectRoot = join(root, "projects", UUID_A);
      const snapshotA = join(root, "_checkpoints", UUID_B, "snapshot-a");
      const snapshotB = join(root, "_checkpoints", UUID_C, "snapshot-b");
      await makeDir(projectRoot);
      await mkdir(snapshotA, { recursive: true });
      await mkdir(snapshotB, { recursive: true });
      await link(join(projectRoot, "blob.bin"), join(snapshotA, "deduplicated.bin"));
      await writeFile(join(snapshotB, "unique.bin"), "xyz");
      recordProjectCheckpointDedupMetrics(UUID_A, { collisionCount: 2, bytesSaved: 20 });

      const pool = new FakeGcPool({
        projectStorageScopes: [
          {
            project_id: UUID_A,
            checkpoint_paths: [snapshotA, snapshotB],
          },
        ],
      });
      const emitted: Array<Record<string, unknown>> = [];

      const result = await sweepProjectStorageTelemetry(pool as unknown as PgPool, {
        artifactsRoot: root,
        emitProjectStorageMetric: (metric) => emitted.push(metric),
      });

      expect(result).toEqual({ projects: 1, truncated: 0 });
      expect(emitted).toEqual([
        {
          event: PROJECT_STORAGE_SOAK_EVENT,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.projectId]: UUID_A,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.diskUsageBytes]: 4,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.checkpointDedupCollisionCount]: 2,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.checkpointDedupBytesSaved]: 20,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.checkpointRetentionLimit]: CHECKPOINT_RETENTION_PER_PROJECT,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.entriesScanned]: 3,
          [PROJECT_STORAGE_TELEMETRY_FIELDS.scanTruncated]: false,
        },
      ]);
    } finally {
      resetProjectCheckpointDedupMetricsForTest();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("emits nothing when no project has the workspace flag enabled", async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const result = await sweepProjectStorageTelemetry(new FakeGcPool() as unknown as PgPool, {
      emitProjectStorageMetric: (metric) => emitted.push(metric),
    });

    expect(result).toEqual({ projects: 0, truncated: 0 });
    expect(emitted).toEqual([]);
  });
});
