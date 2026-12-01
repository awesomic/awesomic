/**
 * The agent's organize tools against the real unique indexes on a file's or
 * folder's name within its folder (`idx_project_files_unique_name`,
 * `idx_project_folders_unique_name`, both on `lower(name)`).
 *
 * A move, rename or new folder that lands on a name already taken must come
 * back as a plain answer naming the item and the folder, never the raw
 * `duplicate key value violates unique constraint` text, and a move of several
 * files must still move the ones that do not clash.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable } from "@/__tests__/setup.ts";
import {
  createProjectFolderForAgent,
  moveProjectFilesForAgent,
  renameProjectItemForAgent,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import { moveProjectFilesWithWorkspaceMirror, renameProjectItemWithWorkspaceMirror } from "../move-with-mirror.ts";

const DB_AVAILABLE = await isDbReachable();
const d = DB_AVAILABLE ? describe : describe.skip;

const RAW_UNIQUE_VIOLATION = /duplicate key|unique constraint|idx_project_/;

async function errorOf(run: () => Promise<unknown>): Promise<Error & { code?: string; statusCode?: number }> {
  try {
    await run();
  } catch (error) {
    return error as Error & { code?: string; statusCode?: number };
  }
  throw new Error("expected the call to fail");
}

d("agent organize tools on a name that is already taken (real postgres)", () => {
  let pool: Awaited<ReturnType<typeof getTestPool>>;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  let scope: ProjectFileSyncScope;

  async function addFolder(name: string, parentFolderId: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [id, projectId, parentFolderId, name, userId],
    );
    return id;
  }

  async function addFile(name: string, parentFolderId: string | null = null): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status, storage_path, size_bytes)
       VALUES ($1, $2, $3, $4, 'file', 'text/plain', $5, 'active', $6, 1)`,
      [id, projectId, parentFolderId, name, userId, `test/${id}`],
    );
    return id;
  }

  async function parentOf(fileId: string): Promise<string | null> {
    const row = await pool.query<{ parent_folder_id: string | null }>(
      `SELECT parent_folder_id::text FROM project_files WHERE id = $1`,
      [fileId],
    );
    return row.rows[0]?.parent_folder_id ?? null;
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $2)`, [
      teamId,
      `name-taken-${taskId.slice(0, 8)}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'name-taken', $3)`,
      [userId, `name-taken-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Name Taken', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `name-taken-${projectId.slice(0, 8)}`, userId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Tidy', $2, $3, $4)`, [
      taskId,
      teamId,
      userId,
      projectId,
    ]);
    scope = {
      sessionId: null,
      taskId,
      teamId,
      projectId,
      actorUserId: userId,
      actorUserRole: "user",
      actorTeamRole: "member",
    };
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("move_files: the file whose name is taken in the destination is skipped with a plain reason; the rest move", async () => {
    const brand = await addFolder("Brand");
    const logos = await addFolder("Logos", brand);
    await addFile("Logo.png", logos);
    const clashing = await addFile("logo.png");
    const free = await addFile("palette.png");

    const result = await moveProjectFilesForAgent(pool, scope, {
      fileIds: [clashing, free],
      destinationFolderId: logos,
    });

    expect(result.moved).toEqual([free]);
    expect(result.skipped).toEqual([
      {
        fileId: clashing,
        reason: "name_taken",
        message:
          'A file named "Logo.png" already exists in the folder "Brand/Logos" (names are compared ignoring case). Choose another name, or rename or move the existing file first.',
      },
    ]);
    expect(await parentOf(clashing)).toBeNull();
    expect(await parentOf(free)).toBe(logos);
  });

  test("move_files: two files with the same name in one call — the second is skipped, not a raw error", async () => {
    const inbox = await addFolder("Inbox");
    const archive = await addFolder("Archive");
    const first = await addFile("notes.md");
    const second = await addFile("NOTES.md", inbox);

    const result = await moveProjectFilesWithWorkspaceMirror(
      pool,
      scope,
      { fileIds: [first, second], destinationFolderId: archive },
      null,
    );

    expect(result.moved).toEqual([first]);
    expect(result.skipped.map((entry) => entry.reason)).toEqual(["name_taken"]);
    expect(JSON.stringify(result)).not.toMatch(RAW_UNIQUE_VIOLATION);
    expect(await parentOf(second)).toBe(inbox);
  });

  test("move_files back to the project root names the root", async () => {
    const drafts = await addFolder("Drafts");
    await addFile("brief.txt");
    const nested = await addFile("Brief.txt", drafts);

    const result = await moveProjectFilesForAgent(pool, scope, { fileIds: [nested], destinationFolderId: null });

    expect(result.moved).toEqual([]);
    expect(result.skipped[0]?.message).toBe(
      'A file named "brief.txt" already exists in the project root (names are compared ignoring case). Choose another name, or rename or move the existing file first.',
    );
  });

  /** Another writer takes the file's old name, in its old folder, the moment the file leaves it (move or rename). */
  async function takeOldNameWhenItLeaves(fileId: string, run: () => Promise<void>): Promise<void> {
    const suffix = randomUUID().replaceAll("-", "");
    await pool.query(
      `CREATE FUNCTION take_old_name_${suffix}() RETURNS trigger AS $fn$
       BEGIN
         INSERT INTO project_files
           (project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status, storage_path, size_bytes)
         VALUES (OLD.project_id, OLD.parent_folder_id, upper(OLD.name), 'file', 'text/plain', OLD.uploaded_by, 'active', 'test/taken', 1);
         RETURN NEW;
       END $fn$ LANGUAGE plpgsql`,
    );
    await pool.query(
      `CREATE TRIGGER take_old_name_${suffix} AFTER UPDATE OF parent_folder_id, name ON project_files
         FOR EACH ROW WHEN (NEW.id = '${fileId}'
           AND (NEW.parent_folder_id IS DISTINCT FROM OLD.parent_folder_id OR NEW.name <> OLD.name))
         EXECUTE FUNCTION take_old_name_${suffix}()`,
    );
    try {
      await run();
    } finally {
      await pool.query(`DROP TRIGGER take_old_name_${suffix} ON project_files`);
      await pool.query(`DROP FUNCTION take_old_name_${suffix}()`);
    }
  }

  async function workspace(files: string[]): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "name-taken-mirror-"));
    for (const file of files) {
      await mkdir(join(root, file, ".."), { recursive: true });
      await writeFile(join(root, file), file);
    }
    return root;
  }

  test("move_files: a mirror conflict whose move back finds the name taken is reported, and the other folders still move back", async () => {
    const stamps = await addFolder("Stamps");
    const drawer = await addFolder("Drawer");
    const seal = await addFile("seal.png");
    const wax = await addFile("wax.png", drawer);
    // Every destination path already exists in the workspace, so both moves are sent back.
    const root = await workspace(["seal.png", "Stamps/seal.png", "Drawer/wax.png", "Stamps/wax.png"]);
    try {
      await takeOldNameWhenItLeaves(seal, async () => {
        const error = await errorOf(() =>
          moveProjectFilesWithWorkspaceMirror(pool, scope, { fileIds: [seal, wax], destinationFolderId: stamps }, root),
        );

        expect(error.message).toBe(
          'move not reverted: seal.png -> Stamps/seal.png could not be mirrored in the workspace (destination_exists) and could not be moved back. A file named "SEAL.PNG" already exists in the project root (names are compared ignoring case). Choose another name, or rename or move the existing file first.',
        );
      });
      expect(await parentOf(seal)).toBe(stamps);
      expect(await parentOf(wax)).toBe(drawer);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rename_item: a mirror conflict whose rename back finds the old name taken says the rename stands", async () => {
    const inks = await addFolder("Inks");
    const draft = await addFile("draft.txt", inks);
    const root = await workspace(["Inks/draft.txt", "Inks/final.txt"]);
    try {
      await takeOldNameWhenItLeaves(draft, async () => {
        const error = await errorOf(() =>
          renameProjectItemWithWorkspaceMirror(pool, scope, { kind: "file", id: draft, name: "final.txt" }, root),
        );

        expect(error.message).toBe(
          'rename not reverted: Inks/draft.txt -> Inks/final.txt could not be mirrored in the workspace (destination_exists) and could not be renamed back. A file named "DRAFT.TXT" already exists in the folder "Inks" (names are compared ignoring case). Choose another name, or rename or move the existing file first.',
        );
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("rename_item on a file: a taken name is a plain 409, not the raw index error", async () => {
    const folder = await addFolder("Copy");
    await addFile("Headline.txt", folder);
    const target = await addFile("draft.txt", folder);

    const error = await errorOf(() =>
      renameProjectItemForAgent(pool, scope, { kind: "file", id: target, name: "headline.txt" }),
    );

    expect(error.message).toBe(
      'A file named "Headline.txt" already exists in the folder "Copy" (names are compared ignoring case). Choose another name, or rename or move the existing file first.',
    );
    expect(error.code).toBe("PROJECT_ITEM_NAME_TAKEN");
    expect(error.statusCode).toBe(409);
    const row = await pool.query<{ name: string }>(`SELECT name FROM project_files WHERE id = $1`, [target]);
    expect(row.rows[0]?.name).toBe("draft.txt");
  });

  test("rename_item on a folder: a taken name is a plain 409", async () => {
    await addFolder("Assets");
    const other = await addFolder("Misc");

    const error = await errorOf(() =>
      renameProjectItemForAgent(pool, scope, { kind: "folder", id: other, name: "ASSETS" }),
    );

    expect(error.message).toBe(
      'A folder named "Assets" already exists in the project root (names are compared ignoring case). Choose another name, or rename or move the existing folder first.',
    );
    expect(error.code).toBe("PROJECT_ITEM_NAME_TAKEN");
  });

  test("rename_item that only changes a file's case is not a clash", async () => {
    const folder = await addFolder("Docs");
    const target = await addFile("readme.md", folder);

    const result = await renameProjectItemForAgent(pool, scope, { kind: "file", id: target, name: "README.md" });

    expect(result.name).toBe("README.md");
  });

  test("create_folder on a taken name is a plain 409 naming the parent folder", async () => {
    const parent = await addFolder("Clients");
    await addFolder("Acme", parent);

    const error = await errorOf(() =>
      createProjectFolderForAgent(pool, scope, { name: "acme", parentFolderId: parent }),
    );

    expect(error.message).toBe(
      'A folder named "Acme" already exists in the folder "Clients" (names are compared ignoring case). Choose another name, or rename or move the existing folder first.',
    );
    expect(error.code).toBe("PROJECT_ITEM_NAME_TAKEN");
  });
});
