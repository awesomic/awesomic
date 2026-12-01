import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";

const migration194 = await Bun.file("src/db/migrations/194-project-workspace-rollout-apply.sql").text();
const migration195 = await Bun.file("src/db/migrations/195-project-workspace-rollout-enabled-fence.sql").text();
const migration195Down = await Bun.file(
  "src/db/migrations/195-project-workspace-rollout-enabled-fence.down.sql",
).text();
const DB_AVAILABLE = await isDbReachable();

describe("195 project workspace rollout enabled fence migration", () => {
  test("replaces the existing trigger function without recreating its tables or triggers", () => {
    expect(migration195).toContain("CREATE OR REPLACE FUNCTION fence_project_workspace_rollout_mutation()");
    expect(migration195).toContain("state IN ('quiescing', 'quiesced', 'applying', 'enabled', 'failed')");
    expect(migration195).toContain("state = 'applied' AND origin <> 'native_project'");
    expect(migration195).not.toMatch(/CREATE TABLE|CREATE TRIGGER|DROP TABLE|DROP TRIGGER/i);
    expect(migration195Down).toContain("CREATE OR REPLACE FUNCTION fence_project_workspace_rollout_mutation()");
    expect(migration195Down).toContain("state IN ('quiescing', 'quiesced', 'applying', 'failed')");
    expect(migration195Down).not.toContain("'applying', 'enabled', 'failed'");
    expect(migration195Down).not.toMatch(/CREATE TABLE|CREATE TRIGGER|DROP TABLE|DROP TRIGGER/i);
  });
});

describe.skipIf(!DB_AVAILABLE)("195 enabled fence live PostgreSQL upgrade contract", () => {
  test("upgrades an already-applied 194 trigger and rejects enabled Files and folder writes", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `rollout_195_upgrade_${randomUUID().replaceAll("-", "")}`;
    const enabledProjectId = randomUUID();
    const nativeProjectId = randomUUID();
    const trigger194 = migration194.slice(
      migration194.indexOf("CREATE FUNCTION fence_project_workspace_rollout_mutation"),
    );
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE projects (id UUID PRIMARY KEY)`);
      await client.query(
        `CREATE TABLE project_workspace_rollout_state (
           project_id UUID PRIMARY KEY,
           origin TEXT NOT NULL,
           state TEXT NOT NULL
         )`,
      );
      await client.query(`CREATE TABLE project_files (id UUID PRIMARY KEY, project_id UUID NOT NULL)`);
      await client.query(`CREATE TABLE project_folders (id UUID PRIMARY KEY, project_id UUID NOT NULL)`);
      await client.query(trigger194);
      await client.query(`INSERT INTO projects (id) VALUES ($1), ($2)`, [enabledProjectId, nativeProjectId]);
      await client.query(
        `INSERT INTO project_workspace_rollout_state (project_id, origin, state)
         VALUES ($1, 'migrated_project', 'enabled'), ($2, 'native_project', 'applied')`,
        [enabledProjectId, nativeProjectId],
      );

      const preUpgradeFileId = randomUUID();
      await client.query(`INSERT INTO project_files (id, project_id) VALUES ($1, $2)`, [
        preUpgradeFileId,
        enabledProjectId,
      ]);
      await client.query(`DELETE FROM project_files WHERE id = $1`, [preUpgradeFileId]);

      await client.query(migration195);

      for (const table of ["project_files", "project_folders"] as const) {
        await client.query("SAVEPOINT enabled_insert");
        let enabledError: unknown;
        try {
          await client.query(`INSERT INTO ${table} (id, project_id) VALUES ($1, $2)`, [randomUUID(), enabledProjectId]);
        } catch (error) {
          enabledError = error;
        }
        expect(enabledError).toMatchObject({
          code: "P0001",
          message: "PROJECT_WORKSPACE_ROLLOUT_ADMISSION_BLOCKED",
        });
        await client.query("ROLLBACK TO SAVEPOINT enabled_insert");
      }

      await client.query(`INSERT INTO project_files (id, project_id) VALUES ($1, $2)`, [randomUUID(), nativeProjectId]);
      await client.query(`INSERT INTO project_folders (id, project_id) VALUES ($1, $2)`, [
        randomUUID(),
        nativeProjectId,
      ]);

      await client.query(migration195Down);
      await client.query(`INSERT INTO project_files (id, project_id) VALUES ($1, $2)`, [
        randomUUID(),
        enabledProjectId,
      ]);
      await client.query(`INSERT INTO project_folders (id, project_id) VALUES ($1, $2)`, [
        randomUUID(),
        enabledProjectId,
      ]);
      await client.query("ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
});
