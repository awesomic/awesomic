/**
 * Older project files store their whole path in `name` (`assets/logo.png`,
 * `parent_folder_id` NULL); newer ones sit in a `project_folders` chain. Both
 * forms are one file to the user, to Files and to the site publisher.
 *
 * Turn-end sync used to look a path up through the folder chain only, so an
 * agent writing `assets/logo.png` next to a legacy flat row inserted a second,
 * folder-form row for the same path. The site publisher then saw two rows for
 * one asset and refused to publish (`AMBIGUOUS_SITE_ASSETS`, a large
 * project, 2026-10-21).
 *
 * In prod the twin came from the site tool: before a publish it projects each
 * page dependency through `syncWorkspaceFileToProjectFiles`, which has no
 * checksum guard, so identical bytes still produced the second row. Both entry
 * points share one path lookup, and both are driven here against real
 * PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import {
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
} from "@/agent/workspace-deletion-contract.ts";
import { syncWorkspaceFileToProjectFiles, syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import { AmbiguousSitePublishAssetsError, listStorageBackedPublishAssets } from "@/api/lib/site-auto-publish.ts";
import type { HeadResult, PutOptions, PutResult, Range, StorageDriver } from "@/storage/driver.ts";

const DB_AVAILABLE = await isDbReachable();

interface Ids {
  team: string;
  user: string;
  project: string;
  task: string;
  session: string;
}

describe.skipIf(!DB_AVAILABLE)(
  "a legacy flat-form file stays one file for writers and site publish (real postgres)",
  () => {
    let pool: PgPool;
    const projects: Array<{ ids: Ids; workspaceRoot: string }> = [];

    beforeAll(async () => {
      pool = await getTestPool();
    });

    afterAll(async () => {
      for (const { ids, workspaceRoot } of projects) {
        await rm(workspaceRoot, { recursive: true, force: true }).catch(() => {});
        await pool
          .query(`DELETE FROM project_workspace_rollout_state WHERE project_id = $1`, [ids.project])
          .catch(() => {});
        await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.team]).catch(() => {});
      }
    });

    async function seedProject(): Promise<{ ids: Ids; workspaceRoot: string }> {
      const ids: Ids = {
        team: randomUUID(),
        user: randomUUID(),
        project: randomUUID(),
        task: randomUUID(),
        session: randomUUID(),
      };
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'legacy-flat-row', $2)`, [
        ids.team,
        `legacy-flat-row-${ids.team}`,
      ]);
      await pool.query(
        `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'legacy-flat-row', $3)`,
        [ids.user, `legacy-flat-row-${ids.user}@test.local`, ids.team],
      );
      await pool.query(
        `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'legacy-flat-row', $3, 'private', 'edit', $4, TRUE)`,
        [ids.project, ids.team, `legacy-flat-row-${ids.project}`, ids.user],
      );
      await pool.query(
        `INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'legacy-flat-row', $2, $3, $4)`,
        [ids.task, ids.team, ids.user, ids.project],
      );
      const workspaceRoot = resolveProjectWorkspacePath(ids.project);
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status) VALUES ($1, $2, 'claude', $3, 'queued')`,
        [ids.session, ids.task, workspaceRoot],
      );
      const seeded = { ids, workspaceRoot };
      projects.push(seeded);
      return seeded;
    }

    /** Seed a durable row with one version, before the rollout fence is enabled. */
    async function seedFile(
      storage: MemoryStorage,
      projectId: string,
      row: { name: string; parentFolderId: string | null; sourcePath: string | null; bytes: string },
      { checksum = true }: { checksum?: boolean } = {},
    ): Promise<string> {
      const fileId = randomUUID();
      const versionId = randomUUID();
      const storagePath = storagePathOf(projectId, fileId);
      await storage.putBytes(storagePath, Buffer.from(row.bytes));
      await pool.query(
        `INSERT INTO project_files (id, project_id, kind, name, parent_folder_id, mime_type, size_bytes, storage_path,
                                  storage_backend, upload_status, metadata)
       VALUES ($1, $2, 'generated_artifact', $3, $4, 'image/png', $5, $6, 'local', 'active', $7::jsonb)`,
        [
          fileId,
          projectId,
          row.name,
          row.parentFolderId,
          Buffer.byteLength(row.bytes),
          storagePath,
          JSON.stringify(row.sourcePath ? { source_path: row.sourcePath } : {}),
        ],
      );
      await pool.query(
        `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, $3, $4, $5)`,
        [versionId, fileId, storagePath, Buffer.byteLength(row.bytes), checksum ? sha256(row.bytes) : null],
      );
      await pool.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [versionId, fileId]);
      return fileId;
    }

    async function seedFolder(projectId: string, name: string): Promise<string> {
      const result = await pool.query<{ id: string }>(
        `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, NULL, $2) RETURNING id`,
        [projectId, name],
      );
      const id = result.rows[0]?.id;
      if (!id) throw new Error(`folder ${name} was not created`);
      return id;
    }

    async function enableRollout(projectId: string): Promise<void> {
      await pool.query(
        `INSERT INTO project_workspace_rollout_state (
         project_id, operation_id, cohort_key, origin, state, quiesced_at, apply_started_at, applied_at, enabled_at
       ) VALUES ($1, $2, 'manual', 'migrated_project', 'enabled', NOW(), NOW(), NOW(), NOW())`,
        [projectId, randomUUID()],
      );
    }

    async function agentWrites(ids: Ids, workspaceRoot: string, storage: StorageDriver, path: string, bytes: string) {
      const abs = join(workspaceRoot, path);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, bytes);
      return syncWorkspaceToProjectFiles(pool, {
        taskId: ids.task,
        sessionId: ids.session,
        cwdPath: workspaceRoot,
        sourceKind: "agent_write",
        storage,
        touchedFiles: [{ path, deleted: false, kind: "file" as const }],
      });
    }

    async function liveRowsNamed(projectId: string, leaf: string) {
      const result = await pool.query<{ id: string; name: string; parent_folder_id: string | null }>(
        `SELECT id, name, parent_folder_id
         FROM project_files
        WHERE project_id = $1 AND deleted_at IS NULL AND lower(name) LIKE '%' || lower($2)
        ORDER BY created_at`,
        [projectId, leaf],
      );
      return result.rows;
    }

    async function versionChecksums(fileId: string): Promise<Array<string | null>> {
      const result = await pool.query<{ checksum_sha256: string | null }>(
        `SELECT checksum_sha256 FROM project_file_versions WHERE file_id = $1 ORDER BY version_number`,
        [fileId],
      );
      return result.rows.map((row) => row.checksum_sha256);
    }

    test("an agent edit to a legacy flat-form file updates that file instead of adding a second copy", async () => {
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      // The prod shape: the project already uses an `assets` folder for newer files,
      // and an older file sits beside it in the flat form.
      const assets = await seedFolder(ids.project, "assets");
      await seedFile(storage, ids.project, {
        name: "hero.png",
        parentFolderId: assets,
        sourcePath: "assets/hero.png",
        bytes: "hero",
      });
      const legacyId = await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "old logo",
      });
      await enableRollout(ids.project);

      const result = await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      expect(result.syncedPaths).toEqual(["assets/logo.png"]);
      expect(await liveRowsNamed(ids.project, "logo.png")).toEqual([
        { id: legacyId, name: "assets/logo.png", parent_folder_id: null },
      ]);
      expect(await versionChecksums(legacyId)).toEqual([sha256("old logo"), sha256("new logo")]);
    });

    test("re-saving a legacy flat-form file with the same bytes changes nothing, even without a stored checksum", async () => {
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      // No `assets` folder at all, and a legacy version with no checksum: the
      // checksum guard cannot recognise the file, only the path lookup can.
      const legacyId = await seedFile(
        storage,
        ids.project,
        { name: "assets/cube-logo-wordmark.png", parentFolderId: null, sourcePath: null, bytes: "wordmark" },
        { checksum: false },
      );
      await enableRollout(ids.project);

      const result = await agentWrites(ids, workspaceRoot, storage, "assets/cube-logo-wordmark.png", "wordmark");

      expect(result.syncedPaths).toEqual([]);
      expect(result.confirmedPaths).toEqual(["assets/cube-logo-wordmark.png"]);
      expect(await liveRowsNamed(ids.project, "cube-logo-wordmark.png")).toEqual([
        { id: legacyId, name: "assets/cube-logo-wordmark.png", parent_folder_id: null },
      ]);
      expect(await versionChecksums(legacyId)).toEqual([null]);
      const folders = await pool.query(`SELECT 1 FROM project_folders WHERE project_id = $1`, [ids.project]);
      expect(folders.rowCount).toBe(0);
    });

    test("the site tool's pre-publish projection of an unchanged legacy asset reuses that file", async () => {
      const { ids } = await seedProject();
      const storage = new MemoryStorage();
      // The prod pair: same bytes, same checksum, same source_path stamp.
      const assets = await seedFolder(ids.project, "assets");
      await seedFile(storage, ids.project, {
        name: "hero.png",
        parentFolderId: assets,
        sourcePath: "assets/hero.png",
        bytes: "hero",
      });
      const legacyId = await seedFile(storage, ids.project, {
        name: "assets/cube-logo-wordmark.png",
        parentFolderId: null,
        sourcePath: "assets/cube-logo-wordmark.png",
        bytes: "wordmark",
      });
      await enableRollout(ids.project);

      const commit = await syncWorkspaceFileToProjectFiles(pool, {
        taskId: ids.task,
        sessionId: ids.session,
        path: "assets/cube-logo-wordmark.png",
        sourceKind: "agent_write",
        bytes: Buffer.from("wordmark"),
        storage,
      });

      expect(commit.fileId).toBe(legacyId);
      expect(commit.changed).toBe(false);
      expect(await liveRowsNamed(ids.project, "cube-logo-wordmark.png")).toEqual([
        { id: legacyId, name: "assets/cube-logo-wordmark.png", parent_folder_id: null },
      ]);
    });

    test("a live folder-form row still wins over a legacy flat-form row for the same path", async () => {
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      const assets = await seedFolder(ids.project, "assets");
      const folderId = await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: assets,
        sourcePath: "assets/logo.png",
        bytes: "folder logo",
      });
      const legacyId = await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "legacy logo",
      });
      await enableRollout(ids.project);

      await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      expect(await versionChecksums(folderId)).toEqual([sha256("folder logo"), sha256("new logo")]);
      expect(await versionChecksums(legacyId)).toEqual([sha256("legacy logo")]);
    });

    test("a new file in a folder is still created in the folder form", async () => {
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      await enableRollout(ids.project);

      await agentWrites(ids, workspaceRoot, storage, "assets/fresh.png", "fresh");

      const rows = await liveRowsNamed(ids.project, "fresh.png");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.name).toBe("fresh.png");
      expect(rows[0]?.parent_folder_id).not.toBeNull();
    });

    test("a live flat-form file takes the write even when its folder-form twin was deleted by the user", async () => {
      // The 205 prod pairs: a user who sees two copies deletes one. The one still
      // visible in Files is the file the agent is editing.
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      const assets = await seedFolder(ids.project, "assets");
      const legacyId = await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "old logo",
      });
      const deletedTwinId = await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: assets,
        sourcePath: "assets/logo.png",
        bytes: "old logo",
      });
      await pool.query(
        `UPDATE project_files SET deleted_at = NOW(), metadata = metadata || jsonb_build_object($2::text, $3::text)
          WHERE id = $1`,
        [deletedTwinId, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY, WORKSPACE_DELETE_AUTHORITY.user],
      );
      await enableRollout(ids.project);

      const result = await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      expect(result.syncedPaths).toEqual(["assets/logo.png"]);
      expect(result.skipped).not.toHaveProperty("deleted");
      expect(await versionChecksums(legacyId)).toEqual([sha256("old logo"), sha256("new logo")]);
      expect(await versionChecksums(deletedTwinId)).toEqual([sha256("old logo")]);
      expect(await readFile(join(workspaceRoot, "assets/logo.png"), "utf8")).toBe("new logo");
    });

    test("a deleted flat-form file alone still lets the agent create the file in a folder", async () => {
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      const legacyId = await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "old logo",
      });
      await pool.query(`UPDATE project_files SET deleted_at = NOW() WHERE id = $1`, [legacyId]);
      await enableRollout(ids.project);

      await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      const rows = await liveRowsNamed(ids.project, "logo.png");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.id).not.toBe(legacyId);
      expect(rows[0]?.name).toBe("logo.png");
      expect(rows[0]?.parent_folder_id).not.toBeNull();
    });

    test("a root row whose stamp names another path is never the row a write lands on", async () => {
      // Files shows this row at `old/logo.png`; writing `assets/logo.png` must not touch it.
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      const elsewhereId = await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "old/logo.png",
        bytes: "elsewhere",
      });
      await enableRollout(ids.project);

      await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      expect(await versionChecksums(elsewhereId)).toEqual([sha256("elsewhere")]);
      const rows = await liveRowsNamed(ids.project, "logo.png");
      expect(rows.map((row) => row.id)).toContain(elsewhereId);
      expect(rows).toHaveLength(2);
    });

    test("a flat-form file whose stored name differs only in case takes the write", async () => {
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      const legacyId = await seedFile(storage, ids.project, {
        name: "Assets/Logo.png",
        parentFolderId: null,
        sourcePath: null,
        bytes: "old logo",
      });
      await enableRollout(ids.project);

      await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      expect(await liveRowsNamed(ids.project, "logo.png")).toEqual([
        { id: legacyId, name: "Assets/Logo.png", parent_folder_id: null },
      ]);
      expect(await versionChecksums(legacyId)).toEqual([sha256("old logo"), sha256("new logo")]);
    });

    test("a root row stamped with the path in another case takes the write", async () => {
      // Stored name is only the leaf, so the stamp alone names the path.
      const { ids, workspaceRoot } = await seedProject();
      const storage = new MemoryStorage();
      const legacyId = await seedFile(storage, ids.project, {
        name: "Logo.png",
        parentFolderId: null,
        sourcePath: "Assets/Logo.png",
        bytes: "old logo",
      });
      await enableRollout(ids.project);

      await agentWrites(ids, workspaceRoot, storage, "assets/logo.png", "new logo");

      expect(await liveRowsNamed(ids.project, "logo.png")).toEqual([
        { id: legacyId, name: "Logo.png", parent_folder_id: null },
      ]);
      expect(await versionChecksums(legacyId)).toEqual([sha256("old logo"), sha256("new logo")]);
    });

    /** A page whose one asset is `assets/logo.png`, published the way a site publish reads it. */
    async function publishAssetsOfPage(projectId: string, storage: MemoryStorage) {
      const pageId = await seedFile(storage, projectId, {
        name: "index.html",
        parentFolderId: null,
        sourcePath: "index.html",
        bytes: '<img src="assets/logo.png">',
      });
      return listStorageBackedPublishAssets(
        pool,
        projectId,
        {
          id: pageId,
          name: "index.html",
          metadata: { source_path: "index.html" },
          storage_path: storagePathOf(projectId, pageId),
        },
        storage,
        { refreshed: true },
      );
    }

    test("a site publish picks the folder-form row when a flat-form twin already exists", async () => {
      // 205 such pairs exist in prod today; their data is left as it is.
      const { ids } = await seedProject();
      const storage = new MemoryStorage();
      const assets = await seedFolder(ids.project, "assets");
      await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "old logo",
      });
      const folderId = await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: assets,
        sourcePath: "assets/logo.png",
        bytes: "new logo",
      });

      const published = await publishAssetsOfPage(ids.project, storage);

      expect(published).toMatchObject([
        { path: "/assets/logo.png", sourceStoragePath: storagePathOf(ids.project, folderId) },
      ]);
    });

    test("a site publish stays ambiguous when two flat-form rows claim one asset with different bytes", async () => {
      const { ids } = await seedProject();
      const storage = new MemoryStorage();
      await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "one",
      });
      await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "two",
      });

      await expect(publishAssetsOfPage(ids.project, storage)).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
    });

    test("a site publish stays ambiguous when two folder-form rows claim one asset with different bytes", async () => {
      const { ids } = await seedProject();
      const storage = new MemoryStorage();
      const assets = await seedFolder(ids.project, "assets");
      const old = await seedFolder(ids.project, "old");
      await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: assets,
        sourcePath: "assets/logo.png",
        bytes: "one",
      });
      // A stamp that no longer matches its folder (the file was moved).
      await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: old,
        sourcePath: "assets/logo.png",
        bytes: "two",
      });

      await expect(publishAssetsOfPage(ids.project, storage)).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
    });

    test("a site publish stays ambiguous when the only folder-form row sits in another folder", async () => {
      const { ids } = await seedProject();
      const storage = new MemoryStorage();
      const old = await seedFolder(ids.project, "old");
      await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "flat",
      });
      // Its stamp says `assets/logo.png`, but Files shows it at `old/logo.png`.
      await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: old,
        sourcePath: "assets/logo.png",
        bytes: "moved",
      });

      await expect(publishAssetsOfPage(ids.project, storage)).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
    });

    test("a site publish stays ambiguous when the flat-form twin holds the newer write", async () => {
      // A Files save by id can update the flat copy after the folder copy appeared.
      const { ids } = await seedProject();
      const storage = new MemoryStorage();
      const assets = await seedFolder(ids.project, "assets");
      const flatId = await seedFile(storage, ids.project, {
        name: "assets/logo.png",
        parentFolderId: null,
        sourcePath: "assets/logo.png",
        bytes: "flat",
      });
      await seedFile(storage, ids.project, {
        name: "logo.png",
        parentFolderId: assets,
        sourcePath: "assets/logo.png",
        bytes: "folder",
      });
      // A by-id save on the flat copy: new bytes, new current version.
      const newerVersionId = randomUUID();
      const newerPath = `${storagePathOf(ids.project, flatId)}-v2`;
      await storage.putBytes(newerPath, Buffer.from("flat, edited"));
      await pool.query(
        `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
         VALUES ($1, $2, 2, $3, 12, $4)`,
        [newerVersionId, flatId, newerPath, sha256("flat, edited")],
      );
      await pool.query(`UPDATE project_files SET current_version_id = $1, storage_path = $2 WHERE id = $3`, [
        newerVersionId,
        newerPath,
        flatId,
      ]);

      await expect(publishAssetsOfPage(ids.project, storage)).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
    });
  },
);

