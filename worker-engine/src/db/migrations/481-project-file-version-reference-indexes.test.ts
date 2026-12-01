import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/481-project-file-version-reference-indexes.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file(
  "src/db/migrations/481-project-file-version-reference-indexes.down.sql",
).text();
const FILES_INDEX = "idx_project_files_current_version_id";
const USAGE_INDEX = "idx_agent_file_usage_file_version_id";
const INDEXES = [
  { table: "project_files", name: FILES_INDEX, column: "current_version_id" },
  { table: "agent_file_usage", name: USAGE_INDEX, column: "file_version_id" },
] as const;
const DB_REACHABLE = await isDbReachable();

async function indexColumns(client: PgClient, table: string, indexName: string) {
  const result = await client.query<{ column_name: string; ordinal: number; partial: boolean }>(
    `SELECT a.attname AS column_name,
            k.ordinality::int AS ordinal,
            i.indpred IS NOT NULL AS partial
       FROM pg_index i
       JOIN pg_class c ON c.oid = i.indexrelid
       JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ordinality) ON true
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
      WHERE i.indrelid = $1::regclass
        AND c.relname = $2
      ORDER BY k.ordinality`,
    [table, indexName],
  );
  return result.rows;
}

async function indexCount(client: PgClient, indexName: string): Promise<string | undefined> {
  const result = await client.query<{ count: string }>(
    `SELECT count(*)::text AS count
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relname = $1`,
    [indexName],
  );
  return result.rows[0]?.count;
}

async function scansInThisTransaction(client: PgClient, indexName: string): Promise<number> {
  const result = await client.query<{ scans: string }>(
    `SELECT pg_stat_get_xact_numscans($1::regclass)::text AS scans`,
    [indexName],
  );
  return Number(result.rows[0]?.scans ?? 0);
}

