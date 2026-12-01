/**
 * A folder publish through real Postgres when one path is saved twice: an older
 * flat-form row (`out/app.js` in `name`, no folder) beside a folder-form copy
 * under `out/`. The publish query reports which row sits on the live folder
 * chain and when each current version was written; the newer folder copy
 * publishes, and a newer flat twin refuses rather than serve the older copy.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { AmbiguousSitePublishAssetsError } from "../site-publish-errors.ts";
import { listSitePublishRootFiles } from "../site-publish-root.ts";

const DB_AVAILABLE = await isDbReachable();

describe.skipIf(!DB_AVAILABLE)("a folder publish with a flat-form twin of one file", () => {
  let pool: PgPool;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  async function seedProject(): Promise<{ projectId: string; outFolderId: string }> {
    const teamId = randomUUID();
    const userId = randomUUID();
    const projectId = randomUUID();
    const label = `folder-twins-${teamId.slice(0, 8)}`;
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'folder twins', $2)`, [teamId, label]);
    await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'T', $3)`, [
      userId,
      `${label}@test.local`,
      teamId,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, status, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Folder twins', $3, 'active', $4, FALSE)`,
      [projectId, teamId, label, userId],
    );
    const folder = await pool.query<{ id: string }>(
      `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, NULL, 'out') RETURNING id`,
      [projectId],
    );
    const outFolderId = folder.rows[0]?.id;
    if (!outFolderId) throw new Error("folder out was not created");
    return { projectId, outFolderId };
  }

  /** One file row with one current version written `writtenSecondsAgo` before now. */
  async function seedFile(
    projectId: string,
    row: { name: string; parentFolderId: string | null; sourcePath: string | null; writtenSecondsAgo: number },
  ): Promise<string> {
    const fileId = randomUUID();
    const versionId = randomUUID();
    const storagePath = `projects/${projectId}/${fileId}/v1`;
    await pool.query(
      `INSERT INTO project_files (id, project_id, kind, name, parent_folder_id, mime_type, size_bytes, storage_path,
                                  storage_backend, upload_status, metadata)
       VALUES ($1, $2, 'generated_artifact', $3, $4, 'application/javascript', 3, $5, 'local', 'active', $6::jsonb)`,
      [
        fileId,
        projectId,
        row.name,
        row.parentFolderId,
        storagePath,
        JSON.stringify(row.sourcePath ? { source_path: row.sourcePath } : {}),
      ],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, created_at)
       VALUES ($1, $2, 1, $3, 3, NOW() - make_interval(secs => $4))`,
      [versionId, fileId, storagePath, row.writtenSecondsAgo],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $1 WHERE id = $2`, [versionId, fileId]);
    return storagePath;
  }

  async function seedTwins(times: { flat: number; folder: number }) {
    const { projectId, outFolderId } = await seedProject();
    await seedFile(projectId, {
      name: "index.html",
      parentFolderId: outFolderId,
      sourcePath: null,
      writtenSecondsAgo: 60,
    });
    const flat = await seedFile(projectId, {
      name: "out/app.js",
      parentFolderId: null,
      sourcePath: "out/app.js",
      writtenSecondsAgo: times.flat,
    });
    const folder = await seedFile(projectId, {
      name: "app.js",
      parentFolderId: outFolderId,
      sourcePath: "out/app.js",
      writtenSecondsAgo: times.folder,
    });
    return { projectId, flat, folder };
  }

  test("the folder copy written after its flat twin publishes", async () => {
    const { projectId, folder } = await seedTwins({ flat: 30, folder: 10 });

    const selected = await listSitePublishRootFiles(pool, projectId, "out");

    expect(selected.assets.map((asset) => [asset.path, asset.sourceStoragePath])).toEqual([
      ["/app.js", folder],
      ["/index.html", expect.any(String)],
    ]);
  });

  test("a flat twin written after the folder copy refuses the publish", async () => {
    const { projectId } = await seedTwins({ flat: 10, folder: 30 });

    const refusal = listSitePublishRootFiles(pool, projectId, "out");

    await expect(refusal).rejects.toBeInstanceOf(AmbiguousSitePublishAssetsError);
    await expect(refusal).rejects.toMatchObject({ ambiguous_assets: ["/app.js"] });
  });
});
