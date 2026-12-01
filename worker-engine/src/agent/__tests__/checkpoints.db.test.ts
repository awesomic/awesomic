import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgClient, type PgPool, withTx } from "../../__tests__/setup.ts";
import { sweepIdleTaskCheckpoints } from "../artifacts-gc.ts";
import { selectPrunableCheckpoints } from "../checkpoints.ts";

const DB_AVAILABLE = await isDbReachable();

// can't reach root cause because: DB availability is an external test-environment capability.
describe.skipIf(!DB_AVAILABLE)("project checkpoint retention SQL", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  test("one flag-enabled project shares keep-N across sibling chats while flag-off stays per task", async () => {
    await withTx(pool, async (client) => {
      const seeded = await seedProject(client);
      const aOld = await seedCheckpoint(client, seeded.taskA, new Date("2026-07-01T00:00:00Z"));
      await seedCheckpoint(client, seeded.taskB, new Date("2026-07-02T00:00:00Z"));
      await seedCheckpoint(client, seeded.taskA, new Date("2026-07-03T00:00:00Z"));
      await seedCheckpoint(client, seeded.taskB, new Date("2026-07-04T00:00:00Z"));

      const projectPrunable = await selectPrunableCheckpoints(client as unknown as PgPool, seeded.taskA, 3);
      expect(projectPrunable.map((checkpoint) => checkpoint.id)).toEqual([aOld]);

      await client.query(`UPDATE projects SET workspace_model_enabled = FALSE WHERE id = $1`, [seeded.projectId]);
      const taskPrunable = await selectPrunableCheckpoints(client as unknown as PgPool, seeded.taskA, 1);
      expect(taskPrunable.map((checkpoint) => checkpoint.id)).toEqual([aOld]);
    });
  });

  test("idle project scope uses the newest sibling activity before pruning the shared quota", async () => {
    const root = await mkdtemp(join(tmpdir(), "project-checkpoint-idle-sql-"));
    try {
      await withTx(pool, async (client) => {
        const stale = new Date("2020-01-01T00:00:00Z");
        const recent = new Date();
        const protectedProject = await seedProject(client, {
          taskAUpdatedAt: stale,
          taskBUpdatedAt: recent,
        });
        const staleProject = await seedProject(client, {
          taskAUpdatedAt: stale,
          taskBUpdatedAt: stale,
        });

        for (const seeded of [protectedProject, staleProject]) {
          for (const [index, taskId] of [seeded.taskA, seeded.taskB, seeded.taskA, seeded.taskB].entries()) {
            const checkpointId = randomUUID();
            const snapshotPath = join(root, "_checkpoints", taskId, checkpointId);
            await mkdir(snapshotPath, { recursive: true });
            await seedCheckpoint(
              client,
              taskId,
              new Date(`2026-07-0${index + 1}T00:00:00Z`),
              checkpointId,
              snapshotPath,
            );
          }
        }

        const result = await sweepIdleTaskCheckpoints(client as unknown as PgPool, {
          artifactsRoot: root,
          idleDays: 30,
          idleKeep: 1,
        });
        expect(result).toEqual({ tasks: 1, deleted: 3, bytesFreed: 0 });

        const remaining = await client.query<{ project_id: string; count: string }>(
          `SELECT t.project_id, COUNT(*)::text AS count
             FROM checkpoints c
             JOIN tasks t ON t.id = c.task_id
            WHERE t.project_id = ANY($1::uuid[])
            GROUP BY t.project_id
            ORDER BY t.project_id`,
          [[protectedProject.projectId, staleProject.projectId]],
        );
        expect(Object.fromEntries(remaining.rows.map((row) => [row.project_id, row.count]))).toEqual({
          [protectedProject.projectId]: "4",
          [staleProject.projectId]: "1",
        });
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

async function seedProject(
  client: PgClient,
  options: { taskAUpdatedAt?: Date; taskBUpdatedAt?: Date } = {},
): Promise<{ projectId: string; taskA: string; taskB: string }> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskA = randomUUID();
  const taskB = randomUUID();
  await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'retention', $2)`, [
    teamId,
    `retention-${teamId}`,
  ]);
  await client.query(
    `INSERT INTO users (id, email, password_hash, name, team_id)
     VALUES ($1, $2, 'x', 'retention', $3)`,
    [userId, `retention-${userId}@test.local`, teamId],
  );
  await client.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by, workspace_model_enabled)
     VALUES ($1, $2, 'retention', $3, $4, TRUE)`,
    [projectId, teamId, `retention-${projectId}`, userId],
  );
  for (const [taskId, title, updatedAt] of [
    [taskA, "chat a", options.taskAUpdatedAt ?? new Date()],
    [taskB, "chat b", options.taskBUpdatedAt ?? new Date()],
  ]) {
    await client.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [taskId, title, teamId, userId, projectId, updatedAt],
    );
  }
  return { projectId, taskA, taskB };
}

async function seedCheckpoint(
  client: PgClient,
  taskId: string,
  createdAt: Date,
  id = randomUUID(),
  snapshotPath = `/tmp/checkpoint-${id}`,
): Promise<string> {
  await client.query(
    `INSERT INTO checkpoints (id, task_id, cwd_snapshot_path, triggered_by, created_at)
     VALUES ($1, $2, $3, 'agent', $4)`,
    [id, taskId, snapshotPath, createdAt],
  );
  return id;
}
