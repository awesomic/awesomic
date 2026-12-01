/**
 * Folder soft-delete cascade — DB-backed regression test.
 *
 * Codex /review round-5 (2026-04-22): the original DELETE handler only
 * soft-deleted the root folder; descendants kept `deleted_at IS NULL` but
 * lost their reachable ancestor — list endpoints filter on `deleted_at`
 * so the rows became silently invisible (data-loss path).
 *
 * This test seeds a 3-deep folder tree with a file at the leaf, runs
 * `softDeleteProjectFolderTree` (shared by the route and the agent's
 * delete_folder), and asserts every descendant gets a `deleted_at` stamp.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { softDeleteProjectFolderTree } from "@/project-files/project-folder-tree.ts";
import { getTestPool, isDbReachable, type PgPool, withTx } from "./setup.ts";

const DB_AVAILABLE = await isDbReachable();

let pool: PgPool;

/** Tiny helper to dodge `!` non-null assertions on RETURNING id rows. */
function id(rows: Array<{ id?: string }>): string {
  const v = rows[0]?.id;
  if (!v) throw new Error("expected RETURNING id, got empty rowset");
  return v;
}

beforeAll(async () => {
  if (!DB_AVAILABLE) return;
  pool = await getTestPool();
});

describe.skipIf(!DB_AVAILABLE)("folders soft-delete cascade", () => {
  test("descendants (folders + files) inherit deleted_at when ancestor is deleted", async () => {
    await withTx(pool, async (client) => {
      const teamRow = await client.query<{ id: string }>("SELECT id FROM teams WHERE slug = 'awesomic'");
      const teamId = teamRow.rows[0]?.id;
      expect(teamId).toBeDefined();

      const slug = `cascade-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
      const projectId = id(
        (
          await client.query<{ id: string }>(
            `INSERT INTO projects (team_id, name, slug) VALUES ($1, $2, $3) RETURNING id`,
            [teamId, slug, slug],
          )
        ).rows,
      );

      const rootId = id(
        (
          await client.query<{ id: string }>(
            `INSERT INTO project_folders (project_id, name) VALUES ($1, 'root') RETURNING id`,
            [projectId],
          )
        ).rows,
      );

      const childId = id(
        (
          await client.query<{ id: string }>(
            `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'child') RETURNING id`,
            [projectId, rootId],
          )
        ).rows,
      );

      const grandId = id(
        (
          await client.query<{ id: string }>(
            `INSERT INTO project_folders (project_id, parent_folder_id, name) VALUES ($1, $2, 'grand') RETURNING id`,
            [projectId, childId],
          )
        ).rows,
      );

      const fileId = id(
        (
          await client.query<{ id: string }>(
            `INSERT INTO project_files (project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path)
             VALUES ($1, $2, 'file', 'note.txt', 'text/plain', 5, 'fake/path.txt') RETURNING id`,
            [projectId, grandId],
          )
        ).rows,
      );

      // Sibling outside the subtree — must NOT be touched.
      const outsideId = id(
        (
          await client.query<{ id: string }>(
            `INSERT INTO project_folders (project_id, name) VALUES ($1, 'outside') RETURNING id`,
            [projectId],
          )
        ).rows,
      );

      // The helper both the Files route and the agent's delete_folder call.
      const deleted = await softDeleteProjectFolderTree(client, projectId, rootId);
      expect(deleted).toMatchObject({ deletedFolders: 3, deletedFiles: 1 });

      const folders = await client.query<{ id: string; deleted_at: Date | null }>(
        `SELECT id, deleted_at FROM project_folders WHERE id = ANY($1::uuid[])`,
        [[rootId, childId, grandId, outsideId]],
      );
      const map = new Map(folders.rows.map((r) => [r.id, r.deleted_at]));
      expect(map.get(rootId)).not.toBeNull();
      expect(map.get(childId)).not.toBeNull();
      expect(map.get(grandId)).not.toBeNull();
      expect(map.get(outsideId)).toBeNull(); // sibling outside the subtree

      const fileRow = await client.query<{ deleted_at: Date | null }>(
        `SELECT deleted_at FROM project_files WHERE id = $1`,
        [fileId],
      );
      expect(fileRow.rows[0]?.deleted_at).not.toBeNull();
    });
    // withTx rolls back — no explicit cleanup needed.
  });
});
