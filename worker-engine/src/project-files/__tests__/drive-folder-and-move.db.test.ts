import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createFoldersRoutes } from "@/api/routes/folders.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  commitProjectFileRestoreForAgent,
  createProjectFolderForAgent,
  moveProjectFolderForAgent,
  prepareProjectFileRestoreForAgent,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import { loadCanonicalProjectFilePaths } from "../canonical-project-file-path.ts";
import { createDriveMirrorFilesStore } from "../drive-mirror-files-store.ts";
import { configureDriveWriteThrough } from "../drive-write-through.ts";
import { moveProjectFilesWithWorkspaceMirror, renameProjectItemWithWorkspaceMirror } from "../move-with-mirror.ts";
import { resolveProjectFilePaths } from "../project-file-path.ts";

const DB_AVAILABLE = await isDbReachable();
const enc = (text: string) => new TextEncoder().encode(text);

// User jobs on a project whose files live on its Drive: folders made, renamed
// and deleted in Files, and files the agent moves or renames, all land on the
// Drive; a move the Drive cannot take is reverted in Files too.
describe.skipIf(!DB_AVAILABLE)("Files folders and agent moves on the project Drive", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID(), task: randomUUID() };
  let fake: ReturnType<typeof createFakeProjectDriveAccess>;
  const scope = (): ProjectFileSyncScope => ({
    sessionId: null,
    taskId: ids.task,
    teamId: ids.team,
    projectId: ids.project,
    actorUserId: ids.user,
    actorUserRole: "user",
    actorTeamRole: "owner",
  });
  const auth = (): AuthContext => ({
    userId: ids.user,
    email: `fm-${ids.user}@test.local`,
    name: "Owner",
    userRole: "user",
    sessionToken: "test",
    teamId: ids.team,
    teamName: "Drive folders",
    teamRole: "owner",
  });

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Drive folders', $2)`, [
      ids.team,
      `fm-${ids.team}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'o', $3)`, [
      ids.user,
      `fm-${ids.user}@test.local`,
      ids.team,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Drive folders', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, ids.team, `fm-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 't', $2, $3, $4)`, [
      ids.task,
      ids.team,
      ids.user,
      ids.project,
    ]);
  });

  beforeEach(() => {
    fake = createFakeProjectDriveAccess({ bootstrapped: true });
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
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [ids.task]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  async function onDrive(files: Record<string, string>) {
    const lease = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    for (const [path, text] of Object.entries(files)) await lease.writeFile(path, enc(text));
    await lease.release();
  }

  async function deletedFileRow(name: string, parentFolderId: string): Promise<{ id: string; deletedAt: string }> {
    const id = randomUUID();
    const versionId = randomUUID();
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
       VALUES ($1, $2, $3, 'file', $4, 'text/plain', 1, 'tests/x', 'active')`,
      [id, ids.project, parentFolderId, name],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, 'tests/x', 1, $3)`,
      [versionId, id, "a".repeat(64)],
    );
    const row = await pool.query<{ deleted_at: string }>(
      `UPDATE project_files SET current_version_id = $2, deleted_at = NOW() WHERE id = $1 RETURNING deleted_at::text`,
      [id, versionId],
    );
    return { id, deletedAt: row.rows[0]?.deleted_at as string };
  }

  async function fileRow(name: string, parentFolderId: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status)
       VALUES ($1, $2, $3, 'file', $4, 'text/plain', 1, 'tests/x', 'active')`,
      [id, ids.project, parentFolderId, name],
    );
    return id;
  }

  test("a folder made, renamed and deleted in Files is made, renamed and removed on the Drive", async () => {
    const routes = createFoldersRoutes(pool);
    const created = await routes.createFolder(
      new Request(`http://x/projects/${ids.project}/folders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "drafts" }),
      }),
      auth(),
    );
    expect(created.status).toBe(201);
    const { folder } = (await created.json()) as { folder: { id: string } };
    expect(fake.paths(ids.project)).toContain("drafts");

    await fileRow("a.txt", folder.id);
    await onDrive({ "drafts/a.txt": "a", "taken/keep.txt": "an agent's folder" });
    const rename = (name: string) =>
      routes.updateFolder(
        new Request(`http://x/folders/${folder.id}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        }),
        auth(),
      );
    // A name the Drive already holds is refused and nothing moves.
    await expect(rename("taken")).rejects.toMatchObject({ statusCode: 409 });
    const kept = await pool.query<{ name: string }>(`SELECT name FROM project_folders WHERE id = $1`, [folder.id]);
    expect(kept.rows[0]?.name).toBe("drafts");
    expect(fake.paths(ids.project)).toContain("drafts/a.txt");

    expect((await rename("final")).status).toBe(200);
    expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["final", "final/a.txt"]));
    expect(fake.paths(ids.project)).not.toContain("drafts");

    const deleted = await routes.deleteFolder(
      new Request(`http://x/folders/${folder.id}`, { method: "DELETE" }),
      auth(),
    );
    expect(deleted.status).toBe(204);
    expect(fake.paths(ids.project).some((path) => path.startsWith("final"))).toBe(false);
    expect(fake.paths(ids.project)).toContain("taken/keep.txt");

    // Files undoes the delete: the folder and its file are live again and the folder is back on the Drive.
    const tombstone = await pool.query<{ deleted_at: string }>(
      `SELECT deleted_at::text FROM project_folders WHERE id = $1`,
      [folder.id],
    );
    const restoreWith = (body: Record<string, unknown>) =>
      routes.restoreFolder(
        new Request(`http://x/folders/${folder.id}/restore`, { method: "POST", body: JSON.stringify(body) }),
        auth(),
      );
    // Only the deletion the caller saw comes back: no receipt, or another deletion's, changes nothing.
    await expect(restoreWith({})).rejects.toMatchObject({ statusCode: 400 });
    await expect(restoreWith({ expected_deleted_at: "2020-01-01 00:00:00+00" })).rejects.toMatchObject({
      code: "FILE_RESTORE_CONFLICT",
      reason: "stale_tombstone",
    });
    const stillDeleted = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_folders WHERE id = $1`,
      [folder.id],
    );
    expect(stillDeleted.rows[0]?.deleted_at).toBe(tombstone.rows[0]?.deleted_at);
    expect(fake.paths(ids.project).some((path) => path.startsWith("final"))).toBe(false);

    const restored = await restoreWith({ expected_deleted_at: tombstone.rows[0]?.deleted_at });
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ folder_id: folder.id, restored_folders: 1, restored_files: 1 });
    const live = await pool.query<{ live: boolean }>(
      `SELECT deleted_at IS NULL AS live FROM project_folders WHERE id = $1
        UNION ALL
       SELECT deleted_at IS NULL FROM project_files WHERE parent_folder_id = $1`,
      [folder.id],
    );
    expect(live.rows).toEqual([{ live: true }, { live: true }]);
    expect(fake.paths(ids.project)).toContain("final");
  });

  async function folderChain(depth: number): Promise<string[]> {
    const chain: string[] = [];
    for (let level = 1; level <= depth; level++) {
      const result = await pool.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, $3) RETURNING id::text`,
        [ids.project, chain.at(-1) ?? null, `d${level}`],
      );
      chain.push(result.rows[0]?.id as string);
    }
    return chain;
  }
  const chainPath = (depth: number) => Array.from({ length: depth }, (_, index) => `d${index + 1}`).join("/");

  test("a folder is made or moved at any depth, by a person or an agent, and a file under it resolves", async () => {
    // 200 folders: past the 64 every Files walk stopped at, and past the
    // database's old 100-ancestor folder check.
    const chain = await folderChain(200);
    const at = (depth: number) => chain[depth - 1] as string;
    const routes = createFoldersRoutes(pool);
    const created = await routes.createFolder(
      new Request(`http://x/projects/${ids.project}/folders`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "new", parent_folder_id: at(200) }),
      }),
      auth(),
    );
    expect(created.status).toBe(201);
    expect(fake.paths(ids.project)).toContain(`${chainPath(200)}/new`);
    const agentMade = await createProjectFolderForAgent(pool, scope(), { name: "agent", parentFolderId: at(200) });
    expect(agentMade.parentFolderId).toBe(at(200));

    const top = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, NULL, 'pkg') RETURNING id::text`,
      [ids.project],
    );
    const pkg = top.rows[0]?.id as string;
    const innerRow = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'inner') RETURNING id::text`,
      [ids.project, pkg],
    );
    const inner = innerRow.rows[0]?.id as string;
    const moved = await routes.updateFolder(
      new Request(`http://x/folders/${pkg}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ parent_folder_id: at(150) }),
      }),
      auth(),
    );
    expect(moved.status).toBe(200);
    expect(
      (await moveProjectFolderForAgent(pool, scope(), { folderId: pkg, destinationFolderId: at(199) })).parentFolderId,
    ).toBe(at(199));

    const file = await fileRow("deep.txt", inner);
    const expected = `${chainPath(199)}/pkg/inner/deep.txt`;
    const resolved = await resolveProjectFilePaths(pool, ids.project, [
      { id: file, name: "deep.txt", parent_folder_id: inner, metadata: {} },
    ]);
    expect(resolved.get(file)).toBe(expected);
    expect((await loadCanonicalProjectFilePaths(pool, ids.project, [file])).paths.get(file)).toBe(expected);

    // A real loop is still refused however deep it is: d1 cannot sit under its own descendant.
    await expect(
      pool.query(`UPDATE project_folders SET parent_folder_id = $2 WHERE id = $1`, [at(1), at(150)]),
    ).rejects.toThrow("cycle in project_folders");
  });

  test("a parent loop already in the folder rows ends every walk up its chain", async () => {
    // Two moves committed concurrently can each pass the check and close a
    // loop; make one deterministically with triggers off for this transaction.
    const [l1, l2, l3] = await folderChain(3);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Replica mode skips triggers for this transaction only; nothing else sees it.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query(`UPDATE project_folders SET parent_folder_id = $2 WHERE id = $1`, [l1, l3]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }

    const live = await fileRow("live.txt", l3 as string);
    const resolved = await resolveProjectFilePaths(pool, ids.project, [
      { id: live, name: "live.txt", parent_folder_id: l3 as string, metadata: {} },
    ]);
    expect(resolved.get(live)).toBe("live.txt");
    await expect(loadCanonicalProjectFilePaths(pool, ids.project, [live])).rejects.toThrow(
      "PROJECT_WORKSPACE_CANONICAL_PATH_UNRESOLVED",
    );
    const mirrorRows = await createDriveMirrorFilesStore(pool, {} as StorageDriver).listLiveRows(ids.project, {
      kind: "paths",
      paths: ["d1"],
    });
    expect(mirrorRows).toEqual([]);

    // A deleted file in the loop is not restored into folders no root reaches.
    const deleted = await deletedFileRow("gone.txt", l3 as string);
    for (const restore of [prepareProjectFileRestoreForAgent, commitProjectFileRestoreForAgent]) {
      await expect(
        restore(pool, scope(), { fileId: deleted.id, expectedDeletedAt: deleted.deletedAt }),
      ).rejects.toMatchObject({ reason: "parent_folder_deleted" });
    }

    // Nothing new is built on the loop: a folder made or moved under it is refused.
    await expect(
      pool.query(`INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'onloop')`, [
        ids.project,
        l3,
      ]),
    ).rejects.toThrow("cycle in project_folders");
    const outside = (
      await pool.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, name) VALUES ($1, 'outside') RETURNING id::text`,
        [ids.project],
      )
    ).rows[0]?.id;
    await expect(
      pool.query(`UPDATE project_folders SET parent_folder_id = $2 WHERE id = $1`, [outside, l2]),
    ).rejects.toThrow("cycle in project_folders");
    // Moving a looped folder to the root still breaks the loop.
    await pool.query(`UPDATE project_folders SET parent_folder_id = NULL WHERE id = $1`, [l1]);
    await pool.query(`INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'repaired')`, [
      ids.project,
      l3,
    ]);
  });

  test("an agent's file move lands on the Drive; a move the Drive cannot take is reverted in Files", async () => {
    const docs = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, name) VALUES ($1, $2, 'docs')`, [docs, ids.project]);
    const a = await fileRow("a.txt");
    const b = await fileRow("b.txt");
    // An agent's own Drive file already sits at docs/b.txt.
    await onDrive({ "a.txt": "a", "b.txt": "b", "docs/b.txt": "the agent's b" });

    const moved = await moveProjectFilesWithWorkspaceMirror(
      pool,
      scope(),
      { fileIds: [a, b], destinationFolderId: docs },
      null,
    );
    expect(moved.moved).toEqual([a]);
    expect(moved.skipped).toContainEqual({ fileId: b, reason: "workspace_conflict_reverted:drive_rename_failed" });
    expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["docs/a.txt", "b.txt", "docs/b.txt"]));
    expect(fake.paths(ids.project)).not.toContain("a.txt");
    const rows = await pool.query<{ id: string; parent_folder_id: string | null }>(
      `SELECT id, parent_folder_id FROM project_files WHERE id = ANY($1::uuid[])`,
      [[a, b]],
    );
    const parent = new Map(rows.rows.map((row) => [row.id, row.parent_folder_id]));
    expect(parent.get(a)).toBe(docs);
    expect(parent.get(b)).toBe(null);
    expect(new TextDecoder().decode(fake.fileBytes(ids.project, "docs/b.txt") ?? new Uint8Array())).toBe(
      "the agent's b",
    );

    const renamed = await renameProjectItemWithWorkspaceMirror(
      pool,
      scope(),
      { kind: "folder", id: docs, name: "notes" },
      null,
    );
    expect(renamed.workspaceMirror?.[0]?.status).toBe("moved");
    expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["notes/a.txt", "notes/b.txt"]));
  });
});
