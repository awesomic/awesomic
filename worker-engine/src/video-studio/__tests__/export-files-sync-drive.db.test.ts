import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import type { ProjectDriveLease } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { syncVideoExportToProjectFiles } from "../export-files-sync.ts";

const DB_AVAILABLE = await isDbReachable();
const enc = (text: string) => new TextEncoder().encode(text);
const text = (bytes: Uint8Array | null | undefined) => new TextDecoder().decode(bytes ?? new Uint8Array());

// User job: a finished Video Studio export lands in the project's Files on its
// Drive. It never replaces another file of the same name, and a re-export
// follows the file wherever the user moved it.
describe.skipIf(!DB_AVAILABLE)("a Video Studio export on the project Drive", () => {
  let pool: PgPool;
  const ids = {
    team: randomUUID(),
    user: randomUUID(),
    project: randomUUID(),
    task: randomUUID(),
    video: randomUUID(),
  };
  const driver = { put: async () => ({ etag: "etag" }) } as unknown as StorageDriver;

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Export drive', $2)`, [
      ids.team,
      `xd-${ids.team}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Exporter', $3)`,
      [ids.user, `xd-${ids.user}@test.local`, ids.team],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Reels', $3, 'standard', 'active', $4, true)`,
      [ids.project, ids.team, `xd-${ids.project}`, ids.user],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'v', $2, $3, $4)`, [
      ids.task,
      ids.team,
      ids.user,
      ids.project,
    ]);
    await pool.query(`INSERT INTO video_projects (id, team_id, created_by, title) VALUES ($1, $2, $3, 'My Reel')`, [
      ids.video,
      ids.team,
      ids.user,
    ]);
    await pool.query(`INSERT INTO video_project_agent_tasks (video_project_id, task_id) VALUES ($1, $2)`, [
      ids.video,
      ids.task,
    ]);
  });

  afterEach(() => configureDriveWriteThrough(null));

  afterAll(async () => {
    await pool.query(`UPDATE project_files SET current_version_id = NULL WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM video_projects WHERE id = $1`, [ids.video]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [ids.task]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  test("the first export takes a free name; a re-export replaces its own file at its moved path", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    let lease: ProjectDriveLease | null = null;
    let exportBytes = "";
    // The in-VM stream: the fetch writes the stored bytes to its temp path.
    fake.state.runAsApp = async (command) => {
      const out = command.args[3];
      if (!out || !lease) throw new Error("no stream target");
      await lease.writeFile(out, enc(exportBytes));
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    configureDriveWriteThrough({
      access: {
        ...fake.access,
        open: async (input) => {
          lease = await fake.access.open(input);
          return lease;
        },
      },
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    // The user's own file of the same name, in Files and on the Drive.
    await pool.query(
      `INSERT INTO project_files (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
       VALUES ($1, $2, 'file', 'My Reel.mp4', 'video/mp4', 4, 'tests/own.mp4', 'active')`,
      [randomUUID(), ids.project],
    );
    const seed = await fake.access.open({ projectId: ids.project, reason: "files_write" });
    await seed.writeFile("My Reel.mp4", enc("the user's own cut"));
    await seed.release();

    exportBytes = "export one";
    const first = await syncVideoExportToProjectFiles(
      { pool, driver },
      {
        videoProjectId: ids.video,
        bytes: enc(exportBytes).buffer as ArrayBuffer,
        sizeBytes: exportBytes.length,
        mimeType: "video/mp4",
      },
    );
    expect(first.registered).toBe(true);
    expect(text(fake.fileBytes(ids.project, "My Reel.mp4"))).toBe("the user's own cut");
    expect(text(fake.fileBytes(ids.project, "My Reel (1).mp4"))).toBe("export one");
    const row = await pool.query<{ name: string }>(`SELECT name FROM project_files WHERE id = $1`, [first.fileId]);
    expect(row.rows[0]?.name).toBe("My Reel (1).mp4");

    // The user moves the export into a folder; the Drive file moved with it.
    const folderId = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, name) VALUES ($1, $2, 'cuts')`, [
      folderId,
      ids.project,
    ]);
    await pool.query(
      `UPDATE project_files SET parent_folder_id = $2, metadata = metadata - 'source_path' WHERE id = $1`,
      [first.fileId, folderId],
    );
    const move = await fake.access.open({ projectId: ids.project, reason: "files_write" });
    await move.rename("My Reel (1).mp4", "cuts/My Reel (1).mp4");
    await move.release();

    exportBytes = "export two";
    const second = await syncVideoExportToProjectFiles(
      { pool, driver },
      {
        videoProjectId: ids.video,
        bytes: enc(exportBytes).buffer as ArrayBuffer,
        sizeBytes: exportBytes.length,
        mimeType: "video/mp4",
      },
    );
    expect(second).toMatchObject({ registered: true, fileId: first.fileId });
    expect(text(fake.fileBytes(ids.project, "cuts/My Reel (1).mp4"))).toBe("export two");
    expect(fake.paths(ids.project)).not.toContain("My Reel (1).mp4");
    expect(text(fake.fileBytes(ids.project, "My Reel.mp4"))).toBe("the user's own cut");
  });
});
