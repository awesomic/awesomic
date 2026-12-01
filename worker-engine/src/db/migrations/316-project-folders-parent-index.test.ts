import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgClient, withTx } from "../../__tests__/setup.ts";

const MIGRATION_SQL = await Bun.file("src/db/migrations/316-project-folders-parent-index.sql").text();
const MIGRATION_DOWN_SQL = await Bun.file("src/db/migrations/316-project-folders-parent-index.down.sql").text();
const FOLDERS_INDEX = "idx_project_folders_parent_folder_id";
const FILES_INDEX = "idx_project_files_parent_folder_id";
const INDEXES = [
  { table: "project_folders", name: FOLDERS_INDEX },
  { table: "project_files", name: FILES_INDEX },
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

describe("316 project folders parent index migration", () => {
  test("creates and drops only the two parent-folder indexes", () => {
    expect(MIGRATION_SQL).toContain(`CREATE INDEX IF NOT EXISTS ${FOLDERS_INDEX}`);
    expect(MIGRATION_SQL).toContain("ON project_folders (parent_folder_id)");
    expect(MIGRATION_SQL).toContain(`CREATE INDEX IF NOT EXISTS ${FILES_INDEX}`);
    expect(MIGRATION_SQL).toContain("ON project_files (parent_folder_id)");
    expect(MIGRATION_SQL).not.toContain("CONCURRENTLY");
    // Non-partial on purpose: cascades also walk soft-deleted children.
    expect(MIGRATION_SQL).not.toMatch(/\bWHERE\b/i);
    expect(MIGRATION_DOWN_SQL.trim().split("\n")).toEqual([
      `DROP INDEX IF EXISTS ${FILES_INDEX};`,
      `DROP INDEX IF EXISTS ${FOLDERS_INDEX};`,
    ]);
  });

  test.skipIf(!DB_REACHABLE)("applies, indexes parent_folder_id, rolls back, and reapplies idempotently", async () => {
    await withTx(await getTestPool(), async (client) => {
      await client.query(MIGRATION_SQL);

      for (const { table, name } of INDEXES) {
        expect(await indexColumns(client, table, name)).toEqual([
          { column_name: "parent_folder_id", ordinal: 1, partial: false },
        ]);
      }

      await client.query(MIGRATION_DOWN_SQL);
      for (const { name } of INDEXES) expect(await indexCount(client, name)).toBe("0");

      await client.query(MIGRATION_SQL);
      await client.query(MIGRATION_SQL);
      for (const { name } of INDEXES) expect(await indexCount(client, name)).toBe("1");
    });
  });

  test.skipIf(!DB_REACHABLE)(
    "a folder delete cascades to descendant folders and their files through the new indexes",
    async () => {
      await withTx(await getTestPool(), async (client) => {
        await client.query(MIGRATION_SQL);

        const teamId = randomUUID();
        const userId = randomUUID();
        const projectId = randomUUID();
        await client.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Folder cascade', $2)`, [
          teamId,
          `fc-${teamId}`,
        ]);
        await client.query(
          `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Folder owner', $3)`,
          [userId, `fc-${userId}@test.local`, teamId],
        );
        await client.query(
          `INSERT INTO projects (id, team_id, name, slug, visibility, created_by)
           VALUES ($1, $2, 'Folder cascade', $3, 'private', $4)`,
          [projectId, teamId, `fc-${projectId}`, userId],
        );

        // root -> child -> grandchild, with a live and a soft-deleted file in each descendant.
        const rootId = randomUUID();
        const childId = randomUUID();
        const grandchildId = randomUUID();
        await client.query(
          `INSERT INTO project_folders (id, project_id, parent_folder_id, name)
           VALUES ($1, $4, NULL, 'root'), ($2, $4, $1, 'child'), ($3, $4, $2, 'grandchild')`,
          [rootId, childId, grandchildId, projectId],
        );
        const fileIds: string[] = [];
        for (const folderId of [childId, grandchildId]) {
          for (const deleted of [false, true]) {
            const fileId = randomUUID();
            fileIds.push(fileId);
            await client.query(
              `INSERT INTO project_files
                 (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, deleted_at)
               VALUES ($1, $2, $3, 'file', $4, 'text/plain', 1, $5, 'active', $6)`,
              [fileId, projectId, folderId, `${fileId}.txt`, `tests/${fileId}.txt`, deleted ? new Date() : null],
            );
          }
        }

        // These tables are tiny, so the planner would pick a sequential scan
        // either way. Turning that off asks only whether the cascade has an
        // index it can use at all: without this migration it has none, and the
        // per-transaction scan counters below stay where they were.
        await client.query("SET LOCAL enable_seqscan = off");
        const foldersBefore = await scansInThisTransaction(client, FOLDERS_INDEX);
        const filesBefore = await scansInThisTransaction(client, FILES_INDEX);

        await client.query(`DELETE FROM project_folders WHERE id = $1`, [rootId]);

        expect(await scansInThisTransaction(client, FOLDERS_INDEX)).toBeGreaterThan(foldersBefore);
        expect(await scansInThisTransaction(client, FILES_INDEX)).toBeGreaterThan(filesBefore);

        const remainingFolders = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM project_folders WHERE id = ANY($1::uuid[])`,
          [[rootId, childId, grandchildId]],
        );
        expect(remainingFolders.rows[0]?.count).toBe("0");
        const remainingFiles = await client.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM project_files WHERE id = ANY($1::uuid[])`,
          [fileIds],
        );
        expect(remainingFiles.rows[0]?.count).toBe("0");
      });
    },
  );
});