function storagePathOf(projectId: string, fileId: string): string {
  return `projects/${projectId}/${fileId}/v1`;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

class MemoryStorage implements StorageDriver {
  readonly kind = "local" as const;
  private readonly files = new Map<string, { bytes: Uint8Array; contentType: string }>();

  async putBytes(key: string, bytes: Uint8Array): Promise<void> {
    this.files.set(key, { bytes, contentType: "application/octet-stream" });
  }

  async put(key: string, stream: ReadableStream<Uint8Array>, opts: PutOptions): Promise<PutResult> {
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    this.files.set(key, { bytes, contentType: opts.contentType });
    return { etag: createHash("sha256").update(bytes).digest("hex") };
  }

  async getStream(key: string, _range?: Range): Promise<ReadableStream<Uint8Array>> {
    const entry = this.files.get(key);
    if (!entry) throw new Error(`missing storage key: ${key}`);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(entry.bytes);
        controller.close();
      },
    });
  }

  async head(key: string): Promise<HeadResult | null> {
    const entry = this.files.get(key);
    if (!entry) return null;
    return {
      size: entry.bytes.byteLength,
      etag: createHash("sha256").update(entry.bytes).digest("hex"),
      contentType: entry.contentType,
    };
  }

  async delete(key: string): Promise<void> {
    this.files.delete(key);
  }

  async copy(srcKey: string, dstKey: string): Promise<void> {
    const entry = this.files.get(srcKey);
    if (!entry) throw new Error(`missing storage key: ${srcKey}`);
    this.files.set(dstKey, entry);
  }
}
