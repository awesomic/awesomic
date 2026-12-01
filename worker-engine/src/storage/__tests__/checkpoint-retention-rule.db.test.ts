import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../__tests__/setup.ts";
import { selectPrunableCheckpoints } from "../../agent/checkpoints.ts";
import {
  isCheckpointRetentionTaskActive,
  selectCheckpointRetentionTasks,
  selectPrunableUserCheckpoints,
} from "../rules/checkpoint-retention.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("checkpoint retention SQL selection", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("selects inactive tasks with over-cap auto/imported checkpoints and excludes in-flight sessions", async () => {
    await withTx(pool, async (client) => {
      const root = await mkdtemp(join(tmpdir(), "checkpoint-retention-db-"));
      try {
        const seed = await createSeed(client, root);
        const inactiveTask = await seed.task("inactive auto task");
        const runningTask = await seed.task("running auto task");
        const queuedTask = await seed.task("queued auto task");
        const awaitingTask = await seed.task("awaiting auto task");
        const compactingTask = await seed.task("compacting auto task");
        await seed.session(runningTask, "running");
        await seed.session(queuedTask, "queued");
        await seed.session(awaitingTask, "awaiting_user");
        await seed.session(compactingTask, "compacting");
        await seed.checkpointSeries(inactiveTask, ["agent", "agent", "imported", "agent"]);
        await seed.checkpointSeries(runningTask, ["agent", "agent", "agent", "agent"]);
        await seed.checkpointSeries(queuedTask, ["agent", "agent", "agent", "agent"]);
        await seed.checkpointSeries(awaitingTask, ["agent", "agent", "agent", "agent"]);
        await seed.checkpointSeries(compactingTask, ["agent", "agent", "agent", "agent"]);

        const candidates = await selectCheckpointRetentionTasks(client as unknown as PgPool, {
          keep: 2,
          maxUserAgeDays: null,
          batchSize: 10,
          now: () => new Date("2026-07-04T00:00:00Z"),
        });

        expect(candidates.map((c) => c.taskId)).toContain(inactiveTask);
        expect(candidates.map((c) => c.taskId)).not.toContain(runningTask);
        expect(candidates.map((c) => c.taskId)).not.toContain(queuedTask);
        expect(candidates.map((c) => c.taskId)).not.toContain(awaitingTask);
        expect(candidates.map((c) => c.taskId)).not.toContain(compactingTask);
        expect(candidates.find((c) => c.taskId === inactiveTask)?.autoPrunableCount).toBe(2);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("project-scoped retention counts sibling checkpoints together and an active sibling blocks the scope", async () => {
    await withTx(pool, async (client) => {
      const root = await mkdtemp(join(tmpdir(), "checkpoint-retention-project-db-"));
      try {
        const seed = await createSeed(client, root);
        const projectId = await seed.project();
        const taskA = await seed.task("project chat a", projectId);
        const taskB = await seed.task("project chat b", projectId);
        const activeSession = await seed.session(taskB, "running");
        await seed.checkpointSeries(taskA, ["agent", "agent"]);
        await seed.checkpointSeries(taskB, ["agent", "agent"]);

        const blocked = await selectCheckpointRetentionTasks(client as unknown as PgPool, {
          keep: 3,
          maxUserAgeDays: null,
          batchSize: 10,
          now: () => new Date("2026-07-04T00:00:00Z"),
        });
        expect(blocked.map((candidate) => candidate.taskId)).not.toContain(taskA);
        expect(blocked.map((candidate) => candidate.taskId)).not.toContain(taskB);
        expect(await isCheckpointRetentionTaskActive(client as unknown as PgPool, taskA)).toBe(true);

        await client.query(`UPDATE agent_sessions SET status = 'idle' WHERE id = $1`, [activeSession]);
        const candidates = await selectCheckpointRetentionTasks(client as unknown as PgPool, {
          keep: 3,
          maxUserAgeDays: null,
          batchSize: 10,
          now: () => new Date("2026-07-04T00:00:00Z"),
        });
        const projectCandidates = candidates.filter(
          (candidate) => candidate.taskId === taskA || candidate.taskId === taskB,
        );
        expect(projectCandidates).toHaveLength(1);
        expect(projectCandidates[0]?.autoPrunableCount).toBe(1);
        expect(await isCheckpointRetentionTaskActive(client as unknown as PgPool, taskA)).toBe(false);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("keep=0 drops every agent snapshot but never the newest imported carrier", async () => {
    await withTx(pool, async (client) => {
      const root = await mkdtemp(join(tmpdir(), "checkpoint-carrier-db-"));
      try {
        const seed = await createSeed(client, root);
        const mixed = await seed.task("legacy task with live workspace");
        const agentOnly = await seed.task("modern agent-only task");
        const oldImport = await seed.checkpoint(mixed, "imported", new Date("2026-05-28T00:00:00Z"));
        const newImport = await seed.checkpoint(mixed, "imported", new Date("2026-05-28T01:00:00Z"));
        const mixedAgent = await seed.checkpoint(mixed, "agent", new Date("2026-06-10T00:00:00Z"));
        const first = await seed.checkpoint(agentOnly, "agent", new Date("2026-06-01T00:00:00Z"));
        const last = await seed.checkpoint(agentOnly, "agent", new Date("2026-06-02T00:00:00Z"));

        const mixedPrunable = await selectPrunableCheckpoints(client as unknown as PgPool, mixed, 0);
        const agentPrunable = await selectPrunableCheckpoints(client as unknown as PgPool, agentOnly, 0);

        expect(mixedPrunable.map((c) => c.id).sort()).toEqual([oldImport.id, mixedAgent.id].sort());
        expect(mixedPrunable.map((c) => c.id)).not.toContain(newImport.id);
        expect(agentPrunable.map((c) => c.id)).toEqual([first.id, last.id]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });

  test("user age selection is opt-in and keeps the newest user checkpoint", async () => {
    await withTx(pool, async (client) => {
      const root = await mkdtemp(join(tmpdir(), "checkpoint-retention-user-db-"));
      try {
        const seed = await createSeed(client, root);
        const taskId = await seed.task("user age task");
        const older = await seed.checkpoint(taskId, "user", new Date("2026-04-01T00:00:00Z"));
        const old = await seed.checkpoint(taskId, "user", new Date("2026-05-01T00:00:00Z"));
        const newestOld = await seed.checkpoint(taskId, "user", new Date("2026-05-15T00:00:00Z"));

        const disabled = await selectCheckpointRetentionTasks(client as unknown as PgPool, {
          keep: 3,
          maxUserAgeDays: null,
          batchSize: 10,
          now: () => new Date("2026-07-04T00:00:00Z"),
        });
        expect(disabled).not.toContainEqual(expect.objectContaining({ taskId }));

        const candidates = await selectCheckpointRetentionTasks(client as unknown as PgPool, {
          keep: 3,
          maxUserAgeDays: 30,
          batchSize: 10,
          now: () => new Date("2026-07-04T00:00:00Z"),
        });
        expect(candidates.find((c) => c.taskId === taskId)?.userPrunableCount).toBe(2);

        const prunableUsers = await selectPrunableUserCheckpoints(
          client as unknown as PgPool,
          taskId,
          new Date("2026-06-04T00:00:00Z"),
        );
        expect(prunableUsers.map((c) => c.id)).toEqual([older.id, old.id]);
        expect(prunableUsers.map((c) => c.id)).not.toContain(newestOld.id);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

async function createSeed(client: PgClient, root: string) {
  const teamId = randomUUID();
  const userId = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'sweep', $2)`, [teamId, `sweep-${teamId}`]);
  await client.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'sweep', $3)`, [
    userId,
    `sweep-${userId}@test.local`,
    teamId,
  ]);

  return {
    async project(): Promise<string> {
      const projectId = randomUUID();
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, created_by, workspace_model_enabled)
         VALUES ($1, $2, 'sweep', $3, $4, TRUE)`,
        [projectId, teamId, `sweep-${projectId}`, userId],
      );
      return projectId;
    },
    async task(title: string, projectId: string | null = null): Promise<string> {
      const taskId = randomUUID();
      await client.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [taskId, title, teamId, userId, projectId],
      );
      return taskId;
    },
    async session(taskId: string, status: string): Promise<string> {
      const sessionId = randomUUID();
      await client.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $2, 'claude', $3, $4)`,
        [sessionId, taskId, join(root, "cwd", taskId), status],
      );
      return sessionId;
    },
    async checkpointSeries(taskId: string, triggeredBy: Array<"user" | "agent" | "imported">): Promise<void> {
      for (const [i, trigger] of triggeredBy.entries()) {
        await this.checkpoint(taskId, trigger, new Date(1_700_000_000_000 + i));
      }
    },
    async checkpoint(
      taskId: string,
      triggeredBy: "user" | "agent" | "imported",
      createdAt: Date,
    ): Promise<{ id: string; cwdSnapshotPath: string }> {
      const checkpointId = randomUUID();
      const dir = join(root, "snapshots", taskId, `${createdAt.getTime()}-${triggeredBy}-${checkpointId}`);
      await mkdir(dir, { recursive: true });
      await client.query(
        `INSERT INTO checkpoints (id, task_id, cwd_snapshot_path, triggered_by, created_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [checkpointId, taskId, dir, triggeredBy, createdAt],
      );
      return { id: checkpointId, cwdSnapshotPath: dir };
    },
  };
}
