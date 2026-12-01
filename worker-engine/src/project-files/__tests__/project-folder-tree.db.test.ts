/**
 * Folder delete and its undo on real Postgres: `restoreProjectFolderTree` brings
 * back exactly what one `softDeleteProjectFolderTree` call took, and refuses
 * instead of overwriting.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createFakeProjectDriveAccess } from "@/sandbox/__tests__/fake-project-drive-access.ts";
import { PROJECT_DRIVE_LEASE_REASONS } from "@/sandbox/project-drive-access.ts";
import { NotFoundError } from "@/shared/errors.ts";
import {
  deleteProjectFolderForAgent,
  listDeletedProjectFilesPageForAgent,
  listProjectTreeForAgent,
  restoreProjectFolderForAgent,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import {
  configureDriveWriteThrough,
  type FilesDriveWrite,
  listDriveExpectedPaths,
  openFilesWrite,
  renameFilesRowThen,
} from "../drive-write-through.ts";
import { moveProjectFilesWithWorkspaceMirror, renameProjectItemWithWorkspaceMirror } from "../move-with-mirror.ts";
import { PROJECT_FILE_TOMBSTONE_RETENTION_DAYS } from "../project-file-tombstone.ts";
import {
  deleteProjectFolderTree,
  restoreProjectFolderTree,
  softDeleteProjectFolderTree,
} from "../project-folder-tree.ts";
import { configureProbedDriveWrite } from "./drive-write-probe.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("folder delete and restore (real postgres)", () => {
  let pool: PgPool;
  const ids = { team: randomUUID(), user: randomUUID(), project: randomUUID() };

  async function folder(name: string, parent: string | null = null): Promise<string> {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING id::text`,
      [ids.project, parent, name, ids.user],
    );
    return res.rows[0]?.id ?? "";
  }

  /** A live file with a stored version, so a Drive restore has bytes to stream back. */
  async function file(name: string, parent: string): Promise<string> {
    const storagePath = `tests/${randomUUID()}`;
    const res = await pool.query<{ id: string }>(
      `INSERT INTO project_files
         (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, uploaded_by)
       VALUES ($1, $2, 'file', $3, 'text/plain', 1, $4, 'active', $5) RETURNING id::text`,
      [ids.project, parent, name, storagePath, ids.user],
    );
    const id = res.rows[0]?.id ?? "";
    await pool.query(
      `WITH version AS (
         INSERT INTO project_file_versions (file_id, version_number, storage_path, size_bytes)
         VALUES ($1, 1, $2, 1) RETURNING id
       )
       UPDATE project_files SET current_version_id = (SELECT id FROM version) WHERE id = $1`,
      [id, storagePath],
    );
    return id;
  }

  async function live(table: "project_folders" | "project_files", rowIds: string[]): Promise<boolean[]> {
    const res = await pool.query<{ id: string; live: boolean }>(
      `SELECT id::text, deleted_at IS NULL AS live FROM ${table} WHERE id = ANY($1::uuid[])`,
      [rowIds],
    );
    const byId = new Map(res.rows.map((row) => [row.id, row.live]));
    return rowIds.map((id) => byId.get(id) ?? false);
  }

  /** The folder's current tombstone, as list_deleted_files reports it; null while it is live. */
  async function tombstoneOf(folderId: string): Promise<string | null> {
    const res = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_folders WHERE id = $1`,
      [folderId],
    );
    return res.rows[0]?.deleted_at ?? null;
  }

  const restore = async (folderId: string) =>
    restoreProjectFolderTree(pool, {
      projectId: ids.project,
      folderId,
      expectedDeletedAt: (await tombstoneOf(folderId)) ?? "never deleted",
      drive: null,
    });

  type Query = (sql: string, params?: unknown[]) => Promise<unknown>;

  /** The pool with every statement, on the pool and on each client it lends, sent through `wrap`. */
  function poolWithQueries(wrap: (query: Query) => Query): PgPool {
    const bound = <T extends object>(target: T, property: string | symbol, receiver: unknown) => {
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    };
    return new Proxy(pool, {
      get(target, property, receiver) {
        if (property === "query") return wrap(target.query.bind(target) as Query);
        if (property === "connect") {
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get: (c, p, r) => (p === "query" ? wrap(c.query.bind(c) as Query) : bound(c, p, r)),
            });
          };
        }
        return bound(target, property, receiver);
      },
    }) as PgPool;
  }

  /** A pool whose folder delete fails at its commit, after the Drive delete. */
  const poolFailingCommit = () =>
    poolWithQueries(
      (query) => (sql, params) =>
        sql === "COMMIT" ? Promise.reject(new Error("simulated Files write failure")) : query(sql, params),
    );

  /** A pool that runs `race` once, right after the first statement containing `marker` returns. */
  function poolRacingAfter(marker: string, race: () => Promise<void>): PgPool {
    let raced = false;
    return poolWithQueries((query) => async (sql, params) => {
      const result = await query(sql, params);
      if (!raced && sql.includes(marker)) {
        raced = true;
        await race();
      }
      return result;
    });
  }

  /** The statement a Drive folder delete lists the files it removes (and would put back) with. */
  const DRIVE_LISTING_SQL = "AND pf.kind = ANY($3::text[])";

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'folder-tree', $2)`, [
      ids.team,
      `folder-tree-${ids.team}`,
    ]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name) VALUES ($1, $2, 'x', 'folder-tree')`, [
      ids.user,
      `folder-tree-${ids.user}@test.local`,
    ]);
    // A workspace-model project, so the restore goes through the migration-196 admission.
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Folder tree', $3, 'private', 'edit', $4, TRUE)`,
      [ids.project, ids.team, `folder-tree-${ids.project}`, ids.user],
    );
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state, applied_at)
       VALUES ($1, gen_random_uuid(), 'native', 'native_project', 'applied', NOW())`,
      [ids.project],
    );
  });

  /**
   * Put the project in shared workspace mode the way a migrated project is:
   * rollout `enabled`, where migration 196 refuses every `project_files` /
   * `project_folders` write that does not carry the admission marker. Seed rows
   * first — the seeding INSERTs are unmarked too. `afterEach` turns it back off.
   */
  async function enableSharedWorkspace(): Promise<void> {
    await pool.query(
      `UPDATE project_workspace_rollout_state
          SET origin = 'migrated_project', state = 'enabled',
              quiesced_at = NOW(), apply_started_at = NOW(), applied_at = NOW(), enabled_at = NOW()
        WHERE project_id = $1`,
      [ids.project],
    );
  }

  afterEach(async () => {
    await pool.query(
      `UPDATE project_workspace_rollout_state SET origin = 'native_project', state = 'applied' WHERE project_id = $1`,
      [ids.project],
    );
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await pool.query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [ids.project]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.project]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.user]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]);
  });

  test("a deleted folder comes back with every file and subfolder it took", async () => {
    const docs = await folder("course-docs");
    const modules = await folder("node_modules", docs);
    const pkg = await folder("pkg", modules);
    const readme = await file("README.md", docs);
    const index = await file("index.js", pkg);

    expect(await softDeleteProjectFolderTree(pool, ids.project, docs)).toMatchObject({
      deletedFolders: 3,
      deletedFiles: 2,
    });
    expect(await live("project_folders", [docs, modules, pkg])).toEqual([false, false, false]);

    expect(await restore(docs)).toEqual({ name: "course-docs", restoredFolders: 3, restoredFiles: 2 });
    expect(await live("project_folders", [docs, modules, pkg])).toEqual([true, true, true]);
    expect(await live("project_files", [readme, index])).toEqual([true, true]);
  });

  test("a folder nested deeper than 64 levels comes back to the bottom", async () => {
    const top = await folder("deep");
    let parent = top;
    for (let level = 1; level < 70; level++) parent = await folder(`level-${level}`, parent);
    const bottomFile = await file("bottom.md", parent);

    expect(await softDeleteProjectFolderTree(pool, ids.project, top)).toMatchObject({
      deletedFolders: 70,
      deletedFiles: 1,
    });
    expect(await restore(top)).toEqual({ name: "deep", restoredFolders: 70, restoredFiles: 1 });
    expect(await live("project_folders", [top, parent])).toEqual([true, true]);
    expect(await live("project_files", [bottomFile])).toEqual([true]);
  });

  test("a file deleted on its own before the folder stays deleted", async () => {
    const docs = await folder("docs");
    const kept = await file("kept.md", docs);
    const removedEarlier = await file("old.md", docs);
    await pool.query(`UPDATE project_files SET deleted_at = NOW() - interval '1 hour' WHERE id = $1`, [removedEarlier]);

    expect(await softDeleteProjectFolderTree(pool, ids.project, docs)).toMatchObject({
      deletedFolders: 1,
      deletedFiles: 1,
    });
    expect(await restore(docs)).toEqual({ name: "docs", restoredFolders: 1, restoredFiles: 1 });
    expect(await live("project_files", [kept, removedEarlier])).toEqual([true, false]);
  });

  test("a live item with the folder's name refuses the restore and changes nothing", async () => {
    const docs = await folder("Docs");
    const brief = await file("brief.md", docs);
    await softDeleteProjectFolderTree(pool, ids.project, docs);
    await folder("docs");

    await expect(restore(docs)).rejects.toMatchObject({
      code: "FILE_RESTORE_CONFLICT",
      reason: "active_name_collision",
    });
    expect(await live("project_folders", [docs])).toEqual([false]);
    expect(await live("project_files", [brief])).toEqual([false]);
  });

  test("a folder under a deleted parent refuses until the parent is back", async () => {
    const parent = await folder("archive");
    const child = await folder("2025", parent);
    const report = await file("report.pdf", child);
    // Two separate deletions: the child first, then its parent.
    await softDeleteProjectFolderTree(pool, ids.project, child);
    await pool.query(`UPDATE project_folders SET deleted_at = deleted_at - interval '1 minute' WHERE id = $1`, [child]);
    await pool.query(`UPDATE project_files SET deleted_at = deleted_at - interval '1 minute' WHERE id = $1`, [report]);
    await softDeleteProjectFolderTree(pool, ids.project, parent);

    await expect(restore(child)).rejects.toMatchObject({ reason: "parent_folder_deleted" });

    // The parent's own deletion did not take the child, so restoring it leaves the child deleted.
    expect(await restore(parent)).toEqual({ name: "archive", restoredFolders: 1, restoredFiles: 0 });
    expect(await live("project_folders", [parent, child])).toEqual([true, false]);
    expect(await restore(child)).toEqual({ name: "2025", restoredFolders: 1, restoredFiles: 1 });
    expect(await live("project_files", [report])).toEqual([true]);
  });

  test("a live folder is not a restore target", async () => {
    const docs = await folder("docs");
    await expect(restore(docs)).rejects.toMatchObject({ statusCode: 404 });
  });

  test("a folder deleted past retention refuses with expired_tombstone and changes nothing", async () => {
    const docs = await folder("docs");
    const brief = await file("brief.md", docs);
    await softDeleteProjectFolderTree(pool, ids.project, docs);
    const old = `NOW() - interval '${PROJECT_FILE_TOMBSTONE_RETENTION_DAYS + 1} days'`;
    await pool.query(`UPDATE project_folders SET deleted_at = ${old} WHERE id = $1`, [docs]);
    await pool.query(`UPDATE project_files SET deleted_at = ${old} WHERE id = $1`, [brief]);

    await expect(restore(docs)).rejects.toMatchObject({ code: "FILE_RESTORE_CONFLICT", reason: "expired_tombstone" });
    expect(await live("project_folders", [docs])).toEqual([false]);
    expect(await live("project_files", [brief])).toEqual([false]);
  });

  describe("the agent's delete_folder and restore_folder act only on the view the agent inspected", () => {
    const scope = (): ProjectFileSyncScope => ({
      sessionId: null,
      taskId: randomUUID(),
      teamId: ids.team,
      projectId: ids.project,
      actorUserId: ids.user,
      actorUserRole: "user",
      actorTeamRole: "member",
    });

    async function inspectedFingerprint(folderId: string): Promise<string> {
      const listed = (await listProjectTreeForAgent(pool, scope())).folders.find((f) => f.id === folderId);
      if (!listed) throw new Error(`folder ${folderId} not listed`);
      return listed.fingerprint;
    }

    async function inspectedDeletion(folderId: string): Promise<string> {
      const page = await listDeletedProjectFilesPageForAgent(pool, scope());
      const deleted = page.deletedFolders.find((f) => f.folderId === folderId);
      if (!deleted) throw new Error(`folder ${folderId} not in deletedFolders`);
      return deleted.deletedAt;
    }

    test("a file added after the folder was inspected makes delete_folder refuse and delete nothing", async () => {
      const docs = await folder("docs");
      const inspected = await file("brief.md", docs);
      const fingerprint = await inspectedFingerprint(docs);
      const addedLater = await file("contract.pdf", docs);

      await expect(
        deleteProjectFolderForAgent(pool, scope(), { folderId: docs, expectedFingerprint: fingerprint }),
      ).rejects.toMatchObject({ code: "PROJECT_FILE_MUTATION_CONFLICT", reason: "stale_fingerprint" });
      expect(await live("project_folders", [docs])).toEqual([true]);
      expect(await live("project_files", [inspected, addedLater])).toEqual([true, true]);

      // Inspecting again shows the new file, and that view deletes the folder.
      const fresh = await inspectedFingerprint(docs);
      expect(fresh).not.toBe(fingerprint);
      expect(
        await deleteProjectFolderForAgent(pool, scope(), { folderId: docs, expectedFingerprint: fresh }),
      ).toMatchObject({ deletedFolders: 1, deletedFiles: 2 });
    });

    test("a file added between the check and the delete rolls the delete back", async () => {
      const docs = await folder("docs");
      const inspected = await file("brief.md", docs);
      const fingerprint = await inspectedFingerprint(docs);
      let addedLater: string | null = null;
      // The file lands right after the pre-delete check passes, before the delete transaction.
      const racingPool = new Proxy(pool, {
        get(target, property, receiver) {
          if (property === "query") {
            return async (sql: string, params?: unknown[]) => {
              const result = await target.query(sql, params);
              if (sql.includes("FROM project_folders f WHERE f.id IN") && !addedLater) {
                addedLater = await file("late.md", docs);
              }
              return result;
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }) as PgPool;

      await expect(
        deleteProjectFolderTree(racingPool, {
          projectId: ids.project,
          folderId: docs,
          drive: null,
          expectedFingerprint: fingerprint,
        }),
      ).rejects.toMatchObject({ code: "PROJECT_FILE_MUTATION_CONFLICT", reason: "stale_fingerprint" });
      expect(addedLater).not.toBeNull();
      expect(await live("project_folders", [docs])).toEqual([true]);
      expect(await live("project_files", [inspected, addedLater ?? ""])).toEqual([true, true]);
    });

    test("restore_folder with an older deletion's deletedAt refuses after the folder was deleted again", async () => {
      const docs = await folder("docs");
      const brief = await file("brief.md", docs);
      await deleteProjectFolderForAgent(pool, scope(), {
        folderId: docs,
        expectedFingerprint: await inspectedFingerprint(docs),
      });
      const firstDeletion = await inspectedDeletion(docs);
      await restoreProjectFolderForAgent(pool, scope(), {
        folderId: docs,
        expectedDeletedAt: firstDeletion,
        drive: null,
      });
      await deleteProjectFolderForAgent(pool, scope(), {
        folderId: docs,
        expectedFingerprint: await inspectedFingerprint(docs),
      });
      const secondDeletion = await inspectedDeletion(docs);
      expect(secondDeletion).not.toBe(firstDeletion);

      await expect(
        restoreProjectFolderForAgent(pool, scope(), { folderId: docs, expectedDeletedAt: firstDeletion, drive: null }),
      ).rejects.toMatchObject({ code: "FILE_RESTORE_CONFLICT", reason: "stale_tombstone" });
      expect(await live("project_folders", [docs])).toEqual([false]);
      expect(await live("project_files", [brief])).toEqual([false]);

      expect(
        await restoreProjectFolderForAgent(pool, scope(), {
          folderId: docs,
          expectedDeletedAt: secondDeletion,
          drive: null,
        }),
      ).toMatchObject({ restoredFolders: 1, restoredFiles: 1 });
      expect(await live("project_files", [brief])).toEqual([true]);
    });

    // Off the Drive the project tree keeps the folder, so a Files-only change would come
    // back on its next scan. Both refuse, as the Files route fence does, and change nothing.
    test("on a shared-workspace project off the Drive delete_folder and restore_folder refuse", async () => {
      const docs = await folder("docs");
      const brief = await file("brief.md", docs);
      const gone = await folder("gone");
      const goneFile = await file("old.md", gone);
      await deleteProjectFolderForAgent(pool, scope(), {
        folderId: gone,
        expectedFingerprint: await inspectedFingerprint(gone),
      });
      const goneDeletion = await inspectedDeletion(gone);
      const fingerprint = await inspectedFingerprint(docs);
      await enableSharedWorkspace();

      const unavailable = { code: "PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE", statusCode: 409 };
      await expect(
        deleteProjectFolderForAgent(pool, scope(), { folderId: docs, expectedFingerprint: fingerprint }),
      ).rejects.toMatchObject(unavailable);
      expect(await live("project_folders", [docs])).toEqual([true]);
      expect(await live("project_files", [brief])).toEqual([true]);

      await expect(
        restoreProjectFolderForAgent(pool, scope(), { folderId: gone, expectedDeletedAt: goneDeletion, drive: null }),
      ).rejects.toMatchObject(unavailable);
      expect(await live("project_folders", [gone])).toEqual([false]);
      expect(await live("project_files", [goneFile])).toEqual([false]);
    });

    test("a deleted folder lists before the files its delete took, and paging still returns each row once", async () => {
      // The lowest id, so `id DESC` alone would put the folder after every one of its files.
      const lowId = `00000000${randomUUID().slice(8)}`;
      await pool.query(
        `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by) VALUES ($1, $2, NULL, 'big', $3)`,
        [lowId, ids.project, ids.user],
      );
      const bigFiles: string[] = [];
      for (let i = 0; i < 5; i += 1) bigFiles.push(await file(`f${i}.md`, lowId));
      const loose = await folder("loose");
      const older = await file("older.md", loose);
      await pool.query(`UPDATE project_files SET deleted_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [older]);
      await deleteProjectFolderForAgent(pool, scope(), {
        folderId: lowId,
        expectedFingerprint: await inspectedFingerprint(lowId),
      });

      const first = await listDeletedProjectFilesPageForAgent(pool, scope(), { limit: 2 });
      expect(first.deletedFolders.map((f) => f.folderId)).toEqual([lowId]);

      const seen = [...first.deletedFolders.map((f) => f.folderId), ...first.files.map((f) => f.fileId)];
      for (let cursor = first.nextCursor; cursor; ) {
        const page = await listDeletedProjectFilesPageForAgent(pool, scope(), { limit: 2, cursor });
        seen.push(...page.deletedFolders.map((f) => f.folderId), ...page.files.map((f) => f.fileId));
        cursor = page.nextCursor;
      }
      expect(seen[0]).toBe(lowId);
      expect(seen.at(-1)).toBe(older);
      expect([...seen].sort()).toEqual([lowId, ...bigFiles, older].sort());
    });
  });

  describe("on a project Drive", () => {
    /** The real Files write-through over a fake Drive, with `override` swapped in for chosen methods. */
    async function driveRestore(folderId: string, override: (drive: FilesDriveWrite) => Partial<FilesDriveWrite>) {
      await using filesWrite = await openFilesWrite(ids.project);
      const real = filesWrite.drive;
      if (!real) throw new Error("expected a Drive write");
      const drive = { ...real, ...override(real) } as FilesDriveWrite;
      const expectedDeletedAt = (await tombstoneOf(folderId)) ?? "never deleted";
      return await restoreProjectFolderTree(pool, { projectId: ids.project, folderId, expectedDeletedAt, drive });
    }

    async function deleteOnDrive(folderId: string, queryable: PgPool = pool) {
      await using filesWrite = await openFilesWrite(ids.project);
      return await deleteProjectFolderTree(queryable, {
        projectId: ids.project,
        folderId,
        drive: filesWrite.drive,
        expectedFingerprint: null,
      });
    }

    test("a Files write that fails after the Drive delete puts the folder's files and empty folders back", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const pack = await folder("kept");
      const fileIds = [await file("a.md", pack), await file("b.md", pack)];
      const empty = await folder("empty", pack);
      const nested = await folder("nested", pack);
      const deeper = await folder("deeper", nested);
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      for (const name of ["a.md", "b.md"]) await seed.writeFile(`kept/${name}`, new TextEncoder().encode(name));
      for (const path of ["kept/empty", "kept/nested/deeper"]) await seed.makeDirectory(path);
      await seed.release();
      await expect(deleteOnDrive(pack, poolFailingCommit())).rejects.toThrow("simulated Files write failure");

      // Files still lists the tree, and the Drive holds it again: files streamed back, empty folders recreated.
      expect(await live("project_folders", [pack, empty, nested, deeper])).toEqual([true, true, true, true]);
      expect(await live("project_files", fileIds)).toEqual([true, true]);
      expect(fake.paths(ids.project)).toEqual(
        expect.arrayContaining(["kept/a.md", "kept/b.md", "kept/empty", "kept/nested/deeper"]),
      );
    });

    test("on a shared-workspace project a folder delete and its restore pass the database fence", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const shared = await folder("shared");
      const fileIds = [await file("a.md", shared), await file("b.md", shared)];
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      for (const name of ["a.md", "b.md"]) await seed.writeFile(`shared/${name}`, new TextEncoder().encode(name));
      await seed.release();
      await enableSharedWorkspace();

      expect(await deleteOnDrive(shared)).toEqual({ deletedFolders: 1, deletedFiles: 2 });
      expect(await live("project_folders", [shared])).toEqual([false]);
      expect(await live("project_files", fileIds)).toEqual([false, false]);
      expect(fake.paths(ids.project).some((path) => path.startsWith("shared"))).toBe(false);

      expect(await driveRestore(shared, () => ({}))).toEqual({ name: "shared", restoredFolders: 1, restoredFiles: 2 });
      expect(await live("project_files", fileIds)).toEqual([true, true]);
      expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["shared/a.md", "shared/b.md"]));
    });

    // Before its first bootstrap (or back from DigitalOcean) a Drive project's Files write
    // opens no Drive, only a store hold, yet Files is still the one tree: the bootstrap
    // removes what Files trashed. The Files route fence admits it, so the delete must too.
    test("on a shared-workspace project whose Drive is not bootstrapped yet a folder delete and its restore pass", async () => {
      const fake = createFakeProjectDriveAccess({ bootstrapped: false });
      configureDriveWriteThrough({
        access: fake.access,
        isProjectOnDrive: async () => true,
        holdStoreWrite: async () => ({ [Symbol.asyncDispose]: async () => {} }),
        refreshMirror: async () => {},
        proxyOrigin: "https://worker.somic.test",
      });
      const pending = await folder("pending");
      const fileIds = [await file("a.md", pending), await file("b.md", pending)];
      await enableSharedWorkspace();

      {
        await using filesWrite = await openFilesWrite(ids.project);
        expect(filesWrite.drive).toBeNull();
        expect(
          await deleteProjectFolderTree(pool, {
            projectId: ids.project,
            folderId: pending,
            drive: filesWrite.drive,
            expectedFingerprint: null,
          }),
        ).toEqual({ deletedFolders: 1, deletedFiles: 2 });
      }
      expect(await live("project_folders", [pending])).toEqual([false]);
      expect(await live("project_files", fileIds)).toEqual([false, false]);

      const expectedDeletedAt = (await tombstoneOf(pending)) ?? "never deleted";
      await using filesWrite = await openFilesWrite(ids.project);
      expect(
        await restoreProjectFolderTree(pool, {
          projectId: ids.project,
          folderId: pending,
          expectedDeletedAt,
          drive: filesWrite.drive,
        }),
      ).toMatchObject({ name: "pending", restoredFolders: 1, restoredFiles: 2 });
      expect(await live("project_files", fileIds)).toEqual([true, true]);
      expect(fake.paths(ids.project)).toEqual([]);
    });

    test("a file that lands after the Drive list keeps its bytes when a stale delete rolls back", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const docs = await folder("racing");
      const inspected = await file("brief.md", docs);
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await seed.writeFile("racing/brief.md", new TextEncoder().encode("brief"));
      await seed.release();
      const scope: ProjectFileSyncScope = {
        sessionId: null,
        taskId: randomUUID(),
        teamId: ids.team,
        projectId: ids.project,
        actorUserId: ids.user,
        actorUserRole: "user",
        actorTeamRole: "member",
      };
      const listed = (await listProjectTreeForAgent(pool, scope)).folders.find((f) => f.id === docs);
      let addedLater: string | null = null;
      // The file lands on the Drive and in Files right after the delete listed what it would put back.
      const racingPool = poolRacingAfter(DRIVE_LISTING_SQL, async () => {
        addedLater = await file("late.md", docs);
        const side = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
        await side.writeFile("racing/late.md", new TextEncoder().encode("late"));
        await side.release();
      });

      await using filesWrite = await openFilesWrite(ids.project);
      await expect(
        deleteProjectFolderTree(racingPool, {
          projectId: ids.project,
          folderId: docs,
          drive: filesWrite.drive,
          expectedFingerprint: listed?.fingerprint ?? "",
        }),
      ).rejects.toMatchObject({ reason: "stale_fingerprint" });

      expect(addedLater).not.toBeNull();
      expect(await live("project_files", [inspected, addedLater ?? ""])).toEqual([true, true]);
      expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["racing/brief.md", "racing/late.md"]));
    });

    test("an empty folder whose Files write fails is recreated on the Drive", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const bare = await folder("bare");
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      await seed.makeDirectory("bare");
      await seed.release();
      await expect(deleteOnDrive(bare, poolFailingCommit())).rejects.toThrow("simulated Files write failure");
      expect(await live("project_folders", [bare])).toEqual([true]);
      expect(fake.paths(ids.project)).toContain("bare");
    });

    describe("a file renamed or moved while delete_folder runs", () => {
      const agent = (): ProjectFileSyncScope => ({
        sessionId: null,
        taskId: randomUUID(),
        teamId: ids.team,
        projectId: ids.project,
        actorUserId: ids.user,
        actorUserRole: "user",
        actorTeamRole: "member",
      });

      /** `docs` with two files on the Drive and in Files, an `elsewhere` folder, and the view the agent inspected. */
      async function inspectedDocs(fake: ReturnType<typeof configureProbedDriveWrite>["fake"]) {
        const docs = await folder("docs");
        const elsewhere = await folder("elsewhere");
        const brief = await file("brief.md", docs);
        const notes = await file("notes.md", docs);
        const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
        for (const name of ["brief.md", "notes.md"])
          await seed.writeFile(`docs/${name}`, new TextEncoder().encode(name));
        await seed.makeDirectory("elsewhere");
        await seed.release();
        const listed = (await listProjectTreeForAgent(pool, agent())).folders.find((f) => f.id === docs);
        if (!listed) throw new Error("docs not listed");
        return { docs, elsewhere, brief, notes, fingerprint: listed.fingerprint };
      }

      async function deleteDocs(queryable: PgPool, docs: string, fingerprint: string) {
        await using filesWrite = await openFilesWrite(ids.project);
        return await deleteProjectFolderForAgent(queryable, agent(), {
          folderId: docs,
          expectedFingerprint: fingerprint,
          drive: filesWrite.drive,
        });
      }

      type Docs = Awaited<ReturnType<typeof inspectedDocs>>;
      test.each([
        [
          "renames",
          (t: Docs) =>
            renameProjectItemWithWorkspaceMirror(
              pool,
              agent(),
              { kind: "file", id: t.brief, name: "summary.md" },
              null,
            ),
          { path: "docs/summary.md", name: "summary.md", folder: (t: Docs) => t.docs },
        ],
        [
          "moves out",
          (t: Docs) =>
            moveProjectFilesWithWorkspaceMirror(
              pool,
              agent(),
              { fileIds: [t.brief], destinationFolderId: t.elsewhere },
              null,
            ),
          { path: "elsewhere/brief.md", name: "brief.md", folder: (t: Docs) => t.elsewhere },
        ],
      ] as const)("a file the agent %s after the folder was inspected makes delete_folder refuse and recreates nothing", async (_, race, moved) => {
        const { fake } = configureProbedDriveWrite(() => false);
        const t = await inspectedDocs(fake);
        // The agent's tool moves it as it always does — the Files row first, then the Drive —
        // right after the delete listed the folder's files.
        const racing = poolRacingAfter(DRIVE_LISTING_SQL, async () => {
          await race(t);
        });

        await expect(deleteDocs(racing, t.docs, t.fingerprint)).rejects.toMatchObject({
          reason: "stale_fingerprint",
        });

        // No copy came back at the old path; the moved file and the rest of the tree are intact.
        const drive = fake.paths(ids.project);
        expect(drive).not.toContain("docs/brief.md");
        expect(drive).toEqual(expect.arrayContaining([moved.path, "docs/notes.md"]));
        expect(await live("project_folders", [t.docs, t.elsewhere])).toEqual([true, true]);
        expect(await live("project_files", [t.brief, t.notes])).toEqual([true, true]);
        const brief = await pool.query<{ name: string; parent_folder_id: string }>(
          `SELECT name, parent_folder_id::text FROM project_files WHERE id = $1`,
          [t.brief],
        );
        expect(brief.rows).toEqual([{ name: moved.name, parent_folder_id: moved.folder(t) }]);
      });

      test("a Files-tab rename waits for delete_folder, then finds the file gone", async () => {
        const { fake } = configureProbedDriveWrite(() => false);
        const t = await inspectedDocs(fake);
        let rename: Promise<void> | null = null;
        const racing = poolRacingAfter(DRIVE_LISTING_SQL, async () => {
          rename = (async () => {
            await using filesWrite = await openFilesWrite(ids.project);
            if (!filesWrite.drive) throw new Error("expected a Drive write");
            // The Files-tab rename, exactly as `files-mutation-handlers.ts` runs it.
            await renameFilesRowThen(
              pool,
              filesWrite.drive,
              ids.project,
              { from: "docs/brief.md", to: "docs/summary.md" },
              async (client) => {
                const updated = await client.query(
                  `UPDATE project_files
                      SET name = 'summary.md',
                          metadata = metadata || jsonb_build_object('source_path', 'docs/summary.md'::text)
                    WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
                  [t.brief],
                );
                if (!updated.rows[0]) throw new NotFoundError("file", t.brief);
              },
              () => listDriveExpectedPaths(pool, ids.project, t.brief),
            );
          })();
          // Long enough for a rename the delete does not fence to finish inside its window.
          await Promise.race([rename.catch(() => undefined), Bun.sleep(300)]);
        });

        expect(await deleteDocs(racing, t.docs, t.fingerprint)).toMatchObject({ deletedFolders: 1, deletedFiles: 2 });
        await expect(rename).rejects.toBeInstanceOf(NotFoundError);

        // The delete took the tree as inspected; the rename changed nothing anywhere.
        expect(fake.paths(ids.project).some((path) => path.startsWith("docs"))).toBe(false);
        expect(await live("project_folders", [t.docs, t.elsewhere])).toEqual([false, true]);
        expect(await live("project_files", [t.brief, t.notes])).toEqual([false, false]);
        const brief = await pool.query<{ name: string }>(`SELECT name FROM project_files WHERE id = $1`, [t.brief]);
        expect(brief.rows).toEqual([{ name: "brief.md" }]);
      });
    });

    test("a Drive delete that fails midway puts back what it removed and keeps what it had not", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const pack = await folder("half");
      const fileIds = [await file("a.md", pack), await file("b.md", pack)];
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      for (const name of ["a.md", "b.md"]) await seed.writeFile(`half/${name}`, new TextEncoder().encode(name));
      await seed.release();

      await using filesWrite = await openFilesWrite(ids.project);
      const real = filesWrite.drive;
      if (!real) throw new Error("expected a Drive write");
      const drive: FilesDriveWrite = {
        ...real,
        apply: async (changes) => {
          const [change] = changes;
          if (change?.kind !== "delete") return real.apply(changes);
          await real.apply([{ kind: "delete", paths: change.paths.slice(0, 1) }]);
          throw new Error("simulated Drive failure while deleting");
        },
      };
      await expect(
        deleteProjectFolderTree(pool, { projectId: ids.project, folderId: pack, drive, expectedFingerprint: null }),
      ).rejects.toThrow("simulated Drive failure while deleting");

      expect(await live("project_folders", [pack])).toEqual([true]);
      expect(await live("project_files", fileIds)).toEqual([true, true]);
      expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["half/a.md", "half/b.md"]));
    });

    const temps = (paths: string[]) => paths.filter((path) => path.includes(".somic-stream-"));

    afterAll(() => configureDriveWriteThrough(null));

    test("a failure placing the second file undoes the restore, and restoring again brings every file back", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const pack = await folder("pack");
      const fileIds = [await file("a.md", pack), await file("b.md", pack), await file("c.md", pack)];
      const seed = await fake.access.open({ projectId: ids.project, reason: PROJECT_DRIVE_LEASE_REASONS.FilesWrite });
      for (const name of ["a.md", "b.md", "c.md"]) await seed.writeFile(`pack/${name}`, new TextEncoder().encode(name));
      await seed.release();
      await deleteOnDrive(pack);
      expect(fake.paths(ids.project).filter((path) => path.startsWith("pack/"))).toEqual([]);
      const deletedAt = await pool.query<{ deleted_at: string }>(
        `SELECT deleted_at::text FROM project_folders WHERE id = $1`,
        [pack],
      );

      let placements = 0;
      const failing = driveRestore(pack, (real) => ({
        placeStaged: async (temp, path, options) => {
          placements += 1;
          if (placements === 2) {
            await real.lease.remove(temp);
            throw new Error("simulated Drive failure while placing");
          }
          return real.placeStaged(temp, path, options);
        },
      }));
      await expect(failing).rejects.toThrow("simulated Drive failure while placing");

      // Back to the same deletion: rows deleted at the original time, nothing of it on the Drive.
      expect(await live("project_folders", [pack])).toEqual([false]);
      expect(await live("project_files", fileIds)).toEqual([false, false, false]);
      const after = await pool.query<{ deleted_at: string }>(
        `SELECT deleted_at::text FROM project_folders WHERE id = $1`,
        [pack],
      );
      expect(after.rows[0]?.deleted_at).toBe(deletedAt.rows[0]?.deleted_at);
      expect(fake.paths(ids.project).filter((path) => path.startsWith("pack/"))).toEqual([]);
      expect(temps(fake.paths(ids.project))).toEqual([]);

      expect(await driveRestore(pack, () => ({}))).toEqual({ name: "pack", restoredFolders: 1, restoredFiles: 3 });
      expect(await live("project_files", fileIds)).toEqual([true, true, true]);
      expect(fake.paths(ids.project)).toEqual(expect.arrayContaining(["pack/a.md", "pack/b.md", "pack/c.md"]));
      expect(temps(fake.paths(ids.project))).toEqual([]);
    });

    test("one failed stream waits for the others and leaves no temp file on the Drive", async () => {
      const { fake } = configureProbedDriveWrite(() => false);
      const pack = await folder("streams");
      const fileIds = [await file("one.md", pack), await file("two.md", pack)];
      await deleteOnDrive(pack);

      let streams = 0;
      const failing = driveRestore(pack, (real) => ({
        stageStored: async (stored) => {
          streams += 1;
          if (streams === 1) {
            await Bun.sleep(10);
            throw new Error("simulated stream failure");
          }
          // The other stream has already written its temp and returns only after the failure.
          const temp = await real.stageStored(stored);
          await Bun.sleep(80);
          return temp;
        },
      }));
      await expect(failing).rejects.toThrow("simulated stream failure");

      expect(streams).toBe(2);
      expect(temps(fake.paths(ids.project))).toEqual([]);
      expect(fake.paths(ids.project).some((path) => path.startsWith("streams"))).toBe(false);
      expect(await live("project_files", fileIds)).toEqual([false, false]);
    });
  });
});
