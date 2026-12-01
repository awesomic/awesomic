import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import {
  CHECKPOINT_RETENTION_PER_PROJECT,
  type Checkpoint,
  createCheckpoint,
  getProjectCheckpointDedupMetrics,
  isCheckpointSnapshotPath,
  pruneTaskCheckpoints,
  resetProjectCheckpointDedupMetricsForTest,
  restoreCheckpoint,
  selectPrunableCheckpoints,
} from "../checkpoints.ts";

describe("checkpoint snapshot path boundary", () => {
  test("accepts descendants and rejects the root, siblings, and traversal", () => {
    const root = "/srv/artifacts/_checkpoints";
    expect(isCheckpointSnapshotPath(root, `${root}/task/checkpoint`)).toBe(true);
    expect(isCheckpointSnapshotPath(root, root)).toBe(false);
    expect(isCheckpointSnapshotPath(root, "/srv/artifacts/projects/project-a")).toBe(false);
    expect(isCheckpointSnapshotPath(root, `${root}/../projects/project-a`)).toBe(false);
  });
});

describe("agent/checkpoints restore", () => {
  test("persists a caller-assigned checkpoint id", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-assigned-id-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, { "index.html": "<h1>snapshot</h1>" });
      const session = makeSession(cwd, "idle");
      const pool = new FakeCheckpointPool(session);
      const id = randomUUID();

      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        id,
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        artifactsRoot: root,
      });

      expect(checkpoint.id).toBe(id);
      expect(pool.checkpoints[0]?.id).toBe(id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("restores cwd from the latest checkpoint and keeps safety history", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, {
        "index.html": "<h1>snapshot</h1>",
        "nested/keep.txt": "keep",
        "node_modules/example/index.js": "snapshot dependency",
        ".git/config": "preserved git metadata",
      });
      const session = makeSession(cwd, "idle");
      const pool = new FakeCheckpointPool(session);

      const original = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        note: "before edit",
        artifactsRoot: root,
      });

      await writeFiles(cwd, {
        "index.html": "<h1>mutated</h1>",
        "node_modules/example/index.js": "mutated dependency",
        "new.txt": "remove me",
      });

      const restored = await restoreCheckpoint(pool as unknown as PgPool, session.id, original.id, {
        artifactsRoot: root,
      });

      await expect(readFile(join(cwd, "index.html"), "utf-8")).resolves.toBe("<h1>snapshot</h1>");
      await expect(readFile(join(cwd, "nested/keep.txt"), "utf-8")).resolves.toBe("keep");
      await expect(readFile(join(cwd, "node_modules/example/index.js"), "utf-8")).resolves.toBe("snapshot dependency");
      await expect(readFile(join(cwd, ".git/config"), "utf-8")).resolves.toBe("preserved git metadata");
      await expect(access(join(cwd, "new.txt"))).rejects.toThrow();
      expect(restored.safetyCheckpoint.note).toBe("pre-restore safety snapshot");
      expect(restored.restoredCheckpoint.parent_checkpoint_id).toBe(original.id);
      expect(restored.restoredCheckpoint.note).toBe(`Restored from ${original.id}`);
      expect(pool.checkpoints).toHaveLength(3);
      expect(pool.statusTransitions).toEqual(["running", "idle"]);
      expect(session.status).toBe("idle");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects restore while the session is running", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-running-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, { "index.html": "<h1>snapshot</h1>" });
      const session = makeSession(cwd, "running");
      const pool = new FakeCheckpointPool(session);
      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        artifactsRoot: root,
      });

      await expect(
        restoreCheckpoint(pool as unknown as PgPool, session.id, checkpoint.id, { artifactsRoot: root }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "SESSION_RUNNING",
      });
      expect(pool.checkpoints).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects restore while the session is queued", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-queued-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, { "index.html": "<h1>snapshot</h1>" });
      const session = makeSession(cwd, "queued");
      const pool = new FakeCheckpointPool(session);
      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        artifactsRoot: root,
      });

      await expect(
        restoreCheckpoint(pool as unknown as PgPool, session.id, checkpoint.id, { artifactsRoot: root }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "SESSION_RUNNING",
      });
      expect(session.status).toBe("queued");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects restore while manual compaction owns the session", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-compacting-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, { "index.html": "<h1>snapshot</h1>" });
      const session = makeSession(cwd, "compacting");
      const pool = new FakeCheckpointPool(session);
      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        artifactsRoot: root,
      });

      await expect(
        restoreCheckpoint(pool as unknown as PgPool, session.id, checkpoint.id, { artifactsRoot: root }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: "SESSION_RUNNING",
      });
      expect(session.status).toBe("compacting");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rejects checkpoints from another task", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-cross-task-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, { "index.html": "<h1>current</h1>" });
      const session = makeSession(cwd, "idle");
      const pool = new FakeCheckpointPool(session);
      const otherTaskId = randomUUID();
      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        taskId: otherTaskId,
        sessionId: randomUUID(),
        cwdPath: cwd,
        artifactsRoot: root,
      });

      await expect(
        restoreCheckpoint(pool as unknown as PgPool, session.id, checkpoint.id, { artifactsRoot: root }),
      ).rejects.toMatchObject({
        statusCode: 403,
      });
      expect(pool.checkpoints).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a checkpoint whose snapshot dir is gone fails without touching the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-missing-snapshot-"));
    try {
      const cwd = join(root, "cwd");
      await writeFiles(cwd, {
        "index.html": "<h1>live site</h1>",
        "images/hero.png": "png bytes",
      });
      const session = makeSession(cwd, "idle");
      const pool = new FakeCheckpointPool(session);
      const checkpoint = await createCheckpoint(pool as unknown as PgPool, {
        taskId: session.task_id,
        sessionId: session.id,
        cwdPath: cwd,
        artifactsRoot: root,
      });
      await rm(checkpoint.cwd_snapshot_path, { recursive: true, force: true });

      await expect(
        restoreCheckpoint(pool as unknown as PgPool, session.id, checkpoint.id, { artifactsRoot: root }),
      ).rejects.toMatchObject({ statusCode: 404 });

      await expect(readFile(join(cwd, "index.html"), "utf-8")).resolves.toBe("<h1>live site</h1>");
      await expect(readFile(join(cwd, "images/hero.png"), "utf-8")).resolves.toBe("png bytes");
      expect(pool.checkpoints).toHaveLength(1);
      expect(session.status).toBe("idle");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("agent/checkpoints prune", () => {
  async function seed(
    pool: PgPool,
    root: string,
    taskId: string,
    cwd: string,
    n: number,
    triggeredBy: "user" | "agent" | "imported" = "agent",
  ) {
    const made = [];
    for (let i = 0; i < n; i++) {
      await writeFiles(cwd, { "index.html": `<h1>turn ${i}</h1>` });
      made.push(
        await createCheckpoint(pool, {
          taskId,
          sessionId: randomUUID(),
          cwdPath: cwd,
          triggeredBy,
          artifactsRoot: root,
        }),
      );
    }
    return made;
  }

  test("selectPrunableCheckpoints returns all but the latest K, oldest first", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-select-"));
    try {
      const cwd = join(root, "cwd");
      const pool = new FakeCheckpointPool(makeSession(cwd, "idle")) as unknown as PgPool;
      const taskId = randomUUID();
      const made = await seed(pool, root, taskId, cwd, 5);

      const prunable = await selectPrunableCheckpoints(pool, taskId, 2);

      expect(prunable.map((p) => p.id)).toEqual(made.slice(0, 3).map((c) => c.id));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keep=0 makes every agent snapshot prunable, including the newest", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-zero-"));
    try {
      const cwd = join(root, "cwd");
      const pool = new FakeCheckpointPool(makeSession(cwd, "idle")) as unknown as PgPool;
      const taskId = randomUUID();
      const made = await seed(pool, root, taskId, cwd, 3);

      const prunable = await selectPrunableCheckpoints(pool, taskId, 0);

      expect(prunable.map((p) => p.id)).toEqual(made.map((c) => c.id));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keep=0 still retains the newest imported snapshot (legacy/runs carrier)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-carrier-"));
    try {
      const cwd = join(root, "cwd");
      const pool = new FakeCheckpointPool(makeSession(cwd, "idle")) as unknown as PgPool;
      const taskId = randomUUID();
      const imported = await seed(pool, root, taskId, cwd, 2, "imported");
      const agents = await seed(pool, root, taskId, cwd, 2, "agent");
      const [oldestImport, newestImport] = imported as [Checkpoint, Checkpoint];
      const [firstAgent, lastAgent] = agents as [Checkpoint, Checkpoint];

      const prunable = await selectPrunableCheckpoints(pool, taskId, 0);
      const prunableIds = prunable.map((p) => p.id);

      expect(prunableIds.sort()).toEqual([oldestImport.id, firstAgent.id, lastAgent.id].sort());
      expect(prunableIds).not.toContain(newestImport.id);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("keep=0 on an imported-only task prunes nothing", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-imported-only-"));
    try {
      const cwd = join(root, "cwd");
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskId = randomUUID();
      await seed(pool, root, taskId, cwd, 1, "imported");

      const result = await pruneTaskCheckpoints(pool, taskId, { keep: 0 });

      expect(result.deleted).toBe(0);
      expect(fake.checkpoints).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("pruneTaskCheckpoints deletes old snapshot dirs + rows and keeps the latest K", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-"));
    try {
      const cwd = join(root, "cwd");
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskId = randomUUID();
      const made = await seed(pool, root, taskId, cwd, 5);

      const result = await pruneTaskCheckpoints(pool, taskId, { keep: 2, artifactsRoot: root });

      expect(result.deleted).toBe(3);
      expect(fake.checkpoints).toHaveLength(2);
      // The 3 oldest snapshot dirs are gone; the 2 newest remain on disk.
      for (const old of made.slice(0, 3)) {
        expect(await exists(old.cwd_snapshot_path)).toBe(false);
      }
      for (const kept of made.slice(3)) {
        expect(await exists(kept.cwd_snapshot_path)).toBe(true);
      }
      // Idempotent: a second prune removes nothing.
      expect((await pruneTaskCheckpoints(pool, taskId, { keep: 2, artifactsRoot: root })).deleted).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("pruneTaskCheckpoints never touches other tasks", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-iso-"));
    try {
      const cwd = join(root, "cwd");
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskA = randomUUID();
      const taskB = randomUUID();
      await seed(pool, root, taskA, cwd, 4);
      const bCheckpoints = await seed(pool, root, taskB, cwd, 2);

      await pruneTaskCheckpoints(pool, taskA, { keep: 1, artifactsRoot: root });

      expect(fake.checkpoints.filter((c) => c.task_id === taskA)).toHaveLength(1);
      expect(fake.checkpoints.filter((c) => c.task_id === taskB)).toHaveLength(2);
      for (const kept of bCheckpoints) {
        expect(await exists(kept.cwd_snapshot_path)).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("flag-enabled sibling chats share one project retention quota", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-project-retention-"));
    try {
      const fake = new FakeCheckpointPool(makeSession("/tmp/does-not-matter", "idle"));
      const pool = fake as unknown as PgPool;
      const projectId = randomUUID();
      const taskA = randomUUID();
      const taskB = randomUUID();
      fake.setTaskProject(taskA, projectId, true);
      fake.setTaskProject(taskB, projectId, true);
      const sameProject = [
        checkpointRow("a-old", taskA, 1, join(root, "_checkpoints", taskA, "a-old")),
        checkpointRow("b-old", taskB, 2, join(root, "_checkpoints", taskB, "b-old")),
        checkpointRow("a-new", taskA, 3, join(root, "_checkpoints", taskA, "a-new")),
        checkpointRow("b-new", taskB, 4, join(root, "_checkpoints", taskB, "b-new")),
      ];
      fake.checkpoints.push(...sameProject);

      const prunable = await selectPrunableCheckpoints(pool, taskA, CHECKPOINT_RETENTION_PER_PROJECT);

      expect(prunable.map((checkpoint) => checkpoint.id)).toEqual(["a-old"]);
      await pruneTaskCheckpoints(pool, taskB, { artifactsRoot: root });
      expect(fake.checkpoints.map((checkpoint) => checkpoint.id).sort()).toEqual(["a-new", "b-new", "b-old"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("project keep=0 preserves the newest imported carrier for every sibling chat", async () => {
    const fake = new FakeCheckpointPool(makeSession("/tmp/does-not-matter", "idle"));
    const pool = fake as unknown as PgPool;
    const projectId = randomUUID();
    const taskA = randomUUID();
    const taskB = randomUUID();
    fake.setTaskProject(taskA, projectId, true);
    fake.setTaskProject(taskB, projectId, true);
    const make = (
      id: string,
      taskId: string,
      createdAtMs: number,
      triggeredBy: CheckpointRow["triggered_by"],
    ): CheckpointRow => ({
      ...checkpointRow(id, taskId, createdAtMs),
      triggered_by: triggeredBy,
    });
    fake.checkpoints.push(
      make("a-import-old", taskA, 1, "imported"),
      make("b-import-old", taskB, 2, "imported"),
      make("a-import-new", taskA, 3, "imported"),
      make("b-import-new", taskB, 4, "imported"),
      make("a-agent", taskA, 5, "agent"),
      make("b-agent", taskB, 6, "agent"),
    );

    const prunable = await selectPrunableCheckpoints(pool, taskA, 0);

    expect(prunable.map((checkpoint) => checkpoint.id)).toEqual(["a-import-old", "b-import-old", "a-agent", "b-agent"]);
  });

  test("flag-off sibling chats keep independent task retention", async () => {
    const fake = new FakeCheckpointPool(makeSession("/tmp/does-not-matter", "idle"));
    const pool = fake as unknown as PgPool;
    const projectId = randomUUID();
    const taskA = randomUUID();
    const taskB = randomUUID();
    fake.setTaskProject(taskA, projectId, false);
    fake.setTaskProject(taskB, projectId, false);
    fake.checkpoints.push(
      checkpointRow("a-old", taskA, 1),
      checkpointRow("a-new", taskA, 2),
      checkpointRow("b-old", taskB, 3),
      checkpointRow("b-new", taskB, 4),
    );

    const prunable = await selectPrunableCheckpoints(pool, taskA, 1);

    expect(prunable.map((checkpoint) => checkpoint.id)).toEqual(["a-old"]);
  });

  test("pruneTaskCheckpoints is a no-op when the count is within the retention limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-noop-"));
    try {
      const cwd = join(root, "cwd");
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskId = randomUUID();
      await seed(pool, root, taskId, cwd, 2);

      expect((await pruneTaskCheckpoints(pool, taskId, { keep: 3, artifactsRoot: root })).deleted).toBe(0);
      expect(fake.checkpoints).toHaveLength(2);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("never prunes user-triggered checkpoints, even past the retention limit", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-user-"));
    try {
      const cwd = join(root, "cwd");
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskId = randomUUID();
      const userCps = await seed(pool, root, taskId, cwd, 2, "user");
      await seed(pool, root, taskId, cwd, 4, "agent"); // 4 agent autosnapshots

      const { deleted } = await pruneTaskCheckpoints(pool, taskId, { keep: 1, artifactsRoot: root });

      // Both user checkpoints survive; agent snapshots are capped to the latest 1 → 3 deleted.
      expect(deleted).toBe(3);
      expect(fake.checkpoints.filter((c) => c.triggered_by === "user")).toHaveLength(2);
      expect(fake.checkpoints.filter((c) => c.triggered_by === "agent")).toHaveLength(1);
      for (const u of userCps) {
        expect(await exists(u.cwd_snapshot_path)).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("on equal created_at, retains the highest ids (deterministic tie-break)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-tie-break-"));
    try {
      const cwd = "/tmp/does-not-matter";
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskId = randomUUID();
      const sameTs = new Date(1_700_000_000_000);
      // Five agent rows sharing one created_at; paths are nonexistent (rm is a force no-op).
      for (const id of ["a", "b", "c", "d", "e"]) {
        fake.checkpoints.push({
          id,
          task_id: taskId,
          session_id: null,
          parent_checkpoint_id: null,
          cwd_snapshot_path: join(root, "_checkpoints", taskId, id),
          preview_path: null,
          triggered_by: "agent",
          note: null,
          created_at: sameTs,
        });
      }

      const prunable = await selectPrunableCheckpoints(pool, taskId, 2);
      // Keep the 2 highest ids (d, e); prune the 3 lowest (a, b, c).
      expect(prunable.map((p) => p.id).sort()).toEqual(["a", "b", "c"]);

      await pruneTaskCheckpoints(pool, taskId, { keep: 2, artifactsRoot: root });
      expect(fake.checkpoints.map((c) => c.id).sort()).toEqual(["d", "e"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a failed row does not abort the batch and is left intact (continue-on-error)", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-partial-"));
    try {
      const cwd = join(root, "cwd");
      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      const pool = fake as unknown as PgPool;
      const taskId = randomUUID();
      const made = await seed(pool, root, taskId, cwd, 4, "agent"); // keep 1 → 3 prunable (oldest first)
      const middle = made[1]; // a prunable row whose DELETE we force to fail
      if (!middle) throw new Error("seed did not create the expected checkpoints");
      fake.failDeleteId = middle.id;

      const { deleted } = await pruneTaskCheckpoints(pool, taskId, { keep: 1, artifactsRoot: root });

      expect(deleted).toBe(2); // the other two prunable rows succeeded
      expect(fake.checkpoints.some((c) => c.id === middle.id)).toBe(true); // failed row kept (dir + row not both gone)
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("does not delete a DB-sourced snapshot path outside the checkpoint root", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-prune-containment-"));
    try {
      const taskId = randomUUID();
      const outsidePath = join(root, "projects", randomUUID());
      await writeFiles(outsidePath, { "keep.txt": "must survive" });
      const fake = new FakeCheckpointPool(makeSession("/tmp/does-not-matter", "idle"));
      fake.checkpoints.push(checkpointRow("outside", taskId, 1, outsidePath));

      const result = await pruneTaskCheckpoints(fake as unknown as PgPool, taskId, {
        keep: 0,
        artifactsRoot: root,
      });

      expect(result).toEqual({ deleted: 0, bytesFreed: 0 });
      expect(await exists(join(outsidePath, "keep.txt"))).toBe(true);
      expect(fake.checkpoints.map((checkpoint) => checkpoint.id)).toEqual(["outside"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("content-identical files hard-link to a sibling chat checkpoint and count the collision once", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-project-dedup-"));
    resetProjectCheckpointDedupMetricsForTest();
    try {
      const projectId = randomUUID();
      const taskA = randomUUID();
      const taskB = randomUUID();
      const cwd = join(root, "projects", projectId);
      const priorSnapshot = join(root, "_checkpoints", taskA, randomUUID());
      await writeFiles(cwd, { "index.html": "<h1>shared bytes</h1>", "unique.txt": "new" });
      await writeFiles(priorSnapshot, { "index.html": "<h1>shared bytes</h1>", "old.txt": "old" });

      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      fake.setTaskProject(taskA, projectId, true);
      fake.setTaskProject(taskB, projectId, true);
      fake.dedupSources = [{ project_id: projectId, cwd_snapshot_path: priorSnapshot }];

      const checkpoint = await createCheckpoint(fake as unknown as PgPool, {
        taskId: taskB,
        sessionId: randomUUID(),
        cwdPath: cwd,
        triggeredBy: "agent",
        artifactsRoot: root,
      });

      const prior = await stat(join(priorSnapshot, "index.html"));
      const deduplicated = await stat(join(checkpoint.cwd_snapshot_path, "index.html"));
      const unique = await stat(join(checkpoint.cwd_snapshot_path, "unique.txt"));
      expect(deduplicated.ino).toBe(prior.ino);
      expect(unique.ino).not.toBe(prior.ino);
      expect(getProjectCheckpointDedupMetrics(projectId)).toEqual({
        collisionCount: 1,
        bytesSaved: Buffer.byteLength("<h1>shared bytes</h1>"),
      });
    } finally {
      resetProjectCheckpointDedupMetricsForTest();
      await rm(root, { recursive: true, force: true });
    }
  });

  test("same bytes with different executable bits stay independent and keep both modes", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-checkpoint-project-dedup-mode-"));
    resetProjectCheckpointDedupMetricsForTest();
    try {
      const projectId = randomUUID();
      const taskA = randomUUID();
      const taskB = randomUUID();
      const cwd = join(root, "projects", projectId);
      const priorSnapshot = join(root, "_checkpoints", taskA, randomUUID());
      const relativePath = "bin/tool.sh";
      await writeFiles(cwd, { [relativePath]: "#!/bin/sh\necho shared\n" });
      await writeFiles(priorSnapshot, { [relativePath]: "#!/bin/sh\necho shared\n" });
      await chmod(join(cwd, relativePath), 0o644);
      await chmod(join(priorSnapshot, relativePath), 0o755);

      const fake = new FakeCheckpointPool(makeSession(cwd, "idle"));
      fake.setTaskProject(taskA, projectId, true);
      fake.setTaskProject(taskB, projectId, true);
      fake.dedupSources = [{ project_id: projectId, cwd_snapshot_path: priorSnapshot }];

      const checkpoint = await createCheckpoint(fake as unknown as PgPool, {
        taskId: taskB,
        sessionId: randomUUID(),
        cwdPath: cwd,
        triggeredBy: "agent",
        artifactsRoot: root,
      });

      const prior = await stat(join(priorSnapshot, relativePath));
      const current = await stat(join(checkpoint.cwd_snapshot_path, relativePath));
      expect(current.ino).not.toBe(prior.ino);
      expect(prior.mode & 0o777).toBe(0o755);
      expect(current.mode & 0o777).toBe(0o644);
      expect(getProjectCheckpointDedupMetrics(projectId)).toEqual({
        collisionCount: 0,
        bytesSaved: 0,
      });
    } finally {
      resetProjectCheckpointDedupMetricsForTest();
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const abs = join(root, path);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf-8");
  }
}

function makeSession(cwdPath: string, status: "idle" | "queued" | "running" | "awaiting_user" | "compacting") {
  return {
    id: randomUUID(),
    task_id: randomUUID(),
    provider: "claude",
    provider_session_id: null,
    provider_options: {},
    cwd_path: cwdPath,
    status,
    created_at: new Date(),
    updated_at: new Date(),
    last_message_at: null,
  };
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

function checkpointRow(
  id: string,
  taskId: string,
  createdAtMs: number,
  snapshotPath = `/tmp/missing-${id}`,
): CheckpointRow {
  return {
    id,
    task_id: taskId,
    session_id: null,
    parent_checkpoint_id: null,
    cwd_snapshot_path: snapshotPath,
    preview_path: null,
    triggered_by: "agent",
    note: null,
    created_at: new Date(createdAtMs),
  };
}

class FakeCheckpointPool {
  checkpoints: CheckpointRow[] = [];
  failDeleteId: string | null = null;
  statusTransitions: string[] = [];
  dedupSources: Array<{ project_id: string; cwd_snapshot_path: string }> = [];
  private readonly taskProjects = new Map<string, string | null>();
  private readonly workspaceEnabledProjects = new Set<string>();

  constructor(private readonly session: ReturnType<typeof makeSession>) {}

  setTaskProject(taskId: string, projectId: string | null, enabled: boolean): void {
    this.taskProjects.set(taskId, projectId);
    if (projectId && enabled) this.workspaceEnabledProjects.add(projectId);
  }

  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("checkpoint_dedup_sources")) {
      return rows(this.dedupSources as T[]);
    }

    if (sql.includes("id NOT IN")) {
      const taskId = params[0] as string;
      const keep = Math.max(0, params[1] as number);
      const carriers = (params[2] as string[] | undefined) ?? [];
      const projectId = this.taskProjects.get(taskId) ?? null;
      const projectScoped = projectId !== null && this.workspaceEnabledProjects.has(projectId);
      // Mirror the SQL: flag-enabled tasks retain across the project; legacy tasks retain by task.
      // The newest carrier of every trigger class remains protected per task.
      const byOldest = (a: CheckpointRow, b: CheckpointRow) =>
        a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
      const forTask = this.checkpoints
        .filter((row) => {
          if (row.triggered_by === "user") return false;
          return projectScoped ? this.taskProjects.get(row.task_id) === projectId : row.task_id === taskId;
        })
        .sort(byOldest);
      const newestCarrierIds = new Set<string>();
      for (const row of forTask) {
        if (!carriers.includes(row.triggered_by)) continue;
        const matching = forTask.filter(
          (candidate) => candidate.task_id === row.task_id && candidate.triggered_by === row.triggered_by,
        );
        const newest = matching.sort(byOldest).at(-1);
        if (newest) newestCarrierIds.add(newest.id);
      }
      const prunable = forTask
        .slice(0, Math.max(0, forTask.length - keep))
        .filter((row) => !newestCarrierIds.has(row.id));
      return rows(prunable.map((row) => ({ id: row.id, cwd_snapshot_path: row.cwd_snapshot_path })) as T[]);
    }

    if (sql.includes("JOIN tasks")) {
      return rows([{ created_by: "user-1", team_id: "team-1" }] as T[]);
    }

    if (sql.includes("UPDATE agent_sessions") && sql.includes("SET status = 'running'")) {
      const [id, expectedStatus] = params as [string, ReturnType<typeof makeSession>["status"]];
      if (id === this.session.id && this.session.status === expectedStatus) {
        this.session.status = "running";
        this.statusTransitions.push("running");
        return rows([{ id }] as T[]);
      }
      return rows([]);
    }

    if (sql.includes("UPDATE agent_sessions") && sql.includes("SET status = $2")) {
      const [id, status] = params as [string, ReturnType<typeof makeSession>["status"]];
      if (id === this.session.id && this.session.status === "running") {
        this.session.status = status;
        this.statusTransitions.push(status);
      }
      return rows([]);
    }

    if (sql.includes("FROM agent_sessions")) {
      const found = params[0] === this.session.id ? [this.session] : [];
      return rows(found as T[]);
    }

    if (sql.includes("DELETE FROM checkpoints")) {
      const id = params[0] as string;
      if (this.failDeleteId === id) throw new Error(`simulated DELETE failure for ${id}`);
      const before = this.checkpoints.length;
      this.checkpoints = this.checkpoints.filter((row) => row.id !== id);
      return { rows: [] as T[], rowCount: before - this.checkpoints.length };
    }

    if (sql.includes("FROM checkpoints") && sql.includes("WHERE id = $1")) {
      return rows(this.checkpoints.filter((row) => row.id === params[0]) as T[]);
    }

    if (sql.includes("SELECT id FROM checkpoints WHERE task_id = $1")) {
      const latest = this.checkpoints.filter((row) => row.task_id === params[0]).at(-1);
      return rows((latest ? [{ id: latest.id }] : []) as T[]);
    }

    if (sql.includes("INSERT INTO checkpoints")) {
      const inserted: CheckpointRow = {
        id: params[0] as string,
        task_id: params[1] as string,
        session_id: (params[2] as string | null) ?? null,
        parent_checkpoint_id: (params[3] as string | null) ?? null,
        cwd_snapshot_path: params[4] as string,
        preview_path: (params[5] as string | null) ?? null,
        triggered_by: params[6] as CheckpointRow["triggered_by"],
        note: (params[7] as string | null) ?? null,
        created_at: new Date(1_700_000_000_000 + this.checkpoints.length),
      };
      this.checkpoints.push(inserted);
      return rows([inserted] as T[]);
    }

    if (sql.includes("FROM checkpoints") && sql.includes("WHERE session_id = $1")) {
      return rows(this.checkpoints.filter((row) => row.session_id === params[0]) as T[]);
    }

    return rows([]);
  }
}

function rows<T>(rowsValue: T[]): { rows: T[]; rowCount: number } {
  return { rows: rowsValue, rowCount: rowsValue.length };
}