describe.skipIf(!DB_REACHABLE)("481 project file version reference indexes migration", () => {
  test("applies, indexes both columns, rolls back, and reapplies idempotently", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);
      for (const { table, name, column } of INDEXES) {
        expect(await indexColumns(client, table, name)).toEqual([{ column_name: column, ordinal: 1, partial: false }]);
      }

      await client.query(MIGRATION_DOWN_SQL);
      for (const { name } of INDEXES) expect(await indexCount(client, name)).toBe("0");

      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);
      for (const { name } of INDEXES) expect(await indexCount(client, name)).toBe("1");
    });
  });

  // An interrupted CONCURRENTLY build leaves an invalid index under the name; any
  // other same-named index is just as useless to the purge. Neither may pass as done.
  for (const impostor of [
    {
      label: "left invalid by an interrupted build",
      setup: [
        `CREATE INDEX ${FILES_INDEX} ON project_files (current_version_id)`,
        // What a cancelled CREATE INDEX CONCURRENTLY leaves behind; the test role is the database superuser.
        `UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${FILES_INDEX}'::regclass`,
      ],
    },
    { label: "on another column", setup: [`CREATE INDEX ${FILES_INDEX} ON project_files (project_id)`] },
    {
      label: "partial",
      setup: [`CREATE INDEX ${FILES_INDEX} ON project_files (current_version_id) WHERE deleted_at IS NULL`],
    },
    { label: "on an expression", setup: [`CREATE INDEX ${FILES_INDEX} ON project_files ((current_version_id::text))`] },
  ]) {
    test(`a same-named index ${impostor.label} stops the migration instead of counting as the fix`, async () => {
      await withTx(await getTestPool(), async (client) => {
        await client.query(MIGRATION_DOWN_SQL);
        for (const statement of impostor.setup) await client.query(statement);
        await expect(client.query(MIGRATION_SQL)).rejects.toThrow(
          `index ${FILES_INDEX} exists but is not a valid index on project_files(current_version_id)`,
        );
      });
    });
  }

  test("with the indexes already built, the migration does not wait for a table another writer holds", async () => {
    const pool = await getTestPool();
    // The state a hand-built CONCURRENTLY index leaves behind, committed so a second connection sees it.
    for (const { table, name, column } of INDEXES) {
      await pool.query(`CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${column})`);
    }
    const writer = await pool.connect();
    const deploy = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("LOCK TABLE project_files, agent_file_usage IN ROW EXCLUSIVE MODE");

      // The control: a bare CREATE INDEX IF NOT EXISTS queues for the table lock even though
      // the index exists, so it would stall every later writer behind it.
      await deploy.query("BEGIN");
      await deploy.query("SET LOCAL lock_timeout = '200ms'");
      await expect(
        deploy.query(`CREATE INDEX IF NOT EXISTS ${FILES_INDEX} ON project_files (current_version_id)`),
      ).rejects.toThrow("canceling statement due to lock timeout");
      await deploy.query("ROLLBACK");

      await deploy.query("BEGIN");
      await deploy.query(MIGRATION_SQL);
      await deploy.query("ROLLBACK");
    } finally {
      await writer.query("ROLLBACK").catch(() => undefined);
      await deploy.query("ROLLBACK").catch(() => undefined);
      writer.release();
      deploy.release();
    }
  });

  test("hard-deleting a file clears references to its versions through the new indexes", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);

      const teamId = randomUUID();
      const userId = randomUUID();
      const projectId = randomUUID();
      const taskId = randomUUID();
      await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Version purge', $2)`, [
        teamId,
        `vp-${teamId}`,
      ]);
      await client.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Version owner', $3)`,
        [userId, `vp-${userId}@test.local`, teamId],
      );
      await client.query(
        `INSERT INTO projects (id, team_id, name, slug, visibility, created_by)
         VALUES ($1, $2, 'Version purge', $3, 'private', $4)`,
        [projectId, teamId, `vp-${projectId}`, userId],
      );
      await client.query(
        `INSERT INTO tasks (id, title, status, team_id, project_id) VALUES ($1, 'Version purge', 'completed', $2, $3)`,
        [taskId, teamId, projectId],
      );

      // The purged file has three versions. A second, live file points its
      // current version at one of them (the reference the purge must clear),
      // and an agent usage row of the live file names another.
      const purgedId = randomUUID();
      const liveId = randomUUID();
      for (const fileId of [purgedId, liveId]) {
        await client.query(
          `INSERT INTO project_files
             (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, deleted_at)
           VALUES ($1, $2, 'file', $3, 'text/plain', 1, $4, 'active', $5)`,
          [fileId, projectId, `${fileId}.txt`, `tests/${fileId}.txt`, fileId === purgedId ? new Date() : null],
        );
      }
      const versionIds: string[] = [];
      for (const versionNumber of [1, 2, 3]) {
        const versionId = randomUUID();
        versionIds.push(versionId);
        await client.query(
          `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes)
           VALUES ($1, $2, $3, $4, 1)`,
          [versionId, purgedId, versionNumber, `tests/${purgedId}/v${versionNumber}`],
        );
      }
      await client.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [versionIds[0], liveId]);
      const usageId = randomUUID();
      await client.query(
        `INSERT INTO agent_file_usage (id, task_id, file_id, file_version_id, usage_type)
         VALUES ($1, $2, $3, $4, 'reference_only')`,
        [usageId, taskId, liveId, versionIds[1]],
      );

      // These tables are tiny, so the planner would pick a sequential scan
      // either way. Turning that off asks only whether the SET NULL lookups
      // have an index they can use at all: without this migration they have
      // none, and the per-transaction scan counters below stay where they were.
      await client.query("SET LOCAL enable_seqscan = off");
      const filesBefore = await scansInThisTransaction(client, FILES_INDEX);
      const usageBefore = await scansInThisTransaction(client, USAGE_INDEX);

      await client.query(`DELETE FROM project_files WHERE id = $1`, [purgedId]);

      // One lookup per deleted version in each referencing table.
      expect(await scansInThisTransaction(client, FILES_INDEX)).toBeGreaterThanOrEqual(filesBefore + versionIds.length);
      expect(await scansInThisTransaction(client, USAGE_INDEX)).toBeGreaterThanOrEqual(usageBefore + versionIds.length);

      const versions = await client.query<{ count: string }>(
        `SELECT count(*)::text AS count FROM project_file_versions WHERE id = ANY($1::uuid[])`,
        [versionIds],
      );
      expect(versions.rows[0]?.count).toBe("0");
      const live = await client.query<{ current_version_id: string | null }>(
        `SELECT current_version_id FROM project_files WHERE id = $1`,
        [liveId],
      );
      expect(live.rows[0]?.current_version_id).toBeNull();
      const usage = await client.query<{ file_version_id: string | null }>(
        `SELECT file_version_id FROM agent_file_usage WHERE id = $1`,
        [usageId],
      );
      expect(usage.rows[0]?.file_version_id).toBeNull();
    });
  });
});
