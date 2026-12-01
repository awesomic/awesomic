/**
 * Which Files rows a rename expects on the Drive: a rename whose Drive source is
 * gone is refused only when one of these rows exists (`renameThen`).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY } from "../drive-mirror-files-store.ts";
import { listDriveExpectedPaths } from "../drive-write-through.ts";

const available = await isDbReachable();

describe.skipIf(!available)("listDriveExpectedPaths", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const docs = randomUUID();
  const nested = randomUUID();
  const empty = randomUUID();

  async function seedFolder(id: string, name: string, parent: string | null) {
    await pool.query(
      `INSERT INTO project_folders (id, project_id, parent_folder_id, name, created_by) VALUES ($1, $2, $3, $4, $5)`,
      [id, projectId, parent, name, userId],
    );
  }

  async function seedFile(name: string, folder: string | null, options: { kind?: string; owed?: boolean } = {}) {
    const fileId = randomUUID();
    const versionId = randomUUID();
    if (options.kind === "link") {
      await pool.query(
        `INSERT INTO project_files (id, project_id, parent_folder_id, name, kind, uploaded_by, upload_status, external_url)
         VALUES ($1, $2, $3, $4, 'link', $5, 'active', 'https://www.figma.com/file/x')`,
        [fileId, projectId, folder, name, userId],
      );
      return fileId;
    }
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, name, kind, uploaded_by, upload_status, storage_path, size_bytes)
       VALUES ($1, $2, $3, $4, $5, $6, 'active', $7, 1)`,
      [fileId, projectId, folder, name, options.kind ?? "file", userId, `projects/${projectId}/${name}`],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes) VALUES ($1, $2, 1, $3, 1)`,
      [versionId, fileId, `projects/${projectId}/${name}`],
    );
    const metadata = options.owed ? { [MIRROR_NOT_ON_DRIVE_VERSION_METADATA_KEY]: versionId } : {};
    await pool.query(`UPDATE project_files SET current_version_id = $2, metadata = $3::jsonb WHERE id = $1`, [
      fileId,
      versionId,
      JSON.stringify(metadata),
    ]);
    return fileId;
  }

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1::uuid, 'drive-expected', $1::text)`, [teamId]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'drive-expected', $3)`,
      [userId, `drive-expected-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'drive-expected', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `drive-expected-${projectId}`, userId],
    );
    await seedFolder(docs, "docs", null);
    await seedFolder(nested, "img", docs);
    await seedFolder(empty, "empty", null);
  });

  afterAll(async () => {
    await pool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]).catch(() => {});
  });

  test("a file on the Drive is expected there; a file owed to the Drive is not", async () => {
    const onDrive = await seedFile("page.html", null);
    const owed = await seedFile("big.mov", null, { owed: true });
    expect(await listDriveExpectedPaths(pool, projectId, onDrive)).toEqual(["page.html"]);
    expect(await listDriveExpectedPaths(pool, projectId, owed)).toEqual([]);
  });

  test("a folder expects its nested Drive files, never its owed files, links or an empty folder", async () => {
    await seedFile("brief.md", docs);
    await seedFile("logo.png", nested);
    await seedFile("raw.mov", nested, { owed: true });
    await seedFile("figma", docs, { kind: "link" });
    expect((await listDriveExpectedPaths(pool, projectId, docs)).sort()).toEqual([
      "docs/brief.md",
      "docs/img/logo.png",
    ]);
    expect(await listDriveExpectedPaths(pool, projectId, empty)).toEqual([]);

    const owedOnly = randomUUID();
    await seedFolder(owedOnly, "uploads", null);
    await seedFile("huge.zip", owedOnly, { owed: true });
    expect(await listDriveExpectedPaths(pool, projectId, owedOnly)).toEqual([]);
  });
});
