import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const UP = await Bun.file("src/db/migrations/276-project-file-upload-chunks.sql").text();
const DOWN = await Bun.file("src/db/migrations/276-project-file-upload-chunks.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("276 project file upload chunks migration", () => {
  test("keeps ownership manifests non-cascading and constrains every state", () => {
    expect(UP).not.toMatch(/file_id uuid[^,]*references|project_id uuid[^,]*references/i);
    expect(UP).toContain("session_id uuid NOT NULL REFERENCES project_file_upload_sessions(id) ON DELETE CASCADE");
    expect(UP).toContain("'cancel_requested','cleanup_queued','ready','failed','cancelled','expired'");
    expect(UP).toContain("project_file_upload_chunks_live_idx");
    expect(UP).toContain("UNIQUE(session_id, fence_token)");
    expect(UP).toContain("project_file_upload_sessions_ready_terminal");
    expect(DOWN).toMatch(/assembly_attempts[\s\S]*upload_chunks[\s\S]*upload_sessions/);
  });

  test.skipIf(!DB_REACHABLE)("applies constraints and rolls back in real PostgreSQL", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `upload_chunks_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(UP);
      const session = await client.query<{ id: string }>(
        `INSERT INTO project_file_upload_sessions(file_id,project_id,uploader_id,declared_size_bytes)
         VALUES(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),5) RETURNING id`,
      );
      const sessionId = session.rows[0]?.id;
      if (!sessionId) throw new Error("session insert returned no row");
      await client.query("SAVEPOINT invalid_ready");
      await expect(
        client.query(`UPDATE project_file_upload_sessions SET state='ready',error_code='stale' WHERE id=$1`, [
          sessionId,
        ]),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT invalid_ready");
      await client.query(
        `INSERT INTO project_file_upload_chunks(session_id,chunk_index,offset_bytes,size_bytes,checksum_sha256,staging_key,reservation_token,state,stored_at)
         VALUES($1,0,0,5,$2,'owned-key',$3,'stored',now())`,
        [sessionId, "a".repeat(64), randomUUID()],
      );
      await client.query("SAVEPOINT duplicate_chunk");
      await expect(
        client.query(
          `INSERT INTO project_file_upload_chunks(session_id,chunk_index,offset_bytes,size_bytes,checksum_sha256,staging_key,reservation_token,state,lease_until)
         VALUES($1,0,0,5,$2,'other-key',$3,'reserved',now()+interval '1 minute')`,
          [sessionId, "a".repeat(64), randomUUID()],
        ),
      ).rejects.toThrow();
      await client.query("ROLLBACK TO SAVEPOINT duplicate_chunk");
      await client.query(DOWN);
      const tables = await client.query(`SELECT tablename FROM pg_tables WHERE schemaname=$1`, [schema]);
      expect(tables.rows).toEqual([]);
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
