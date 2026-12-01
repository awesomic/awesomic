/**
 * Round-trip regression for the prod incident where agent file management and
 * the canonical project tree disagreed (two tasks):
 *
 *   - a moved folder must survive the next complete workspace scan instead of
 *     being reverted (old path resurrected, new path tombstoned),
 *   - a deleted file's bytes must be removed from the workspace by sync itself
 *     (no `rm -rf` fallback),
 *   - an emptied folder must be deletable,
 *   - and after each step the Files panel (live rows) must match the
 *     canonical workspace tree.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getTestPool, isDbReachable, teardownPool } from "@/__tests__/setup.ts";
import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  commitProjectFileDeleteForAgent,
  createProjectFolderForAgent,
  deleteProjectFolderForAgent,
  listProjectTreeForAgent,
  moveProjectFolderForAgent,
  prepareProjectFileDeleteForAgent,
} from "../agent-project-file-organize.ts";
import type { ProjectFileSyncScope } from "../agent-project-file-sync.ts";
import {
  moveProjectFilesWithWorkspaceMirror,
  moveProjectFolderWithWorkspaceMirror,
  renameProjectItemWithWorkspaceMirror,
} from "../move-with-mirror.ts";
import { resolveProjectFilePaths } from "../project-file-path.ts";
import { mirrorMovesInWorkspace } from "../workspace-move-mirror.ts";

const DB_AVAILABLE = await isDbReachable();
const d = DB_AVAILABLE ? describe : describe.skip;

function memoryStorage(): StorageDriver {
  const blobs = new Map<string, Uint8Array>();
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

async function walkFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true });
  const paths: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) paths.push(...(await walkFiles(root, rel)));
    else paths.push(rel);
  }
  return paths.sort();
}

d("agent organize vs workspace sync (real postgres)", () => {
  let pool: Awaited<ReturnType<typeof getTestPool>>;
  const storage = memoryStorage();
  const teamId = randomUUID();
  const userId = randomUUID();
  const projectId = randomUUID();
  const taskId = randomUUID();
  let root: string;
  let scope: ProjectFileSyncScope;

  async function runCompleteScan() {
    return syncWorkspaceToProjectFiles(pool, {
      taskId,
      cwdPath: root,
      sourceKind: "agent_write",
      storage,
    });
  }

  /** The Files panel (live rows) resolved to canonical paths. */
  async function panelPaths(): Promise<string[]> {
    const tree = await listProjectTreeForAgent(pool, scope);
    const rows = await pool.query<{ id: string; name: string; parent_folder_id: string | null; metadata: unknown }>(
      `SELECT id::text, name, parent_folder_id::text, metadata FROM project_files
        WHERE project_id = $1 AND deleted_at IS NULL AND upload_status = 'active'`,
      [projectId],
    );
    expect(rows.rows.map((r) => r.id).sort()).toEqual(tree.files.map((f) => f.id).sort());
    const resolved = await resolveProjectFilePaths(pool, projectId, rows.rows);
    return [...resolved.values()].sort();
  }

  beforeAll(async () => {
    pool = await getTestPool();
    const parent = await mkdtemp(join(tmpdir(), "organize-sync-"));
    root = join(parent, "projects", projectId);
    await mkdir(join(root, "slides"), { recursive: true });
    await writeFile(join(root, "slides/slide-01.html"), "<h1>one</h1>", "utf-8");
    await writeFile(join(root, "slides/slide-02.html"), "<h1>two</h1>", "utf-8");

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, $2, $2)`, [
      teamId,
      `org-sync-${taskId.slice(0, 8)}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'organize-sync', $3)`,
      [userId, `organize-sync-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by, workspace_model_enabled)
       VALUES ($1, $2, 'Organize Sync', $3, 'private', 'edit', $4, TRUE)`,
      [projectId, teamId, `org-sync-${projectId.slice(0, 8)}`, userId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by, project_id) VALUES ($1, 'Deck', $2, $3, $4)`, [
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
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await teardownPool();
  });

  test("seed scan projects the workspace into the panel", async () => {
    const result = await runCompleteScan();
    expect(result.synced).toBe(2);
    expect(await panelPaths()).toEqual(["slides/slide-01.html", "slides/slide-02.html"]);
  });

  test("a mirrored folder move survives the next complete scan", async () => {
    const tree = await listProjectTreeForAgent(pool, scope);
    const slides = tree.folders.find((f) => f.name === "slides");
    expect(slides).toBeDefined();
    if (!slides) throw new Error("slides folder missing");
    const archive = await createProjectFolderForAgent(pool, scope, { name: "archive" });

    const moved = await moveProjectFolderForAgent(pool, scope, {
      folderId: slides.id,
      destinationFolderId: archive.id,
    });
    expect(moved.movedPaths).toEqual([{ fromPath: "slides", toPath: "archive/slides" }]);
    expect(moved.restampedFiles).toBe(2);
    const mirror = await mirrorMovesInWorkspace(root, moved.movedPaths);
    expect(mirror[0]?.status).toBe("moved");

    const resync = await runCompleteScan();
    // The bug this pins: without the workspace mirror, the scan re-inserted
    // rows at slides/* and tombstoned the moved rows at archive/slides/*.
    expect(resync.deletedPaths).toEqual([]);
    expect(await panelPaths()).toEqual(["archive/slides/slide-01.html", "archive/slides/slide-02.html"]);
    expect(await walkFiles(root)).toEqual(["archive/slides/slide-01.html", "archive/slides/slide-02.html"]);
    const liveCount = await pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM project_files WHERE project_id = $1 AND deleted_at IS NULL`,
      [projectId],
    );
    expect(liveCount.rows[0]?.count).toBe("2");
  });

  test("a workspace mirror conflict reverts the durable move and the panel stays consistent", async () => {
    const tree = await listProjectTreeForAgent(pool, scope);
    const slides = tree.folders.find((f) => f.name === "slides");
    const slide01 = tree.files.find((f) => f.name === "slide-01.html");
    if (!slides || !slide01) throw new Error("expected slides folder and slide-01");
    const staging = await createProjectFolderForAgent(pool, scope, { name: "staging" });
    // Occupy both destination paths on disk so the mirror cannot land.
    await mkdir(join(root, "staging"), { recursive: true });
    await writeFile(join(root, "staging/slides"), "stray", "utf-8");
    await writeFile(join(root, "staging/slide-01.html"), "stray page", "utf-8");

    // Folder move: durable move commits, mirror conflicts, compensation reverts.
    expect(
      moveProjectFolderWithWorkspaceMirror(pool, scope, { folderId: slides.id, destinationFolderId: staging.id }, root),
    ).rejects.toThrow("folder move reverted");

    // File move: conflicted file is reverted and reported, not silently committed.
    const fileMove = await moveProjectFilesWithWorkspaceMirror(
      pool,
      scope,
      { fileIds: [slide01.id], destinationFolderId: staging.id },
      root,
    );
    expect(fileMove.moved).toEqual([]);
    expect(fileMove.skipped).toMatchObject([
      { fileId: slide01.id, reason: "workspace_conflict_reverted:destination_exists" },
    ]);

    // The reverted state survives a complete scan: nothing moved, the stray
    // disk files project in as ordinary rows, and the panel matches the disk.
    await runCompleteScan();
    expect(await panelPaths()).toEqual([
      "archive/slides/slide-01.html",
      "archive/slides/slide-02.html",
      "staging/slide-01.html",
      "staging/slides",
    ]);
    expect(await walkFiles(root)).toEqual([
      "archive/slides/slide-01.html",
      "archive/slides/slide-02.html",
      "staging/slide-01.html",
      "staging/slides",
    ]);

    // Clear the strays; the next scan tombstones their rows itself.
    await rm(join(root, "staging"), { recursive: true, force: true });
    await runCompleteScan();
    expect(await panelPaths()).toEqual(["archive/slides/slide-01.html", "archive/slides/slide-02.html"]);
    const afterCleanup = await listProjectTreeForAgent(pool, scope);
    expect(afterCleanup.folders.some((folder) => folder.id === staging.id)).toBe(false);
  });

  test("a mirrored folder rename survives the next complete scan", async () => {
    const tree = await listProjectTreeForAgent(pool, scope);
    const archive = tree.folders.find((f) => f.name === "archive");
    if (!archive) throw new Error("archive folder missing");

    const renamed = await renameProjectItemWithWorkspaceMirror(
      pool,
      scope,
      { kind: "folder", id: archive.id, name: "library" },
      root,
    );
    expect(renamed.movedPaths).toEqual([{ fromPath: "archive", toPath: "library" }]);
    expect(renamed.workspaceMirror?.[0]?.status).toBe("moved");

    const resync = await runCompleteScan();
    expect(resync.deletedPaths).toEqual([]);
    expect(await panelPaths()).toEqual(["library/slides/slide-01.html", "library/slides/slide-02.html"]);
    expect(await walkFiles(root)).toEqual(["library/slides/slide-01.html", "library/slides/slide-02.html"]);

    // Rename back so the later delete-flow assertions keep their fixture names.
    const restored = await renameProjectItemWithWorkspaceMirror(
      pool,
      scope,
      { kind: "folder", id: archive.id, name: "archive" },
      root,
    );
    expect(restored.workspaceMirror?.[0]?.status).toBe("moved");
    await runCompleteScan();
  });

  test("concurrent reciprocal folder moves cannot commit a cycle", async () => {
    const x = await createProjectFolderForAgent(pool, scope, { name: "swap-x" });
    const y = await createProjectFolderForAgent(pool, scope, { name: "swap-y" });

    const outcomes = await Promise.allSettled([
      moveProjectFolderForAgent(pool, scope, { folderId: x.id, destinationFolderId: y.id }),
      moveProjectFolderForAgent(pool, scope, { folderId: y.id, destinationFolderId: x.id }),
    ]);
    // The per-project move lock serializes them: exactly one wins, the other
    // re-validates against the committed tree and rejects the cycle.
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);

    const rows = await pool.query<{ id: string; parent_folder_id: string | null }>(
      `SELECT id::text, parent_folder_id::text FROM project_folders
        WHERE project_id = $1 AND id = ANY($2::uuid[])`,
      [projectId, [x.id, y.id]],
    );
    const parents = new Map(rows.rows.map((row) => [row.id, row.parent_folder_id]));
    const cycle = parents.get(x.id) === y.id && parents.get(y.id) === x.id;
    expect(cycle).toBe(false);

    // Clean up so later panel assertions stay focused.
    for (const folder of [x, y]) {
      const parent = parents.get(folder.id);
      if (parent) await moveProjectFolderForAgent(pool, scope, { folderId: folder.id, destinationFolderId: null });
    }
    for (const folder of [x, y]) {
      const listed = (await listProjectTreeForAgent(pool, scope)).folders.find((f) => f.id === folder.id);
      if (!listed) throw new Error(`folder ${folder.name} not listed`);
      await deleteProjectFolderForAgent(pool, scope, { folderId: folder.id, expectedFingerprint: listed.fingerprint });
    }
  });

  test("deleting a file removes its workspace bytes on the next scan, then the emptied folder deletes", async () => {
    const tree = await listProjectTreeForAgent(pool, scope);
    const slidesFolder = tree.folders.find((f) => f.name === "slides");
    if (!slidesFolder) throw new Error("slides folder missing");
    // Workspace-origin files may only be deleted through the descriptor-bound
    // sandbox flow; the plain agent commit fails closed.
    const workspaceOrigin = tree.files[0];
    if (!workspaceOrigin) throw new Error("expected a live file");
    const fingerprint = {
      fileId: workspaceOrigin.id,
      name: workspaceOrigin.name,
      sizeBytes: workspaceOrigin.sizeBytes,
      sha256: workspaceOrigin.sha256,
      currentVersion: workspaceOrigin.currentVersion,
    };
    await prepareProjectFileDeleteForAgent(pool, scope, fingerprint);
    expect(commitProjectFileDeleteForAgent(pool, scope, fingerprint)).rejects.toThrow(
      "descriptor-bound project-files client",
    );
    // Tombstone both rows the way a committed user/agent delete lands them
    // (deleted_at + user delete authority), leaving the workspace bytes behind
    // — the exact prod state "marked deleted but still present on disk".
    await pool.query(
      `UPDATE project_files
          SET deleted_at = NOW(),
              metadata = metadata || jsonb_build_object('workspace_delete_authority', 'user')
        WHERE project_id = $1 AND deleted_at IS NULL`,
      [projectId],
    );
    expect(await panelPaths()).toEqual([]);

    // The workspace still has the bytes; the authoritative tombstone makes the
    // next scan delete them instead of resurrecting rows — no rm -rf needed.
    await runCompleteScan();
    expect(existsSync(join(root, "archive/slides/slide-01.html"))).toBe(false);
    expect(existsSync(join(root, "archive/slides/slide-02.html"))).toBe(false);
    expect(await panelPaths()).toEqual([]);

    // Prod symptom: this threw "folder is not empty" forever because the
    // emptiness check counted the tombstones.
    const emptied = (await listProjectTreeForAgent(pool, scope)).folders.find((f) => f.id === slidesFolder.id);
    if (!emptied) throw new Error("slides folder missing after the file deletes");
    await deleteProjectFolderForAgent(pool, scope, {
      folderId: slidesFolder.id,
      expectedFingerprint: emptied.fingerprint,
    });
    const after = await listProjectTreeForAgent(pool, scope);
    expect(after.folders.map((f) => f.name)).toEqual(["archive"]);
  });
});
