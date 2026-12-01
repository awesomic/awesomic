/**
 * The agent's folder actions on a Drive project change the Drive only after
 * the access check and the folder guards pass. They used to make or remove the
 * directory first, so a chat without edit access could still create folders on
 * the shared Drive, and a refused "folder is not empty" delete had already
 * removed the folder's files from it.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { configureProbedDriveWrite } from "@/project-files/__tests__/drive-write-probe.ts";
import { PROJECT_FILE_ORGANIZE_TOOL_NAMES } from "@/project-files/agent-project-file-sync-contract.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import { handleProjectFilesProxy } from "../project-files.ts";
import { issueSandboxToken } from "../tokens.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("agent folder actions on a Drive project (real postgres)", () => {
  let pool: PgPool;
  const ids = {
    team: randomUUID(),
    owner: randomUUID(),
    outsider: randomUUID(),
    project: randomUUID(),
    ownerTask: randomUUID(),
    ownerSession: randomUUID(),
    outsiderTask: randomUUID(),
    outsiderSession: randomUUID(),
    folder: randomUUID(),
    file: randomUUID(),
  };
  /** Each chat's turn, sent by that chat's own user; the broker acts as its author. */
  const turns = new Map<string, string>([
    [ids.ownerSession, randomUUID()],
    [ids.outsiderSession, randomUUID()],
  ]);

  function request(sessionId: string, body: Record<string, unknown>): Request {
    const token = issueSandboxToken("awesomic-folder-order-test", sessionId, undefined, turns.get(sessionId));
    return new Request("https://worker.local/proxy/project-files", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  const deps = () => ({ pool, rateLimiter: { check: () => ({ allowed: true, retryAfterMs: 0 }) } });

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'folder-order', $2)`, [
      ids.team,
      `folder-order-${ids.team}`,
    ]);
    for (const user of [ids.owner, ids.outsider]) {
      await pool.query(`INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'x', 'folder-order')`, [
        user,
        `folder-order-${user}@test.local`,
      ]);
    }
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'owner')`, [
      ids.owner,
      ids.team,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Folder order', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, ids.team, `folder-order-${ids.project}`, ids.owner],
    );
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
    for (const [task, session, user] of [
      [ids.ownerTask, ids.ownerSession, ids.owner],
      [ids.outsiderTask, ids.outsiderSession, ids.outsider],
    ] as const) {
      await pool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Chat', $2, $3, $4)`,
        [task, ids.team, user, ids.project],
      );
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'running', $3)`,
        [session, task, `/tmp/${ids.project}`],
      );
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         VALUES ($1, $2, 1, 'user', 'message', jsonb_build_object('type', 'message', 'role', 'user', 'text', 'Tidy the files',
           'author', jsonb_build_object('id', $3::text, 'email', 'sender@test.local', 'name', 'Sender')))`,
        [turns.get(session), session, user],
      );
    }
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by) VALUES ($1, $2, NULL, 'docs', $3)`,
      [ids.folder, ids.project, ids.owner],
    );
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by)
       VALUES ($1, $2, $3, 'file', 'brief.md', 'text/markdown', 5, 'tests/brief.md', 'active', $4)`,
      [ids.file, ids.project, ids.folder, ids.owner],
    );
    // A stored version, so a folder restore has bytes to stream back onto the Drive.
    await pool.query(
      `WITH version AS (
         INSERT INTO project_file_versions (file_id, version_number, storage_path, size_bytes)
         VALUES ($1, 1, 'tests/brief.md', 5) RETURNING id
       )
       UPDATE project_files SET current_version_id = (SELECT id FROM version) WHERE id = $1`,
      [ids.file],
    );
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    configureDriveWriteThrough(null);
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM tasks WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM memberships WHERE team_id = $1`, [ids.team]);
    await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [[ids.owner, ids.outsider]]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  test("a chat without edit access cannot create a folder on the Drive", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const response = await handleProjectFilesProxy(
      request(ids.outsiderSession, { action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder, name: "planted" }),
      deps(),
    );
    expect(response.status).toBe(500);
    expect(fake.paths(ids.project)).not.toContain("planted");
  });

  test("a chat without edit access cannot delete a folder from the Drive", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("docs/brief.md", new TextEncoder().encode("brief"));
    await seed.release();

    const response = await handleProjectFilesProxy(
      request(ids.outsiderSession, {
        action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
        folder_id: ids.folder,
        fingerprint: "0".repeat(64),
      }),
      deps(),
    );
    expect(response.status).toBe(500);
    expect(fake.paths(ids.project)).toContain("docs/brief.md");
    const live = await pool.query(`SELECT 1 FROM project_files WHERE id = $1 AND deleted_at IS NULL`, [ids.file]);
    expect(live.rows).toHaveLength(1);
  });

  test("delete_folder removes a folder with its files from the Drive, restore_folder brings them back", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
    await seed.writeFile("docs/brief.md", new TextEncoder().encode("brief"));
    await seed.release();
    const deletedState = () =>
      pool
        .query<{ deleted: boolean }>(
          `SELECT deleted_at IS NOT NULL AS deleted FROM project_files WHERE id = $1
            UNION ALL
           SELECT deleted_at IS NOT NULL FROM project_folders WHERE id = $2`,
          [ids.file, ids.folder],
        )
        .then((rows) => rows.rows);

    // The agent inspects first: delete_folder takes the folder's fingerprint from list_project_tree.
    const tree = await handleProjectFilesProxy(
      request(ids.ownerSession, { action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree }),
      deps(),
    );
    const { folders } = (await tree.json()) as { folders: { id: string; fingerprint: string }[] };
    const fingerprint = folders.find((folder) => folder.id === ids.folder)?.fingerprint;
    const deleted = await handleProjectFilesProxy(
      request(ids.ownerSession, {
        action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
        folder_id: ids.folder,
        fingerprint,
      }),
      deps(),
    );
    expect(deleted.status).toBe(200);
    expect(await deleted.json()).toEqual({ folderId: ids.folder, deletedFolders: 1, deletedFiles: 1 });
    expect(fake.paths(ids.project)).not.toContain("docs/brief.md");
    expect(await deletedState()).toEqual([{ deleted: true }, { deleted: true }]);

    // restore_folder takes the deletion's deletedAt from list_deleted_files.
    const listed = await handleProjectFilesProxy(
      request(ids.ownerSession, { action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles }),
      deps(),
    );
    const { deletedFolders } = (await listed.json()) as { deletedFolders: { folderId: string; deletedAt: string }[] };
    const deletedAt = deletedFolders.find((folder) => folder.folderId === ids.folder)?.deletedAt;
    const restored = await handleProjectFilesProxy(
      request(ids.ownerSession, {
        action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
        folder_id: ids.folder,
        expected_deleted_at: deletedAt,
      }),
      deps(),
    );
    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ folderId: ids.folder, restoredFolders: 1, restoredFiles: 1 });
    // The bytes streamed back from storage (the fake broker writes "streamed").
    expect(fake.paths(ids.project)).toContain("docs/brief.md");
    expect(fake.paths(ids.project).filter((path) => path.includes(".somic-"))).toEqual([]);
    expect(await deletedState()).toEqual([{ deleted: false }, { deleted: false }]);
  });

  test("list_deleted_files pages deleted folders with the files, so every deletion stays reachable", async () => {
    const folder = async (name: string, parent: string | null, ago: string, id: string = randomUUID()) => {
      const res = await pool.query<{ id: string }>(
        `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by, deleted_at)
         VALUES ($1, $2, $3, $4, $5, NOW() - $6::interval) RETURNING id::text`,
        [id, ids.project, parent, name, ids.owner, ago],
      );
      return res.rows[0]?.id ?? "";
    };
    // One deletion three hours ago took a folder, its subfolder and a file; two later ones took a folder each.
    // The folder gets the lowest id, so `id DESC` alone would page its file first.
    const oldest = await folder("old-pack", null, "3 hours", `00000000${randomUUID().slice(8)}`);
    const child = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name, created_by, deleted_at)
       SELECT $1, id, 'parts', $3, deleted_at FROM project_folders WHERE id = $2 RETURNING id::text`,
      [ids.project, oldest, ids.owner],
    );
    const file = await pool.query<{ id: string }>(
      `INSERT INTO project_files
         (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by, deleted_at)
       SELECT $1, id, 'file', 'intro.md', 'text/markdown', 1, 'tests/intro.md', 'active', $3, deleted_at
         FROM project_folders WHERE id = $2 RETURNING id::text`,
      [ids.project, oldest, ids.owner],
    );
    const middle = await folder("mid-pack", null, "2 hours");
    const newest = await folder("new-pack", null, "1 hour");
    const fileId = file.rows[0]?.id ?? "";
    const mine = new Set([oldest, child.rows[0]?.id, fileId, middle, newest]);

    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pageCount = 0; pageCount < 50; pageCount += 1) {
      const response = await handleProjectFilesProxy(
        request(ids.ownerSession, { action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles, limit: 1, cursor }),
        deps(),
      );
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        files: { fileId: string }[];
        deletedFolders: { folderId: string }[];
        nextCursor: string | null;
      };
      expect(page.files.length + page.deletedFolders.length).toBeLessThanOrEqual(1);
      seen.push(...page.deletedFolders.map((row) => row.folderId), ...page.files.map((row) => row.fileId));
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }

    // Newest first; the folder lists before the file its own delete took, whatever their ids.
    expect(seen.filter((id) => mine.has(id))).toEqual([newest, middle, oldest, fileId]);
    expect(new Set(seen).size).toBe(seen.length);
  });

  test("an allowed folder create still lands on the Drive", async () => {
    const { fake } = configureProbedDriveWrite(() => false);
    const response = await handleProjectFilesProxy(
      request(ids.ownerSession, { action: PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder, name: "assets" }),
      deps(),
    );
    expect(response.status).toBe(200);
    expect(fake.paths(ids.project)).toContain("assets");
  });
});
