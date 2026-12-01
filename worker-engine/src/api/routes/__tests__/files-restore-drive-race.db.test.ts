import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { FileRow } from "../files-helpers.ts";
import { createFileMutationHandlers } from "../files-mutation-handlers.ts";

const DB_AVAILABLE = await isDbReachable();

// User job: a teammate restores a deleted file while the agent writes a newer
// file at the same path on the Drive. The Drive keeps the newer file, and
// Files must be refreshed to show it rather than the restored old version.
describe.skipIf(!DB_AVAILABLE)("restoring a file over a newer Drive file", () => {
  let pool: PgPool;
  let ids: { user: string; team: string; project: string; file: string; version: string };
  const deletedAt = "2026-10-01 12:00:00+00";

  beforeAll(async () => {
    pool = await getTestPool();
  });

  beforeEach(async () => {
    ids = {
      user: randomUUID(),
      team: randomUUID(),
      project: randomUUID(),
      file: randomUUID(),
      version: randomUUID(),
    };
    await pool.query(`INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')`, [
      ids.user,
      `restore-race-${ids.user}@test.local`,
    ]);
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Restore race', $2)`, [
      ids.team,
      `restore-race-${ids.team}`,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Notes', $3, 'standard', 'active', $4, false)`,
      [ids.project, ids.team, `restore-race-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by, deleted_at)
       VALUES ($1, $2, 'file', 'notes.md', 'text/markdown', 3, 'tests/old.md', 'active', $3, $4)`,
      [ids.file, ids.project, ids.user, deletedAt],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, created_by)
       VALUES ($1, $2, 1, 'tests/old.md', 3, $3)`,
      [ids.version, ids.file, ids.user],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [ids.file, ids.version]);
  });

  afterEach(async () => {
    configureDriveWriteThrough(null);
    await pool.query(`DELETE FROM project_activity_events WHERE project_id = $1`, [ids.project]);
    await pool.query(`UPDATE project_files SET current_version_id = NULL WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
  });

  test("a restore that finds a newer Drive file refreshes that path into Files", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    const side = async (path: string, text: string) => {
      const lease = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await lease.writeFile(path, new TextEncoder().encode(text));
      await lease.release();
    };
    // The stored bytes stream into the staged temp; meanwhile the agent writes a newer notes.md.
    fake.state.runAsApp = async (command) => {
      const temp = command.args[3];
      if (temp) await side(temp, "old");
      await side("notes.md", "newer");
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const refreshed: string[][] = [];
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async ({ paths }) => {
        refreshed.push([...paths]);
      },
      proxyOrigin: "https://worker.somic.test",
    });

    const handlers = createFileMutationHandlers({
      pool,
      fileIdFromUrl: () => ids.file,
      loadFile: async (fileId) =>
        (await pool.query<FileRow>(`SELECT * FROM project_files WHERE id = $1`, [fileId])).rows[0] ?? null,
    });
    const deleted = await pool.query<{ deleted_at: string }>(
      `SELECT deleted_at::text FROM project_files WHERE id = $1`,
      [ids.file],
    );
    const response = await handlers.restoreFile(
      new Request(`http://x/files/${ids.file}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_deleted_at: deleted.rows[0]?.deleted_at }),
      }),
      { userId: ids.user, projectId: ids.project, projectRole: "owner" } as ProjectAccessContext,
    );

    expect(response.status).toBe(200);
    // The Drive kept the newer file, and its path was refreshed so Files shows it.
    expect(new TextDecoder().decode(fake.fileBytes(ids.project, "notes.md") ?? new Uint8Array())).toBe("newer");
    expect(fake.paths(ids.project)).toEqual(["notes.md"]);
    expect(refreshed).toEqual([["notes.md"]]);
  });
});
