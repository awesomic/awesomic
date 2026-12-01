/**
 * Real-Postgres coverage for folder-aware search in `listProjectFilesForAgent`.
 *
 * The search predicate lives in SQL, and a mocked pool cannot observe a WHERE
 * clause, so these cases must run against a real database to mean anything.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import { listProjectFilesForAgent, type ProjectFileSyncScope } from "../agent-project-file-sync.ts";

const DB_AVAILABLE = await isDbReachable();
const d = DB_AVAILABLE ? describe : describe.skip;

d("folder-aware project file search (real postgres)", () => {
  let pool: Awaited<ReturnType<typeof getTestPool>>;
  let teamId: string;
  let userId: string;
  let projectId: string;
  let scope: ProjectFileSyncScope;

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    userId = randomUUID();
    projectId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $2)`, [
      teamId,
      `search-${teamId.slice(0, 8)}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, role) VALUES ($1, $2, 'x', 'Search QA', 'user')`,
      [userId, `search-${userId.slice(0, 8)}@example.test`],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, status, created_by) VALUES ($1, $2, 'Search QA', $3, 'active', $4)`,
      [projectId, teamId, `search-qa-${projectId.slice(0, 8)}`, userId],
    );

    // images/hero.png  — nested, no stamp: `name` is only the leaf.
    const imagesFolderId = randomUUID();
    await pool.query(`INSERT INTO project_folders (id, project_id, parent_folder_id, name) VALUES ($1, $2, NULL, $3)`, [
      imagesFolderId,
      projectId,
      "images",
    ]);
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, metadata)
       VALUES ($1, $2, $3, 'file', 'hero.png', 'image/png', 9, 'search-qa/hero.png', 'active', '{}'::jsonb)`,
      [randomUUID(), projectId, imagesFolderId],
    );
    // docs/readme.md — legacy row storing the full slash path in `name`.
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, metadata)
       VALUES ($1, $2, NULL, 'file', 'docs/readme.md', 'text/markdown', 9, 'search-qa/readme.md', 'active', '{}'::jsonb)`,
      [randomUUID(), projectId],
    );
    // notes.txt — root row that must not match a folder-name search.
    await pool.query(
      `INSERT INTO project_files (id, project_id, parent_folder_id, kind, name, mime_type, size_bytes, storage_path, upload_status, metadata)
       VALUES ($1, $2, NULL, 'file', 'notes.txt', 'text/plain', 9, 'search-qa/notes.txt', 'active', '{}'::jsonb)`,
      [randomUUID(), projectId],
    );

    scope = {
      sessionId: null,
      taskId: randomUUID(),
      teamId,
      projectId,
      actorUserId: userId,
      actorUserRole: "admin",
      actorTeamRole: "owner",
    };
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await teardownPool();
  });

  test("finds a nested file by its folder name, which the leaf name alone cannot match", async () => {
    const files = await listProjectFilesForAgent(pool, scope, { sourceProjectId: projectId, query: "images" });
    expect(files.map((f) => f.path)).toEqual(["images/hero.png"]);
  });

  test("still finds a nested file by its leaf name", async () => {
    const files = await listProjectFilesForAgent(pool, scope, { sourceProjectId: projectId, query: "hero" });
    expect(files.map((f) => f.path)).toEqual(["images/hero.png"]);
  });

  test("finds a legacy slash-in-name row by its folder segment", async () => {
    const files = await listProjectFilesForAgent(pool, scope, { sourceProjectId: projectId, query: "docs" });
    expect(files.map((f) => f.path)).toEqual(["docs/readme.md"]);
  });

  test("does not match unrelated files on a folder-name search", async () => {
    const files = await listProjectFilesForAgent(pool, scope, { sourceProjectId: projectId, query: "images" });
    expect(files.some((f) => f.name === "notes.txt")).toBe(false);
  });
});
