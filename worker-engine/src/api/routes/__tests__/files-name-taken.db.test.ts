import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import { createFilesRoutes } from "../files.ts";
import { createFoldersRoutes } from "../folders.ts";

const DB_AVAILABLE = await isDbReachable();

// A person who renames, moves or creates an item onto a name its folder
// already holds gets a 409 that names the clash, never a 500 "Something went
// wrong on our side" that no retry can fix.
describe.skipIf(!DB_AVAILABLE)("Files and folders refuse a taken name with a plain 409", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID() };
  const auth = (): AuthContext => ({
    userId: ids.user,
    email: `nt-${ids.user}@test.local`,
    name: "Owner",
    userRole: "user",
    sessionToken: "test",
    teamId: ids.team,
    teamName: "Name taken",
    teamRole: "owner",
  });
  const taken = { statusCode: 409, code: "PROJECT_ITEM_NAME_TAKEN" };

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Name taken', $2)`, [ids.team, `nt-${ids.team}`]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'o', $3)`, [
      ids.user,
      `nt-${ids.user}@test.local`,
      ids.team,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'Name taken', $3, 'private', 'edit', $4)`,
      [ids.project, ids.team, `nt-${ids.project}`, ids.user],
    );
  });

  afterEach(async () => {
    await pool.query(`DELETE FROM project_activity_events WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  async function fileRow(name: string, parentFolderId: string | null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
       VALUES ($1, $2, $3, 'file', $4, 'text/plain', 1, 'tests/x', 'active')`,
      [id, ids.project, parentFolderId, name],
    );
    return id;
  }

  async function folderRow(name: string, parentFolderId: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, $3, $4)`, [
      id,
      ids.project,
      parentFolderId,
      name,
    ]);
    return id;
  }

  const patch = (path: string, body: Record<string, unknown>) =>
    new Request(`http://x${path}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("renaming a file to a sibling's name, in any case, is a 409 that names the sibling", async () => {
    const routes = createFilesRoutes(pool);
    await fileRow("Logo.png", null);
    const draft = await fileRow("draft.png", null);

    await expect(routes.updateFile(patch(`/files/${draft}`, { name: "logo.PNG" }), auth())).rejects.toMatchObject({
      ...taken,
      message: expect.stringContaining('A file named "Logo.png" already exists in the project root'),
    });
    const kept = await pool.query<{ name: string }>(`SELECT name FROM project_files WHERE id = $1`, [draft]);
    expect(kept.rows[0]?.name).toBe("draft.png");
  });

  test("moving a file into a folder that already holds its name is a 409 that names the folder", async () => {
    const routes = createFilesRoutes(pool);
    const brand = await folderRow("brand");
    await fileRow("logo.png", brand);
    const loose = await fileRow("logo.png", null);

    await expect(
      routes.updateFile(patch(`/files/${loose}`, { parent_folder_id: brand }), auth()),
    ).rejects.toMatchObject({ ...taken, message: expect.stringContaining('in the folder "brand"') });
  });

  test("creating, renaming or moving a folder onto a taken name is a 409", async () => {
    const routes = createFoldersRoutes(pool);
    await folderRow("Folder 2");
    const other = await folderRow("Folder 3");
    const parent = await folderRow("parent");
    await folderRow("Folder 3", parent);

    await expect(
      routes.createFolder(
        new Request(`http://x/projects/${ids.project}/folders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "folder 2" }),
        }),
        auth(),
      ),
    ).rejects.toMatchObject({ ...taken, message: expect.stringContaining('A folder named "Folder 2"') });
    await expect(routes.updateFolder(patch(`/folders/${other}`, { name: "FOLDER 2" }), auth())).rejects.toMatchObject(
      taken,
    );
    await expect(
      routes.updateFolder(patch(`/folders/${other}`, { parent_folder_id: parent }), auth()),
    ).rejects.toMatchObject(taken);
  });
});

