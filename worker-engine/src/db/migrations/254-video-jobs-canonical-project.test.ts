import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/254-video-jobs-canonical-project.sql").text();
const DOWN = await Bun.file("src/db/migrations/254-video-jobs-canonical-project.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("254 canonical video job owner migration", () => {
  test("adds the fail-closed XOR owner constraint and canonical result link", () => {
    expect(UP).toContain("ALTER COLUMN video_project_id DROP NOT NULL");
    expect(UP).toContain("ADD COLUMN project_id UUID REFERENCES projects(id) ON DELETE CASCADE");
    expect(UP).toContain("ADD COLUMN result_file_id UUID REFERENCES project_files(id) ON DELETE CASCADE");
    expect(UP).toContain("CREATE INDEX idx_video_generation_jobs_result_file_id");
    expect(UP).toContain("(video_project_id IS NOT NULL) <> (project_id IS NOT NULL)");
    expect(UP).toContain("WHERE project_id IS NOT NULL");
  });

  test("preserves legacy rows and admits canonical rows while rejecting neither/both", () => {
    expect(UP).toMatch(/CHECK \(\(video_project_id IS NOT NULL\) <> \(project_id IS NOT NULL\)\)/);
    expect(UP).toContain("REFERENCES projects(id)");
    expect(DOWN).toContain("WHERE video_project_id IS NULL");
    expect(DOWN).toContain("ALTER COLUMN video_project_id SET NOT NULL");
    expect(DOWN).toContain("DROP CONSTRAINT IF EXISTS video_generation_jobs_result_file_id_fkey");
    expect(DOWN).toContain("DROP INDEX IF EXISTS idx_video_generation_jobs_result_file_id");
  });

  test("refuses rollback while canonical jobs still exist", () => {
    expect(DOWN).toContain("IF EXISTS (SELECT 1 FROM video_generation_jobs WHERE project_id IS NOT NULL)");
    expect(DOWN).toContain("RAISE EXCEPTION");
    expect(DOWN.indexOf("RAISE EXCEPTION")).toBeLessThan(DOWN.indexOf("DROP COLUMN IF EXISTS project_id"));
  });

  test.skipIf(!DB_REACHABLE)("enforces owners, cascades results, and executes the guarded rollback", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `video_jobs_254_${randomUUID().replaceAll("-", "")}`;
    const legacyProject = randomUUID();
    const canonicalProject = randomUUID();
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE projects (id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE project_files (id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE video_projects (id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE tasks (id UUID PRIMARY KEY)`);
      await client.query(`CREATE TABLE agent_sessions (id UUID PRIMARY KEY)`);
      await client.query(`INSERT INTO projects (id) VALUES ($1)`, [canonicalProject]);
      await client.query(`INSERT INTO video_projects (id) VALUES ($1)`, [legacyProject]);
      await client.query(`CREATE TABLE video_generation_jobs (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        video_project_id UUID NOT NULL REFERENCES video_projects(id),
        job_type TEXT NOT NULL DEFAULT 'video'
      )`);
      await client.query(UP);
      await client.query(`INSERT INTO video_generation_jobs (video_project_id) VALUES ($1)`, [legacyProject]);
      await client.query(`INSERT INTO video_generation_jobs (project_id) VALUES ($1)`, [canonicalProject]);
      for (const values of [
        ["NULL", "NULL"],
        ["$1", "$2"],
      ] as const) {
        await client.query("SAVEPOINT xor_check");
        const params = values[0] === "NULL" ? [] : [legacyProject, canonicalProject];
        await expect(
          client.query(
            `INSERT INTO video_generation_jobs (video_project_id, project_id) VALUES (${values[0]}, ${values[1]})`,
            params,
          ),
        ).rejects.toThrow();
        await client.query("ROLLBACK TO SAVEPOINT xor_check");
      }

      // Execute the guard: canonical rows must prevent destructive rollback.
      await client.query("SAVEPOINT down_guard");
      await expect(client.query(DOWN)).rejects.toThrow(
        "Cannot roll back migration 254 while canonical video generation jobs exist",
      );
      await client.query("ROLLBACK TO SAVEPOINT down_guard");
      const owners = await client.query(`SELECT video_project_id, project_id FROM video_generation_jobs`);
      expect(owners.rows).toHaveLength(2);

      // Prove the actual result FK uses CASCADE, not merely that UP spells it.
      const resultFile = randomUUID();
      const resultJob = randomUUID();
      await client.query(`INSERT INTO project_files (id) VALUES ($1)`, [resultFile]);
      await client.query(`INSERT INTO video_generation_jobs (id, project_id, result_file_id) VALUES ($1, $2, $3)`, [
        resultJob,
        canonicalProject,
        resultFile,
      ]);
      await client.query(`DELETE FROM project_files WHERE id = $1`, [resultFile]);
      const removedJob = await client.query(`SELECT id FROM video_generation_jobs WHERE id = $1`, [resultJob]);
      expect(removedJob.rows).toHaveLength(0);

      // Once no canonical rows remain, DOWN must restore the populated legacy table.
      await client.query(`DELETE FROM video_generation_jobs WHERE project_id IS NOT NULL`);
      await client.query(DOWN);
      const columns = await client.query<{ column_name: string; is_nullable: string }>(
        `SELECT column_name, is_nullable FROM information_schema.columns
         WHERE table_schema = $1 AND table_name = 'video_generation_jobs' ORDER BY ordinal_position`,
        [schema],
      );
      expect(columns.rows).toEqual([
        { column_name: "id", is_nullable: "NO" },
        { column_name: "video_project_id", is_nullable: "NO" },
        { column_name: "job_type", is_nullable: "NO" },
      ]);
      const restored = await client.query(`SELECT video_project_id FROM video_generation_jobs`);
      expect(restored.rows).toEqual([{ video_project_id: legacyProject }]);
      const indexes = await client.query<{ indexname: string }>(
        `SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'video_generation_jobs'`,
        [schema],
      );
      expect(indexes.rows.map((row) => row.indexname)).toEqual(["video_generation_jobs_pkey"]);
      await client.query("SAVEPOINT legacy_owner");
      await expect(client.query(`INSERT INTO video_generation_jobs DEFAULT VALUES`)).rejects.toThrow(
        /video_project_id/,
      );
      await client.query("ROLLBACK TO SAVEPOINT legacy_owner");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });
});
