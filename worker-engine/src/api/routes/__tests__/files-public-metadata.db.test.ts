import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { createFilesRoutes } from "../files.ts";

const DB_AVAILABLE = await isDbReachable();

// API job: read and organize uploaded files without receiving upload-worker
// bookkeeping or losing metadata used by file previews and chat attachments.
const publicMetadata = {
  source_path: "designs/launch.svg",
  figma_parse_status: "parsed",
  chat_attachment_ready: true,
  // The contract reserves one named key, not the entire underscore namespace.
  _extension: { title: "Launch illustration" },
};

const noStorage = async (): Promise<never> => {
  throw new Error("Metadata-only file operations must not access storage");
};
const storage: StorageDriver = {
  kind: "local",
  put: noStorage,
  getStream: noStorage,
  head: noStorage,
  delete: noStorage,
  copy: noStorage,
};

interface FileResponse {
  id: string;
  name: string;
  upload_status: string;
  deleted_at: string | null;
  metadata: Record<string, unknown>;
}

describe.skipIf(!DB_AVAILABLE)("public file metadata against PostgreSQL", () => {
  let pool: PgPool;
  let routes: ReturnType<typeof createFilesRoutes>;
  let context: AuthContext;
  let ids: { user: string; team: string; project: string };

  beforeAll(async () => {
    pool = await getTestPool();
    routes = createFilesRoutes(pool, { storage });
  });

  beforeEach(async () => {
    ids = { user: randomUUID(), team: randomUUID(), project: randomUUID() };
    await pool.query(`INSERT INTO users (id, email, password_hash) VALUES ($1, $2, 'hash')`, [
      ids.user,
      `files-metadata-${ids.user}@test.local`,
    ]);
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'File metadata test', $2)`, [
      ids.team,
      `files-metadata-${ids.team}`,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, kind, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Launch assets', $3, 'standard', 'active', $4, false)`,
      [ids.project, ids.team, `files-metadata-${ids.project}`, ids.user],
    );
    context = {
      userId: ids.user,
      email: `files-metadata-${ids.user}@test.local`,
      name: "File owner",
      userRole: "member",
      sessionToken: "test",
      teamId: ids.team,
      teamName: "File metadata test",
      teamRole: "owner",
    };
  });

  afterEach(async () => {
    if (!ids) return;
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
  });

  async function seedFile(metadata: Record<string, unknown>, uploadStatus: "pending" | "active") {
    const fileId = randomUUID();
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by, metadata)
       VALUES ($1, $2, 'file', $3, 'image/svg+xml', 42, $4, $5, $6, $7::jsonb)`,
      [fileId, ids.project, `${fileId}.svg`, `tests/${fileId}.svg`, uploadStatus, ids.user, JSON.stringify(metadata)],
    );
    return fileId;
  }

  async function expectStoredMetadata(fileId: string, expected: Record<string, unknown>) {
    const stored = await pool.query<{ metadata: Record<string, unknown> }>(
      `SELECT metadata FROM project_files WHERE id = $1`,
      [fileId],
    );
    expect(stored.rows[0]?.metadata).toEqual(expected);
  }

  test.each(["legacy", "chunk"] as const)("reading a pending %s upload hides only its protocol", async (protocol) => {
    const storedMetadata = { ...publicMetadata, _upload_protocol: protocol };
    const fileId = await seedFile(storedMetadata, "pending");

    const response = await routes.getFile(new Request(`http://local/files/${fileId}`), context);
    expect(response.status).toBe(200);
    const { file } = (await response.json()) as { file: FileResponse };
    expect(file.id).toBe(fileId);
    expect(file.upload_status).toBe("pending");
    expect(file.metadata).toEqual(publicMetadata);
    await expectStoredMetadata(fileId, storedMetadata);
  });

  test("listing active files retains product metadata while hiding either stored protocol", async () => {
    const legacyMetadata = { ...publicMetadata, _upload_protocol: "legacy" };
    const chunkMetadata = { ...publicMetadata, _upload_protocol: "chunk" };
    const legacyId = await seedFile(legacyMetadata, "active");
    const chunkId = await seedFile(chunkMetadata, "active");
    await seedFile({ _upload_protocol: "chunk" }, "pending");

    const response = await routes.listFiles(new Request(`http://local/projects/${ids.project}/files`), context);
    expect(response.status).toBe(200);
    const { files } = (await response.json()) as { files: FileResponse[] };
    expect(files.map((file) => file.id).sort()).toEqual([legacyId, chunkId].sort());
    for (const file of files) expect(file.metadata).toEqual(publicMetadata);
    await expectStoredMetadata(legacyId, legacyMetadata);
    await expectStoredMetadata(chunkId, chunkMetadata);
  });

  test("reading and listing a file with empty metadata still returns an empty object", async () => {
    const fileId = await seedFile({}, "active");
    const detail = await routes.getFile(new Request(`http://local/files/${fileId}`), context);
    const listing = await routes.listFiles(new Request(`http://local/projects/${ids.project}/files`), context);
    expect(detail.status).toBe(200);
    expect(listing.status).toBe(200);
    expect(((await detail.json()) as { file: FileResponse }).file.metadata).toEqual({});
    const { files } = (await listing.json()) as { files: FileResponse[] };
    expect(files).toHaveLength(1);
    expect(files[0]?.metadata).toEqual({});
    await expectStoredMetadata(fileId, {});
  });

  test("renaming and restoring a file return public metadata without altering its stored protocol", async () => {
    const storedMetadata = { ...publicMetadata, _upload_protocol: "chunk" };
    const fileId = await seedFile(storedMetadata, "active");
    const response = await routes.updateFile(
      new Request(`http://local/files/${fileId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "launch-illustration.svg" }),
      }),
      context,
    );
    expect(response.status).toBe(200);
    const renamed = ((await response.json()) as { file: FileResponse }).file;
    expect(renamed.name).toBe("launch-illustration.svg");
    // The rename keeps the file in its directory and moves the path stamp with it.
    const renamedMetadata = { ...publicMetadata, source_path: "designs/launch-illustration.svg" };
    expect(renamed.metadata).toEqual(renamedMetadata);

    const deletion = await routes.deleteFile(
      new Request(`http://local/files/${fileId}?recoverable_receipt=1`, { method: "DELETE" }),
      context,
    );
    expect(deletion.status).toBe(200);
    const receipt = (await deletion.json()) as { deleted_at: string };
    const restoration = await routes.restoreFile(
      new Request(`http://local/files/${fileId}/restore`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_deleted_at: receipt.deleted_at }),
      }),
      context,
    );
    expect(restoration.status).toBe(200);
    const restored = ((await restoration.json()) as { file: FileResponse }).file;
    expect(restored.name).toBe("launch-illustration.svg");
    expect(restored.deleted_at).toBeNull();
    expect(restored.metadata).toEqual(renamedMetadata);
    await expectStoredMetadata(fileId, { ...renamedMetadata, _upload_protocol: "chunk" });
  });

  // A restore stream can take minutes; inside the transaction it held the row
  // lock and an API-pool connection the whole time.
  test("restoring a file on a Drive project streams its bytes before locking the row", async () => {
    await pool.query(`UPDATE projects SET workspace_model_enabled = true WHERE id = $1`, [ids.project]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
    const { fake } = configureProbedDriveWrite(() => false);
    const streamedPrevious = fake.state.runAsApp;
    const rowLockedDuringStream: boolean[] = [];
    try {
      const fileId = randomUUID();
      const versionId = randomUUID();
      await pool.query(
        `INSERT INTO project_files
           (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by, deleted_at)
         VALUES ($1, $2, 'file', 'notes.txt', 'text/plain', 8, $3, 'active', $4, now())`,
        [fileId, ids.project, `tests/${fileId}.txt`, ids.user],
      );
      await pool.query(
        `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes)
         VALUES ($1, $2, 1, $3, 8)`,
        [versionId, fileId, `tests/${fileId}.txt`],
      );
      await pool.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [versionId, fileId]);
      const deleted = await pool.query<{ deleted_at: string }>(
        `SELECT deleted_at::text FROM project_files WHERE id = $1`,
        [fileId],
      );
      fake.state.runAsApp = async (command) => {
        const probe = await pool.connect();
        try {
          await probe.query("BEGIN");
          await probe.query("SET LOCAL lock_timeout = '200ms'");
          const locked = await probe
            .query(`SELECT id FROM project_files WHERE id = $1 FOR UPDATE NOWAIT`, [fileId])
            .then(
              () => false,
              () => true,
            );
          rowLockedDuringStream.push(locked);
        } finally {
          await probe.query("ROLLBACK").catch(() => undefined);
          probe.release();
        }
        return streamedPrevious(command);
      };

      const response = await routes.restoreFile(
        new Request(`http://local/files/${fileId}/restore`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expected_deleted_at: deleted.rows[0]?.deleted_at }),
        }),
        context,
      );
      expect(response.status).toBe(200);
      expect(rowLockedDuringStream).toEqual([false]);
      // Only the placed file is left: the hidden temp was renamed into place after commit.
      expect(fake.paths(ids.project)).toEqual(["notes.txt"]);
    } finally {
      configureDriveWriteThrough(null);
    }
  });

  // A root upload carries a `source_path` stamp equal to its name; the stamp
  // outranks the name, so the rename used to resolve both ends to the old path
  // and leave the Drive on logo.png.
  test("renaming a stamped root file on a Drive project renames it on the Drive", async () => {
    // A new project's shape: workspace-model with the native `applied` authority.
    await pool.query(`UPDATE projects SET workspace_model_enabled = true WHERE id = $1`, [ids.project]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
    const { fake } = configureProbedDriveWrite(() => false);
    try {
      const fileId = randomUUID();
      await pool.query(
        `INSERT INTO project_files
           (id, project_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by, metadata)
         VALUES ($1, $2, 'file', 'logo.png', 'image/png', 3, $3, 'active', $4, '{"source_path":"logo.png"}'::jsonb)`,
        [fileId, ids.project, `tests/${fileId}.png`, ids.user],
      );
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await seed.writeFile("logo.png", new TextEncoder().encode("png"));
      await seed.release();

      const response = await routes.updateFile(
        new Request(`http://local/files/${fileId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "brand.png" }),
        }),
        context,
      );
      expect(response.status).toBe(200);
      expect(fake.paths(ids.project)).toEqual(["brand.png"]);
      await expectStoredMetadata(fileId, { source_path: "brand.png" });
    } finally {
      configureDriveWriteThrough(null);
    }
  });
});
