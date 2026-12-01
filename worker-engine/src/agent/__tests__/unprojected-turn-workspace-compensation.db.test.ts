/**
 * A post-turn failure must not silently discard what the agent turn actually did
 * to the workspace.
 *
 * `persistSuccessfulAgentTurn` runs artifact finalization above the turn's only
 * projection call, so anything that throws or returns early up there leaves the
 * canonical tree describing a workspace that no longer exists. A Production task
 * was the deletion half of that: the agent removed files with a shell `rm`,
 * `finalizeArtifacts` threw, the sync never ran, and the tombstones evaporated
 * while the agent reported the deletion as done.
 *
 * These cases drive the real projection against real Postgres — one per reachable
 * mutation kind — because the filtering that used to drop three of the four is
 * invisible to a mocked sync.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  persistUnfinalizedTurnWorkspaceMutations,
  runWithUnprojectedTurnWorkspaceMutationCompensation,
  type UnprojectedTurnWorkspaceMutationCompensationDependencies,
} from "../finalized-workspace-side-effects.ts";
import { createTurnTimingMarks } from "../turn-timing.ts";
import type { TurnTouchedFile } from "../turn-touched-files.ts";
import { WORKSPACE_DELETE_AUTHORITY, WORKSPACE_DELETE_AUTHORITY_METADATA_KEY } from "../workspace-deletion-contract.ts";
import { syncWorkspaceToProjectFilesAndPublishReady } from "../workspace-sync.ts";

const DB_AVAILABLE = await isDbReachable();

interface Fixture {
  teamId: string;
  userId: string;
  projectId: string;
  taskId: string;
  sessionId: string;
  root: string;
  blobs: Map<string, Uint8Array>;
  storage: StorageDriver;
}

describe.skipIf(!DB_AVAILABLE)("unprojected agent turn workspace compensation (real postgres)", () => {
  let pool: PgPool;
  let parentDir: string;
  const fixtures: Fixture[] = [];
  const publishedEvents: Array<{ projectId: string }> = [];

  beforeAll(async () => {
    pool = await getTestPool();
    parentDir = await mkdtemp(join(tmpdir(), "unprojected-compensation-"));
  });

  afterAll(async () => {
    if (!DB_AVAILABLE) return;
    for (const fixture of fixtures) {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [fixture.taskId]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [fixture.projectId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [fixture.userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [fixture.teamId]);
    }
    await rm(parentDir, { recursive: true, force: true });
  });

  function memoryStorage(blobs: Map<string, Uint8Array>): StorageDriver {
    return {
      kind: "local",
      async put(key: string, stream: ReadableStream) {
        blobs.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
        return { etag: "e" };
      },
      async getStream(key: string) {
        const bytes = blobs.get(key);
        if (!bytes) throw new Error(`missing blob ${key}`);
        return new Response(bytes.slice()).body as ReadableStream;
      },
      async head(key: string) {
        const bytes = blobs.get(key);
        return bytes ? { size: bytes.byteLength, etag: "e", contentType: "application/octet-stream" } : null;
      },
      async copy() {},
      async delete() {},
    } as unknown as StorageDriver;
  }

  /**
   * Workspace mode is derived from the path shape, so the root has to be a real
   * `.../projects/<projectId>` directory for this to exercise turn-scoped
   * project sync rather than the legacy task-workspace branch.
   */
  async function createFixture(label: string): Promise<Fixture> {
    const teamId = randomUUID();
    const userId = randomUUID();
    const projectId = randomUUID();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const root = join(parentDir, label, "projects", projectId);
    await mkdir(root, { recursive: true });

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $2)`, [teamId, `compensation-${teamId}`]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'compensation', $3)`,
      [userId, `compensation-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Compensation', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `compensation-${projectId}`, userId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Deck', $2, $3, $4)`, [
      taskId,
      teamId,
      userId,
      projectId,
    ]);

    const blobs = new Map<string, Uint8Array>();
    const fixture: Fixture = {
      teamId,
      userId,
      projectId,
      taskId,
      sessionId,
      root,
      blobs,
      storage: memoryStorage(blobs),
    };
    fixtures.push(fixture);
    return fixture;
  }

  /**
   * The compensation itself never passes a storage driver — production takes the
   * default one, exactly like the success path. The seam injects the in-memory
   * driver while keeping the real sync, so every guard below it still runs.
   */
  function realSyncWith(fixture: Fixture): UnprojectedTurnWorkspaceMutationCompensationDependencies {
    return {
      syncWorkspace: (poolArg, input, events) =>
        syncWorkspaceToProjectFilesAndPublishReady(poolArg, { ...input, storage: fixture.storage }, events),
    };
  }

  function projectEventBus() {
    return {
      publish: async (projectId: string) => {
        publishedEvents.push({ projectId });
      },
      subscribe: async () => {},
      unsubscribe: async () => {},
      shutdown: async () => {},
    };
  }

  function compensationInput(fixture: Fixture, touchedFiles: readonly TurnTouchedFile[]) {
    return {
      taskId: fixture.taskId,
      sessionId: fixture.sessionId,
      cwdPath: fixture.root,
      touchedFiles,
      timingMarks: createTurnTimingMarks(),
    };
  }

  /** Drives the exact production shape: finalization throws above the projection. */
  async function compensateAfterThrow(
    fixture: Fixture,
    touchedFiles: readonly TurnTouchedFile[],
    error: Error,
  ): Promise<void> {
    await expect(
      runWithUnprojectedTurnWorkspaceMutationCompensation(
        pool,
        projectEventBus(),
        compensationInput(fixture, touchedFiles),
        async () => {
          throw error;
        },
        realSyncWith(fixture),
      ),
    ).rejects.toBe(error);
  }

  /** Puts a path into project_files the way a healthy turn would. */
  async function projectWrite(fixture: Fixture, path: string, contents: string): Promise<void> {
    await mkdir(join(fixture.root, path, ".."), { recursive: true });
    await writeFile(join(fixture.root, path), contents, "utf-8");
    const sync = await persistUnfinalizedTurnWorkspaceMutations(
      pool,
      projectEventBus(),
      compensationInput(fixture, [{ path, deleted: false }]),
      realSyncWith(fixture),
    );
    expect(sync?.syncedPaths).toContain(path);
  }

  async function fileRow(fixture: Fixture, path: string) {
    const rows = await pool.query<{ deleted_at: string | null; metadata: Record<string, unknown> }>(
      `SELECT deleted_at::text, metadata FROM project_files
        WHERE project_id = $1 AND metadata ->> 'source_path' = $2`,
      [fixture.projectId, path],
    );
    return rows.rows[0] ?? null;
  }

  async function folderRow(fixture: Fixture, name: string) {
    const rows = await pool.query<{ deleted_at: string | null }>(
      `SELECT deleted_at::text FROM project_folders WHERE project_id = $1 AND name = $2`,
      [fixture.projectId, name],
    );
    return rows.rows[0] ?? null;
  }

  test("case 1: a post-turn throw still projects the turn's writes", async () => {
    const fixture = await createFixture("writes");
    await writeFile(join(fixture.root, "index.html"), "<h1>built</h1>", "utf-8");

    await compensateAfterThrow(
      fixture,
      [{ path: "index.html", deleted: false }],
      new Error("Preferred artifact target is missing: images/logo.png"),
    );

    const row = await fileRow(fixture, "index.html");
    expect(row?.deleted_at).toBeNull();
  });

  test("case 2: a post-turn throw projects a plain rm as a tombstone", async () => {
    const fixture = await createFixture("deletions");
    await projectWrite(fixture, "index.html", "<h1>built</h1>");
    await projectWrite(fixture, "notes.md", "keep me");

    // The incident shape: a shell rm, then finalization throws.
    await rm(join(fixture.root, "index.html"));
    await compensateAfterThrow(fixture, [{ path: "index.html", deleted: true }], new Error("finalizeArtifacts failed"));

    const deleted = await fileRow(fixture, "index.html");
    expect(deleted?.deleted_at).not.toBeNull();
    expect(deleted?.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]).toBe(WORKSPACE_DELETE_AUTHORITY.workspaceScan);
    // Only the touched path moves; an untouched sibling is never swept.
    expect((await fileRow(fixture, "notes.md"))?.deleted_at).toBeNull();
  });

  test("case 3: a post-turn throw projects a created folder", async () => {
    const fixture = await createFixture("created-folders");
    await mkdir(join(fixture.root, "sections"), { recursive: true });

    await compensateAfterThrow(
      fixture,
      [{ path: "sections", deleted: false, kind: "directory" }],
      new Error("finalizeArtifacts failed"),
    );

    expect((await folderRow(fixture, "sections"))?.deleted_at).toBeNull();
  });

  test("case 4: a post-turn throw tombstones a removed folder", async () => {
    const fixture = await createFixture("removed-folders");
    await mkdir(join(fixture.root, "drafts"), { recursive: true });
    await persistUnfinalizedTurnWorkspaceMutations(
      pool,
      projectEventBus(),
      compensationInput(fixture, [{ path: "drafts", deleted: false, kind: "directory" }]),
      realSyncWith(fixture),
    );
    expect((await folderRow(fixture, "drafts"))?.deleted_at).toBeNull();

    await rmdir(join(fixture.root, "drafts"));
    await compensateAfterThrow(
      fixture,
      [{ path: "drafts", deleted: true, kind: "directory" }],
      new Error("finalizeArtifacts failed"),
    );

    expect((await folderRow(fixture, "drafts"))?.deleted_at).not.toBeNull();
  });

  test("case 5: an unowned deletion is still restored, never tombstoned", async () => {
    const fixture = await createFixture("unowned");
    const bytes = Buffer.from("user upload", "utf-8");
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const fileId = randomUUID();
    const versionId = randomUUID();
    const storagePath = `projects/${fixture.projectId}/upload.txt`;
    fixture.blobs.set(storagePath, new Uint8Array(bytes));

    // No workspace source_kind: this row belongs to the user, not to sync.
    await pool.query(
      `INSERT INTO project_files
         (id, project_id, name, kind, mime_type, uploaded_by, upload_status, storage_path, size_bytes, metadata)
       VALUES ($1, $2, 'upload.txt', 'file', 'text/plain', $3, 'active', $4, $5, $6::jsonb)`,
      [
        fileId,
        fixture.projectId,
        fixture.userId,
        storagePath,
        bytes.byteLength,
        JSON.stringify({ source_path: "upload.txt" }),
      ],
    );
    await pool.query(
      `INSERT INTO project_file_versions (id, file_id, version_number, storage_path, size_bytes, checksum_sha256)
       VALUES ($1, $2, 1, $3, $4, $5)`,
      [versionId, fileId, storagePath, bytes.byteLength, checksum],
    );
    await pool.query(`UPDATE project_files SET current_version_id = $2 WHERE id = $1`, [fileId, versionId]);

    await writeFile(join(fixture.root, "upload.txt"), bytes);
    await rm(join(fixture.root, "upload.txt"));

    await compensateAfterThrow(fixture, [{ path: "upload.txt", deleted: true }], new Error("finalizeArtifacts failed"));

    // Widening compensation to deletions must not widen it past the guard that
    // reverts an agent rm on a file the workspace does not own.
    expect((await fileRow(fixture, "upload.txt"))?.deleted_at).toBeNull();
    expect(await readFile(join(fixture.root, "upload.txt"), "utf-8")).toBe("user upload");
  });

  test("case 6: compensation writes no checkpoint and publishes no site", async () => {
    const fixture = await createFixture("no-checkpoint");
    await writeFile(join(fixture.root, "index.html"), "<h1>a whole site</h1>", "utf-8");
    await mkdir(join(fixture.root, "assets"), { recursive: true });

    await compensateAfterThrow(
      fixture,
      [
        { path: "index.html", deleted: false },
        { path: "assets", deleted: false, kind: "directory" },
      ],
      new Error("finalizeArtifacts failed"),
    );

    const checkpoints = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM checkpoints WHERE task_id = $1`,
      [fixture.taskId],
    );
    expect(checkpoints.rows[0]?.count).toBe("0");
    const sites = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM sites WHERE project_id = $1`,
      [fixture.projectId],
    );
    expect(sites.rows[0]?.count).toBe("0");
    // The projection did run — this is the no-side-effects assertion, not a
    // no-op assertion.
    expect((await fileRow(fixture, "index.html"))?.deleted_at).toBeNull();
    expect(existsSync(join(fixture.root, "index.html"))).toBe(true);
  });
});
