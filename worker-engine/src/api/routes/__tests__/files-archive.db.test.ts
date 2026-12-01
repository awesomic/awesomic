/**
 * Folder expansion against real Postgres.
 *
 * The fake-pool suite next door can prove which statement the handler issues
 * and what it does with the rows it gets back, but it cannot prove the
 * recursion: a mock hands back whatever fixture it was given, so a walk that
 * stopped at depth one would look identical to a correct one. These cases seed
 * a three-level tree and read the real `WITH RECURSIVE folder_paths` result.
 *
 * They also pin the two exclusions that silently lose user files if they
 * regress — a soft-deleted row, and a sibling folder nobody selected — and the
 * rule that a nested selected folder keeps its full project-relative path
 * rather than being re-rooted at the archive root.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import JSZip from "jszip";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { StorageDriver } from "../../../storage/index.ts";
import type { AuthContext } from "../../middleware/auth.ts";
import { ARCHIVE_MAX_FILES, createFilesArchiveRoutes } from "../files-archive.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("files archive folder expansion (real postgres)", () => {
  let pool: PgPool;

  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();

  const designId = randomUUID();
  const assetsId = randomUUID();
  const iconsId = randomUUID();
  const archiveFolderId = randomUUID();
  const draftsId = randomUUID();
  const oldId = randomUUID();

  const briefFileId = randomUUID();
  const logoFileId = randomUUID();
  const iconFileId = randomUUID();
  const deletedFileId = randomUUID();
  const otherFolderFileId = randomUUID();
  const rootFileId = randomUUID();

  /** storage_path -> the file's bytes as text; the fixtures are all text. */
  const objects: Record<string, string> = {};

  const ctx: AuthContext = {
    userId,
    email: `archive-${userId}@test.local`,
    name: "Archive Tester",
    userRole: "user",
    sessionToken: "token",
    teamId,
    teamName: "Archive Team",
    teamRole: "owner",
  };

  const storage: StorageDriver = {
    kind: "local",
    put: async () => ({ etag: "etag" }),
    getStream: async (key: string) => {
      const body = objects[key];
      if (body === undefined) throw new Error(`missing object ${key}`);
      return new Response(body).body as ReadableStream;
    },
    head: async () => null,
    delete: async () => {},
    copy: async () => {},
  };

  async function seedFolder(id: string, name: string, parentFolderId: string | null): Promise<void> {
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, projectId, parentFolderId, name, userId],
    );
  }

  async function seedFile(
    id: string,
    name: string,
    parentFolderId: string | null,
    body: string,
    mimeType = "text/plain",
  ): Promise<void> {
    const storagePath = `projects/${projectId}/${id}`;
    const bytes = new TextEncoder().encode(body);
    objects[storagePath] = body;
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status,
          storage_path, size_bytes)
       VALUES ($1, $2, $3, $4, 'file', $5, $6, 'active', $7, $8)`,
      [id, projectId, parentFolderId, name, mimeType, userId, storagePath, bytes.byteLength],
    );
  }

  async function archiveEntries(body: { file_ids?: string[]; folder_ids?: string[] }): Promise<{
    names: string[];
    dirs: string[];
    fileCount: string | null;
    skippedCount: string | null;
    zip: JSZip;
  }> {
    const routes = createFilesArchiveRoutes(pool as never, storage);
    const res = await routes.archive(
      new Request(`http://worker.test/projects/${projectId}/files/archive`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    const zip = await JSZip.loadAsync(await res.arrayBuffer());
    return {
      // JSZip materialises an implicit entry for every directory on a path;
      // only the file entries are the contract here.
      names: Object.values(zip.files)
        .filter((entry) => !entry.dir)
        .map((entry) => entry.name)
        .sort(),
      dirs: Object.values(zip.files)
        .filter((entry) => entry.dir)
        .map((entry) => entry.name)
        .sort(),
      fileCount: res.headers.get("X-Archive-File-Count"),
      skippedCount: res.headers.get("X-Archive-Skipped-Count"),
      zip,
    };
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Archive Team', $2)`, [
      teamId,
      `archive-team-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'Archive Tester', $3)`,
      [userId, `archive-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'Acme Rebrand', $3, 'private', 'edit', $4)`,
      [projectId, teamId, `acme-rebrand-${projectId}`, userId],
    );

    //   Design/                 <- the folder under test
    //     brief.md
    //     deleted.txt           <- soft-deleted
    //     Assets/
    //       logo.png
    //       Icons/
    //         icon.svg          <- two levels below the selection
    //     Old/                  <- empty, nested
    //   Archive/                <- never selected
    //     secret.txt
    //   Drafts/                 <- empty, at the root
    //   root-note.md            <- project root, no folder
    await seedFolder(designId, "Design", null);
    await seedFolder(assetsId, "Assets", designId);
    await seedFolder(iconsId, "Icons", assetsId);
    await seedFolder(archiveFolderId, "Archive", null);
    await seedFolder(oldId, "Old", designId);
    await seedFolder(draftsId, "Drafts", null);

    await seedFile(briefFileId, "brief.md", designId, "# Brief", "text/markdown");
    await seedFile(logoFileId, "logo.png", assetsId, "PNGBYTES", "image/png");
    await seedFile(iconFileId, "icon.svg", iconsId, "<svg/>", "image/svg+xml");
    await seedFile(deletedFileId, "deleted.txt", designId, "gone");
    await seedFile(otherFolderFileId, "secret.txt", archiveFolderId, "not yours");
    await seedFile(rootFileId, "root-note.md", null, "root", "text/markdown");

    await pool.query(`UPDATE project_files SET deleted_at = NOW() WHERE id = $1`, [deletedFileId]);
  });

  afterAll(async () => {
    if (!pool) return;
    await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM project_folders WHERE project_id = $1`, [projectId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("a selected folder reaches its grandchild's files and keeps the nesting", async () => {
    const { names, fileCount, skippedCount, zip } = await archiveEntries({ folder_ids: [designId] });

    expect(names).toEqual(["Design/Assets/Icons/icon.svg", "Design/Assets/logo.png", "Design/brief.md"]);
    expect(fileCount).toBe("3");
    expect(skippedCount).toBe("0");
    expect(await zip.file("Design/Assets/Icons/icon.svg")?.async("string")).toBe("<svg/>");
  });

  test("a soft-deleted row is excluded, not skipped — it is not part of the selection", async () => {
    const { names, skippedCount } = await archiveEntries({ folder_ids: [designId] });

    expect(names).not.toContain("Design/deleted.txt");
    expect(skippedCount).toBe("0");
  });

  test("an unselected sibling folder contributes nothing", async () => {
    const { names } = await archiveEntries({ folder_ids: [designId] });

    expect(names.some((name) => name.startsWith("Archive/"))).toBe(false);
  });

  test("a nested selected folder keeps its full project-relative path", async () => {
    const { names } = await archiveEntries({ folder_ids: [assetsId] });

    // Re-rooted at the selection this would be "Icons/icon.svg" — the archive
    // must mirror the project tree so two selections never collide.
    expect(names).toEqual(["Design/Assets/Icons/icon.svg", "Design/Assets/logo.png"]);
  });

  test("files and folders in one request merge without duplicating a row", async () => {
    const { names, fileCount } = await archiveEntries({
      file_ids: [rootFileId, briefFileId],
      folder_ids: [designId],
    });

    // brief.md is both directly selected and inside Design — one entry, not two.
    expect(names).toEqual([
      "Design/Assets/Icons/icon.svg",
      "Design/Assets/logo.png",
      "Design/brief.md",
      "root-note.md",
    ]);
    expect(fileCount).toBe("4");
  });

  test("an empty folder selected on its own downloads as that empty folder", async () => {
    const { names, dirs, fileCount } = await archiveEntries({ folder_ids: [draftsId] });

    expect(names).toEqual([]);
    expect(dirs).toEqual(["Drafts/"]);
    expect(fileCount).toBe("0");
  });

  test("an empty folder keeps its place next to files, selected or nested", async () => {
    const { names, dirs } = await archiveEntries({ file_ids: [rootFileId], folder_ids: [draftsId, designId] });

    expect(names).toEqual([
      "Design/Assets/Icons/icon.svg",
      "Design/Assets/logo.png",
      "Design/brief.md",
      "root-note.md",
    ]);
    expect(dirs).toContain("Drafts/");
    expect(dirs).toContain("Design/Old/");
    expect(dirs.some((name) => name.startsWith("Archive"))).toBe(false);
  });

  test("a folder holding only links is not an empty folder — nothing to download", async () => {
    const linksId = randomUUID();
    await seedFolder(linksId, "Links", null);
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, name, kind, external_url, uploaded_by, upload_status)
       VALUES ($1, $2, $3, 'site', 'link', 'https://example.com', $4, 'active')`,
      [randomUUID(), projectId, linksId, userId],
    );
    try {
      const routes = createFilesArchiveRoutes(pool as never, storage);
      const err = await routes
        .archive(
          new Request(`http://worker.test/projects/${projectId}/files/archive`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ folder_ids: [linksId] }),
          }),
          ctx,
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    } finally {
      await pool.query(`DELETE FROM project_files WHERE parent_folder_id = $1`, [linksId]);
      await pool.query(`DELETE FROM project_folders WHERE id = $1`, [linksId]);
    }
  });

  test("a tombstoned subtree drops out of the expansion entirely", async () => {
    await pool.query(`UPDATE project_folders SET deleted_at = NOW() WHERE id = $1`, [iconsId]);
    await pool.query(`UPDATE project_files SET deleted_at = NOW() WHERE parent_folder_id = $1`, [iconsId]);
    try {
      const { names, dirs } = await archiveEntries({ folder_ids: [designId] });
      expect(names).toEqual(["Design/Assets/logo.png", "Design/brief.md"]);
      expect(dirs.some((name) => name.includes("Icons"))).toBe(false);
    } finally {
      await pool.query(`UPDATE project_folders SET deleted_at = NULL WHERE id = $1`, [iconsId]);
      await pool.query(`UPDATE project_files SET deleted_at = NULL WHERE id = $1`, [iconFileId]);
    }
  });

  test("a file id from another project is refused rather than quietly dropped", async () => {
    const foreignProjectId = randomUUID();
    const foreignFileId = randomUUID();
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
       VALUES ($1, $2, 'Other', $3, 'private', 'edit', $4)`,
      [foreignProjectId, teamId, `other-${foreignProjectId}`, userId],
    );
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status,
          storage_path, size_bytes)
       VALUES ($1, $2, NULL, 'other.txt', 'file', 'text/plain', $3, 'active', $4, 5)`,
      [foreignFileId, foreignProjectId, userId, `projects/${foreignProjectId}/${foreignFileId}`],
    );
    try {
      const routes = createFilesArchiveRoutes(pool as never, storage);
      const err = await routes
        .archive(
          new Request(`http://worker.test/projects/${projectId}/files/archive`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ file_ids: [rootFileId, foreignFileId] }),
          }),
          ctx,
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ statusCode: 404, code: "NOT_FOUND" });
    } finally {
      await pool.query(`DELETE FROM project_files WHERE project_id = $1`, [foreignProjectId]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [foreignProjectId]);
    }
  });

  test("an oversized folder is refused without reading every row it holds", async () => {
    const bigFolderId = randomUUID();
    await seedFolder(bigFolderId, "Big", null);
    const overCap = ARCHIVE_MAX_FILES + 50;
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, parent_folder_id, name, kind, mime_type, uploaded_by, upload_status,
          storage_path, size_bytes)
       SELECT gen_random_uuid(), $1::uuid, $2::uuid, 'f-' || n || '.txt', 'file', 'text/plain', $3, 'active',
              'projects/' || $1::text || '/big-' || n, 1
         FROM generate_series(1, $4::int) AS n`,
      [projectId, bigFolderId, userId, overCap],
    );
    const expansionRowCounts: number[] = [];
    const countingPool = {
      query: async (sql: string, params?: unknown[]) => {
        const res = await pool.query(sql, params);
        if (!sql.includes("AS folder_path") && sql.includes("fp.ancestry && $2::uuid[]")) {
          expansionRowCounts.push(res.rows.length);
        }
        return res;
      },
    };
    try {
      const routes = createFilesArchiveRoutes(countingPool as never, storage);
      const err = await routes
        .archive(
          new Request(`http://worker.test/projects/${projectId}/files/archive`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ folder_ids: [bigFolderId] }),
          }),
          ctx,
        )
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ statusCode: 413, code: "ARCHIVE_TOO_LARGE" });
      expect((err as Error).message).toContain(String(ARCHIVE_MAX_FILES));
      expect(expansionRowCounts).toEqual([ARCHIVE_MAX_FILES + 1]);
    } finally {
      await pool.query(`DELETE FROM project_files WHERE parent_folder_id = $1`, [bigFolderId]);
      await pool.query(`DELETE FROM project_folders WHERE id = $1`, [bigFolderId]);
    }
  });
});
