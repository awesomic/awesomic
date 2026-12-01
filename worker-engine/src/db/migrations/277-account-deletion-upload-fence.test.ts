import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";

const baseUp = await Bun.file("src/db/migrations/276-project-file-upload-chunks.sql").text();
const up = await Bun.file("src/db/migrations/277-account-deletion-upload-fence.sql").text();
const down = await Bun.file("src/db/migrations/277-account-deletion-upload-fence.down.sql").text();
const DB_REACHABLE = await isDbReachable();

describe("277 account deletion upload fence migration", () => {
  test("permits detaching upload sessions and indexes retained ready rows", () => {
    expect(up).toContain("ALTER COLUMN uploader_id DROP NOT NULL");
    expect(up).toContain("state = 'ready' AND uploader_id IS NOT NULL");
    expect(down).toContain("Cannot roll back migration 277 after an uploader account has been detached");
    expect(down).toContain("ALTER COLUMN uploader_id SET NOT NULL");
  });

  test.skipIf(!DB_REACHABLE)("refuses rollback after an uploader account has been detached", async () => {
    const pool = await getTestPool();
    const client = await pool.connect();
    const schema = `upload_fence_272_${randomUUID().replaceAll("-", "")}`;
    try {
      await client.query("BEGIN");
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}, public`);
      await client.query(baseUp);
      await client.query(up);
      await client.query(
        `INSERT INTO project_file_upload_sessions
           (file_id, project_id, uploader_id, declared_size_bytes)
         VALUES (gen_random_uuid(), gen_random_uuid(), NULL, 1)`,
      );
      await client.query("SAVEPOINT rollback_guard");
      await expect(client.query(down)).rejects.toThrow(
        "Cannot roll back migration 277 after an uploader account has been detached",
      );
      await client.query("ROLLBACK TO SAVEPOINT rollback_guard");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
