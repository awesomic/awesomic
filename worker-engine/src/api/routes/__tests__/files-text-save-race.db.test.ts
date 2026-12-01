import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { ProjectAccessContext } from "@/api/middleware/project-access.ts";
import { createDriveMirrorFilesStore } from "@/project-files/drive-mirror-files-store.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { createFileContentHandlers } from "../files-content-handlers.ts";
import type { FileRow } from "../files-helpers.ts";

const DB_AVAILABLE = await isDbReachable();

// User job: two teammates save the same text file from the same version. One
// save wins; the other gets a conflict and must leave the project exactly as
// the winner saved it, on the Drive and in Files.
describe.skipIf(!DB_AVAILABLE)("concurrent text saves on a project VM", () => {
  let pool: PgPool;
  let ids: { user: string; team: string; project: string; file: string; version: string };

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
      `text-save-race-${ids.user}@test.local`,
    ]);
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Text save race', $2)`, [
      ids.team,
      `text-save-race-${ids.team}`,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Notes', $3, 'standard', 'active', $4, false)`,
      [ids.project, ids.team, `text-save-race-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by)
       VALUES ($1, $2, 'file', 'notes.md', 'text/markdown', 4, 'tests/v1.md', 'active', $3)`,
      [ids.file, ids.project, ids.user],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, created_by)
       VALUES ($1, $2, 1, 'tests/v1.md', 4, $3)`,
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

  function memoryStorage(): { storage: StorageDriver; stored: Map<string, string> } {
    const stored = new Map<string, string>();
    const storage: StorageDriver = {
      kind: "local",
      put: async (key, stream) => {
        stored.set(key, await new Response(stream).text());
        return { etag: "checksum" };
      },
      copy: async () => {},
      head: async () => null,
      getStream: async () => new Response("").body as ReadableStream,
      delete: async () => {},
    };
    return { storage, stored };
  }

  function writerContext(): ProjectAccessContext {
    return {
      userId: ids.user,
      email: `text-save-race-${ids.user}@test.local`,
      name: "Writer",
      userRole: "member",
      sessionToken: "test",
      teamId: ids.team,
      teamName: "Text save race",
      teamRole: "owner",
      projectId: ids.project,
      projectTeamId: ids.team,
      projectRole: "owner",
      projectVisibility: "private",
      projectDefaultAccess: "view",
      marketplaceTalentOnly: false,
    };
  }

  function saveRequest(content: string): Request {
    return new Request(`http://x/files/${ids.file}/text-save`, {
      method: "POST",
      headers: { "If-Match": ids.version, "Content-Type": "application/json" },
      body: JSON.stringify({ content }),
    });
  }

  test("the losing save gets 409 and changes neither the Drive nor Files", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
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

    const { storage, stored } = memoryStorage();

    // Both saves read the file before either one commits, so both pass the
    // early If-Match check with the same version.
    let firstLoads = 0;
    let releaseLoads = () => {};
    const bothLoaded = new Promise<void>((resolve) => {
      releaseLoads = resolve;
    });
    const loadFile = async (fileId: string) => {
      const row = (await pool.query<FileRow>(`SELECT * FROM project_files WHERE id = $1`, [fileId])).rows[0] ?? null;
      if (firstLoads < 2) {
        firstLoads++;
        if (firstLoads === 2) releaseLoads();
        await bothLoaded;
      }
      return row;
    };
    const handlers = createFileContentHandlers({
      pool,
      fileIdFromUrl: () => ids.file,
      versionNumberFromUrl: () => 1,
      loadFile,
      storage,
    });
    const save = (content: string) => handlers.textSave(saveRequest(content), writerContext());

    const responses = await Promise.all([save("alpha"), save("bravo")]);
    const statuses = responses.map((response) => response.status).sort();
    expect(statuses).toEqual([200, 409]);
    const winner = responses[0]?.status === 200 ? "alpha" : "bravo";

    // The Drive shows only the winner's bytes, the loser's staged copy is gone,
    // and only the winner refreshed Files.
    expect(new TextDecoder().decode(fake.fileBytes(ids.project, "notes.md") ?? new Uint8Array())).toBe(winner);
    expect(fake.paths(ids.project)).toEqual(["notes.md"]);
    expect(refreshed).toEqual([["notes.md"]]);

    // Files points at one new version holding the winner's bytes.
    const versions = await pool.query<{ version_number: number }>(
      `SELECT version_number FROM project_file_versions WHERE file_id = $1 ORDER BY version_number`,
      [ids.file],
    );
    expect(versions.rows.map((row) => row.version_number)).toEqual([1, 2]);
    const current = await pool.query<{ storage_path: string }>(`SELECT storage_path FROM project_files WHERE id = $1`, [
      ids.file,
    ]);
    expect(stored.get(current.rows[0]?.storage_path ?? "")).toBe(winner);
    expect([...stored.values()]).toEqual([winner]);
  });

  // User job: a teammate saves notes.md from Files while a chat in the same
  // project is finishing a turn that also edited notes.md. The Drive is slow
  // (it may take up to 120 s). The chat's save must not wait for the Files
  // save's Drive write, and the Files save, now based on an older version,
  // must still be told it lost instead of overwriting the chat's edit.
  test("a slow Drive write blocks no chat save of the same file, and the stale Files save still gets 409", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    let driveWriteStarted = () => {};
    const inFlight = new Promise<void>((resolve) => {
      driveWriteStarted = resolve;
    });
    let finishDriveWrite = () => {};
    const slowDrive = new Promise<void>((resolve) => {
      finishDriveWrite = resolve;
    });
    configureDriveWriteThrough({
      access: {
        ...fake.access,
        open: async (input) => {
          const lease = await fake.access.open(input);
          return {
            ...lease,
            writeFile: async (path, bytes, options) => {
              driveWriteStarted();
              await slowDrive;
              return lease.writeFile(path, bytes, options);
            },
          };
        },
      },
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
    const { storage, stored } = memoryStorage();
    const handlers = createFileContentHandlers({
      pool,
      fileIdFromUrl: () => ids.file,
      versionNumberFromUrl: () => 1,
      loadFile: async (fileId) =>
        (await pool.query<FileRow>(`SELECT * FROM project_files WHERE id = $1`, [fileId])).rows[0] ?? null,
      storage,
    });

    const filesSave = handlers.textSave(saveRequest("from files"), writerContext());
    try {
      await inFlight;

      // The chat's agent wrote notes.md on the Drive; its turn end mirrors it into Files.
      const chatBytes = new TextEncoder().encode("from chat");
      const chatLease = await fake.access.open({
        projectId: ids.project,
        reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite,
      });
      await chatLease.writeFile("notes.md", chatBytes);
      await chatLease.release();
      const chatSave = createDriveMirrorFilesStore(pool, storage).writeVersion({
        projectId: ids.project,
        path: "notes.md",
        bytes: chatBytes,
        expectedVersionId: ids.version,
      });
      const outcome = await Promise.race([
        chatSave,
        Bun.sleep(3_000).then(() => "still waiting on the Files save's Drive write"),
      ]);
      expect(outcome).toBe("written");
    } finally {
      finishDriveWrite();
    }

    const response = await filesSave;
    expect(response.status).toBe(409);
    const chatVersion = (
      await pool.query<{ current_version_id: string; storage_path: string }>(
        `SELECT current_version_id, storage_path FROM project_files WHERE id = $1`,
        [ids.file],
      )
    ).rows[0];
    expect(((await response.json()) as { current_version_id: string }).current_version_id).toBe(
      chatVersion?.current_version_id ?? "",
    );
    // The chat's edit stands on the Drive and in Files; the Files save left nothing behind.
    expect(new TextDecoder().decode(fake.fileBytes(ids.project, "notes.md") ?? new Uint8Array())).toBe("from chat");
    expect(fake.paths(ids.project)).toEqual(["notes.md"]);
    expect(stored.get(chatVersion?.storage_path ?? "")).toBe("from chat");
    expect([...stored.values()]).toEqual(["from chat"]);
  });

  /** A project Drive on which `rename` runs once, right after the save staged its bytes. */
  function driveRenamedAfterStaging(
    fake: ReturnType<typeof createFakeProjectDriveAccess>,
    rename: () => Promise<void>,
  ) {
    let renamed = false;
    configureDriveWriteThrough({
      access: {
        ...fake.access,
        open: async (input) => {
          const lease = await fake.access.open(input);
          return {
            ...lease,
            writeFile: async (path, bytes, options) => {
              const written = await lease.writeFile(path, bytes, options);
              if (!renamed && path.includes(".somic-stream-")) {
                renamed = true;
                await rename();
              }
              return written;
            },
          };
        },
      },
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
  }

  async function renameOnDrive(fake: ReturnType<typeof createFakeProjectDriveAccess>, from: string, to: string) {
    const lease = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await lease.rename(from, to, { noReplace: true });
    await lease.release();
  }

  async function seedDrive(fake: ReturnType<typeof createFakeProjectDriveAccess>, path: string) {
    const lease = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await lease.writeFile(path, new TextEncoder().encode("v1"));
    await lease.release();
  }

  function textSaveHandlers(storage: StorageDriver) {
    return createFileContentHandlers({
      pool,
      fileIdFromUrl: () => ids.file,
      versionNumberFromUrl: () => 1,
      loadFile: async (fileId) =>
        (await pool.query<FileRow>(`SELECT * FROM project_files WHERE id = $1`, [fileId])).rows[0] ?? null,
      storage,
    });
  }

  // User job: a teammate saves notes.md from Files while someone renames it to
  // final.md. The save staged its bytes beside notes.md; the rename lands before
  // the save takes its lock. The save must reach final.md, not bring notes.md back.
  test("a file renamed after the save staged its bytes is saved under its new name", async () => {
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    await seedDrive(fake, "notes.md");
    driveRenamedAfterStaging(fake, async () => {
      await renameOnDrive(fake, "notes.md", "final.md");
      await pool.query(
        `UPDATE project_files SET name = 'final.md',
                metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('source_path', 'final.md')
          WHERE id = $1`,
        [ids.file],
      );
    });
    const { storage, stored } = memoryStorage();

    const response = await textSaveHandlers(storage).textSave(saveRequest("saved"), writerContext());

    expect(response.status).toBe(200);
    expect(new TextDecoder().decode(fake.fileBytes(ids.project, "final.md") ?? new Uint8Array())).toBe("saved");
    expect(fake.paths(ids.project)).toEqual(["final.md"]);
    const current = await pool.query<{ storage_path: string }>(`SELECT storage_path FROM project_files WHERE id = $1`, [
      ids.file,
    ]);
    expect(stored.get(current.rows[0]?.storage_path ?? "")).toBe("saved");
  });

  // User job: the same save while someone renames the folder notes.md sits in.
  // The staged bytes moved with the folder, so the save cannot place them: it
  // gets a 409 the editor shows (its text stays, Save again works), not a 500,
  // and the project is left exactly as the rename made it.
  test("a folder renamed after the save staged its bytes gets 409 and changes nothing", async () => {
    const folderId = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, name, created_by) VALUES ($1, $2, 'drafts', $3)`, [
      folderId,
      ids.project,
      ids.user,
    ]);
    await pool.query(`UPDATE project_files SET parent_folder_id = $2 WHERE id = $1`, [ids.file, folderId]);
    const fake = createFakeProjectDriveAccess({ bootstrapped: true });
    await seedDrive(fake, "drafts/notes.md");
    driveRenamedAfterStaging(fake, async () => {
      await renameOnDrive(fake, "drafts", "archive");
      await pool.query(`UPDATE project_folders SET name = 'archive' WHERE id = $1`, [folderId]);
    });
    const { storage, stored } = memoryStorage();

    const response = await textSaveHandlers(storage).textSave(saveRequest("saved"), writerContext());

    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "conflict", current_version_id: ids.version });
    expect(new TextDecoder().decode(fake.fileBytes(ids.project, "archive/notes.md") ?? new Uint8Array())).toBe("v1");
    expect(fake.paths(ids.project).filter((path) => !path.includes(".somic-stream-"))).toEqual([
      "archive",
      "archive/notes.md",
    ]);
    const current = await pool.query<{ current_version_id: string }>(
      `SELECT current_version_id FROM project_files WHERE id = $1`,
      [ids.file],
    );
    expect(current.rows[0]?.current_version_id).toBe(ids.version);
    expect(stored.size).toBe(1);
  });
});