// On a project whose files live on its Drive, a taken name is refused before
// the Drive is touched: no stray directory from a create, no rename to undo.
describe.skipIf(!DB_AVAILABLE)("On the project Drive, a taken name is refused before the Drive changes", () => {
  let pool: PgPool;
  let fake: ReturnType<typeof createFakeProjectDriveAccess>;
  let renames: string[];
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID() };
  const auth = (): AuthContext => ({
    userId: ids.user,
    email: `ntd-${ids.user}@test.local`,
    name: "Owner",
    userRole: "user",
    sessionToken: "test",
    teamId: ids.team,
    teamName: "Name taken on Drive",
    teamRole: "owner",
  });
  const taken = { statusCode: 409, code: "PROJECT_ITEM_NAME_TAKEN" };

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Name taken on Drive', $2)`, [
      ids.team,
      `ntd-${ids.team}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'o', $3)`, [
      ids.user,
      `ntd-${ids.user}@test.local`,
      ids.team,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Name taken on Drive', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, ids.team, `ntd-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
  });

  beforeEach(() => {
    fake = createFakeProjectDriveAccess({ bootstrapped: true });
    renames = [];
    fake.state.beforeRename = async (from, to) => {
      renames.push(`${from} -> ${to}`);
    };
    configureDriveWriteThrough({
      access: fake.access,
      isProjectOnDrive: async () => true,
      holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
      refreshMirror: async () => {},
      proxyOrigin: "https://worker.somic.test",
    });
  });

  afterEach(async () => {
    configureDriveWriteThrough(null);
    await pool.query(`DELETE FROM project_activity_events WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  async function onDrive(files: Record<string, string>) {
    const lease = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (const [path, text] of Object.entries(files)) await lease.writeFile(path, new TextEncoder().encode(text));
    await lease.release();
  }

  async function fileRow(name: string, parentFolderId: string | null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
       VALUES ($1, $2, $3, 'file', $4, 'text/plain', 1, 'tests/x', 'active')`,
      [id, ids.project, parentFolderId, name],
    );
    return id;
  }

  async function folderRow(name: string, parentFolderId: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, $3, $4)`, [
      id,
      ids.project,
      parentFolderId,
      name,
    ]);
    return id;
  }

  const patch = (path: string, body: Record<string, unknown>) =>
    new Request(`http://x${path}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  test("creating a folder under a taken name is a named 409 and leaves no directory on the Drive", async () => {
    const routes = createFoldersRoutes(pool);
    await folderRow("brand");
    await onDrive({ "brand/keep.txt": "k" });
    const drive = fake.paths(ids.project);

    await expect(
      routes.createFolder(
        new Request(`http://x/projects/${ids.project}/folders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name: "Brand" }),
        }),
        auth(),
      ),
    ).rejects.toMatchObject({ ...taken, message: expect.stringContaining('A folder named "brand" already exists') });
    expect(fake.paths(ids.project)).toEqual(drive);
  });

  test("renaming or moving a folder onto a taken name is a named 409 and never renames on the Drive", async () => {
    const routes = createFoldersRoutes(pool);
    await folderRow("brand");
    const other = await folderRow("other");
    const parent = await folderRow("parent");
    await folderRow("other", parent);
    await onDrive({ "brand/keep.txt": "k", "other/a.txt": "a", "parent/other/b.txt": "b" });
    const drive = fake.paths(ids.project);

    await expect(routes.updateFolder(patch(`/folders/${other}`, { name: "BRAND" }), auth())).rejects.toMatchObject({
      ...taken,
      message: expect.stringContaining('A folder named "brand" already exists in the project root'),
    });
    await expect(
      routes.updateFolder(patch(`/folders/${other}`, { parent_folder_id: parent }), auth()),
    ).rejects.toMatchObject({ ...taken, message: expect.stringContaining('in the folder "parent"') });
    expect(renames).toEqual([]);
    expect(fake.paths(ids.project)).toEqual(drive);
  });

  test("renaming or moving a file onto a taken name is a named 409 and never renames on the Drive", async () => {
    const routes = createFilesRoutes(pool);
    await fileRow("Logo.png", null);
    const draft = await fileRow("draft.png", null);
    const brand = await folderRow("brand");
    await fileRow("draft.png", brand);
    await onDrive({ "Logo.png": "l", "draft.png": "d", "brand/draft.png": "b" });
    const drive = fake.paths(ids.project);

    await expect(routes.updateFile(patch(`/files/${draft}`, { name: "logo.PNG" }), auth())).rejects.toMatchObject({
      ...taken,
      message: expect.stringContaining('A file named "Logo.png" already exists in the project root'),
    });
    await expect(
      routes.updateFile(patch(`/files/${draft}`, { parent_folder_id: brand }), auth()),
    ).rejects.toMatchObject({ ...taken, message: expect.stringContaining('in the folder "brand"') });
    expect(renames).toEqual([]);
    expect(fake.paths(ids.project)).toEqual(drive);
  });

  test("an item renamed to another spelling of its own name is not refused as taken", async () => {
    const files = createFilesRoutes(pool);
    const folders = createFoldersRoutes(pool);
    const logo = await fileRow("Logo.png", null);
    const brand = await folderRow("brand");
    await onDrive({ "Logo.png": "l", "brand/keep.txt": "k" });

    expect((await files.updateFile(patch(`/files/${logo}`, { name: "logo.png" }), auth())).status).toBe(200);
    expect((await folders.updateFolder(patch(`/folders/${brand}`, { name: "Brand" }), auth())).status).toBe(200);
    expect(renames).toEqual(["Logo.png -> logo.png", "brand -> Brand"]);
    expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["logo.png", "Brand/keep.txt"]));
  });
});
