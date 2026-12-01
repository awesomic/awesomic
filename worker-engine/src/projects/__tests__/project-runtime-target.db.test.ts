import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { insertCloudRunnerProjectRuntimeTarget } from "@/modules/projects/index.ts";
import { CLOUD_RUNNER_NAME, RUNTIME_PROVIDER_CLOUD_RUNNER } from "@/runtime/runtime-wire.ts";
import { readProjectRuntimeTarget } from "../project-runtime-target.ts";

const DB_AVAILABLE = await isDbReachable();
const teamIds = new Set<string>();

async function seedProject(pool: PgPool): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  teamIds.add(teamId);
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Runtime target', $2)`, [teamId, `rt-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Owner', $3)`, [
    userId,
    `rt-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, created_by) VALUES ($1, $2, 'Runtime target', $3, $4)`,
    [projectId, teamId, `rt-${projectId}`, userId],
  );
  return projectId;
}

describe.skipIf(!DB_AVAILABLE)("project runtime target reader", () => {
  let pool: PgPool;
  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterEach(async () => {
    if (teamIds.size) await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [[...teamIds]]);
    teamIds.clear();
  });

  test("no row means Vercel", async () => {
    const projectId = await seedProject(pool);
    expect(await readProjectRuntimeTarget(pool, projectId)).toBe("vercel");
  });

  test.each(["vercel", RUNTIME_PROVIDER_CLOUD_RUNNER] as const)("reads a stored %s target", async (target) => {
    const projectId = await seedProject(pool);
    await pool.query(`INSERT INTO project_runtime_target (project_id, target) VALUES ($1, $2)`, [projectId, target]);
    expect(await readProjectRuntimeTarget(pool, projectId)).toBe(target);
  });

  test(`the shared new-project helper inserts ${CLOUD_RUNNER_NAME} only with complete provisioning config`, async () => {
    const projectId = await seedProject(pool);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await insertCloudRunnerProjectRuntimeTarget(client, projectId, {
        cloudRunnerApiKey: "test-key",
        cloudRunnerTemplate: { name: "runner", revision: 2, ref: "runner@2" },
        runtimeControlPlaneUrl: "https://studio.example.test",
      });
      expect(await readProjectRuntimeTarget(client as never, projectId)).toBe(RUNTIME_PROVIDER_CLOUD_RUNNER);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
  });

  test("deleting a project cascades its target", async () => {
    const projectId = await seedProject(pool);
    await pool.query(
      `INSERT INTO project_runtime_target (project_id, target) VALUES ($1, '${RUNTIME_PROVIDER_CLOUD_RUNNER}')`,
      [projectId],
    );
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    const result = await pool.query(`SELECT 1 FROM project_runtime_target WHERE project_id = $1`, [projectId]);
    expect(result.rowCount).toBe(0);
  });
});
