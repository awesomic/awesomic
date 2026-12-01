import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { resolveProjectWorkspacePath, resolveTaskWorkspacePath } from "@/agent/workspace.ts";
import {
  WORKSPACE_DELETE_AUTHORITY,
  WORKSPACE_DELETE_AUTHORITY_METADATA_KEY,
} from "@/agent/workspace-deletion-contract.ts";
import {
  DEFAULT_WORKSPACE_FILE_MAX_BYTES,
  GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES,
} from "@/agent/workspace-file-limits.ts";
import {
  CanonicalProjectFileVersionConflictError,
  writeCanonicalProjectFileInTransaction,
} from "@/agent/workspace-sync.ts";
import { configureDriveWriteThrough } from "@/project-files/drive-write-through.ts";
import { projectTreeRuntimeTurnLockId, tryAcquireRuntimeTurnLock } from "@/queue/runtime-turn-lock.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import {
  type VideoExportSourceReceipt,
  writeCanonicalProjectWorkspaceFile as write,
} from "../canonical-project-workspace-write.ts";
import { configureProbedDriveWrite } from "./drive-write-probe.ts";

const available = await isDbReachable();
describe.skipIf(!available)("keep my saved timing edits and final export in the authoritative tree", () => {
  let pool: PgPool;
  const teamId = randomUUID();
  const projects: string[] = [];
  const objects = new Map<string, Uint8Array>();
  const storage: StorageDriver = {
    kind: "local",
    put: async (key, stream) => {
      objects.set(key, new Uint8Array(await new Response(stream).arrayBuffer()));
      return { etag: "synthetic" };
    },
    getStream: async (key) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error("Missing synthetic object");
      const body = new Response(Buffer.from(bytes)).body;
      if (!body) throw new Error("Missing synthetic stream");
      return body;
    },
    head: async () => null,
    delete: async () => {
      throw new Error("Unapproved object cleanup");
    },
    copy: async () => {},
  };
  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1::uuid, 'manual-video-writes', $1::text)`, [teamId]);
  });
  afterAll(async () => {
    for (const id of projects) await rm(resolveProjectWorkspacePath(id), { recursive: true, force: true });
    await pool?.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });
  async function project() {
    const id = randomUUID();
    projects.push(id);
    await pool.query(`INSERT INTO projects (id, team_id, name, slug) VALUES ($1::uuid, $2, 'Manual video', $1::text)`, [
      id,
      teamId,
    ]);
    await pool.query(
      `INSERT INTO project_workspace_rollout_state (project_id, operation_id, cohort_key, origin, state) VALUES ($1, $2, 'synthetic', 'migrated_project', 'enabled')`,
      [id, randomUUID()],
    );
    await pool.query(`UPDATE projects SET workspace_model_enabled = true WHERE id = $1`, [id]);
    return id;
  }
  const input = (
    projectId: string,
    text: string,
    expectedVersionId: string | null = null,
    path = "video/composition.json",
  ) => ({
    teamId,
    projectId,
    path,
    expectedVersionId,
    mimeType: path.endsWith("mp4") ? "video/mp4" : "application/json",
    bytes: Buffer.from(text),
  });
  async function durable(fileId: string) {
    const row = (
      await pool.query(
        `SELECT pf.current_version_id, pf.metadata, v.storage_path FROM project_files pf JOIN project_file_versions v ON v.id = pf.current_version_id WHERE pf.id = $1`,
        [fileId],
      )
    ).rows[0];
    const bytes = objects.get(row.storage_path);
    if (!bytes) throw new Error("Missing durable synthetic bytes");
    return {
      version: row.current_version_id,
      text: Buffer.from(bytes).toString(),
      metadata: row.metadata,
    };
  }
  test("on a project VM the Drive opens and refreshes while no project lock is held", async () => {
    const id = await project();
    // Another connection's KEY SHARE fails at once while the save holds the project row.
    const projectLocked = async () => {
      const probe = await pool.connect();
      try {
        await probe.query("BEGIN");
        await probe.query(`SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [id]);
        return false;
      } catch {
        return true;
      } finally {
        await probe.query("ROLLBACK").catch(() => undefined);
        probe.release();
      }
    };
    const { fake, steps } = configureProbedDriveWrite(projectLocked);
    try {
      await write(pool, input(id, '{"timing":5}'), storage);
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(fake.paths(id)).toEqual(["video", "video/composition.json"]);
    expect(steps).toEqual([
      { step: "bootstrap", locked: false },
      { step: "refresh", locked: false },
    ]);
  });
  test("on a project VM a large export streams onto the Drive before the save locks the project", async () => {
    const id = await project();
    const projectLocked = async () => {
      const probe = await pool.connect();
      try {
        await probe.query("BEGIN");
        await probe.query(`SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT`, [id]);
        return false;
      } catch {
        return true;
      } finally {
        await probe.query("ROLLBACK").catch(() => undefined);
        probe.release();
      }
    };
    const { fake } = configureProbedDriveWrite(() => false);
    const streamedUnderLock: boolean[] = [];
    const curl = fake.state.runAsApp;
    fake.state.runAsApp = async (command) => {
      streamedUnderLock.push(await projectLocked());
      return curl(command);
    };
    const large = { ...input(id, "", null, "video/export.mp4"), bytes: Buffer.alloc(9 * 1024 * 1024, 7) };
    try {
      await write(pool, large, storage);
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(streamedUnderLock).toEqual([false]);
    expect(fake.paths(id)).toEqual(["video", "video/export.mp4"]);
  });
  test("on a project VM a refused save leaves the Drive file and no staged temp", async () => {
    const id = await project();
    const { fake } = configureProbedDriveWrite(() => false);
    try {
      await write(pool, input(id, '{"timing":1}'), storage);
      await expect(write(pool, input(id, '{"timing":2}'), storage)).rejects.toBeInstanceOf(
        CanonicalProjectFileVersionConflictError,
      );
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(fake.paths(id)).toEqual(["video", "video/composition.json"]);
    expect(Buffer.from(fake.fileBytes(id, "video/composition.json") ?? []).toString()).toBe('{"timing":1}');
  });
  test("on a project VM a save after the agent's Drive edit checks the Files row, not the stale host copy", async () => {
    const id = await project();
    const { fake } = configureProbedDriveWrite(() => false);
    const hostPath = join(resolveProjectWorkspacePath(id), "video/composition.json");
    try {
      const first = await write(pool, input(id, '{"timing":1}'), storage);
      // The agent edited composition.json on the Drive; the mirror moved the Files row.
      const client = await pool.connect();
      let agent: Awaited<ReturnType<typeof writeCanonicalProjectFileInTransaction>>;
      try {
        await client.query("BEGIN");
        agent = await writeCanonicalProjectFileInTransaction(
          client,
          { ...input(id, '{"timing":2}'), expectedVersionId: first.versionId },
          storage,
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      // The host folder only ever held an older cache copy.
      await mkdir(join(resolveProjectWorkspacePath(id), "video"), { recursive: true });
      await writeFile(hostPath, '{"timing":0}');
      await expect(write(pool, input(id, '{"timing":9}', first.versionId), storage)).rejects.toBeInstanceOf(
        CanonicalProjectFileVersionConflictError,
      );
      const saved = await write(pool, input(id, '{"timing":3}', agent.versionId), storage);
      expect((await durable(saved.fileId)).text).toBe('{"timing":3}');
    } finally {
      configureDriveWriteThrough(null);
    }
    expect(await readFile(hostPath, "utf8")).toBe('{"timing":0}');
    expect(fake.paths(id)).toContain("video/composition.json");
  });
  test("first save is atomic absence and a stale replacement preserves both trees", async () => {
    const id = await project();
    const first = await write(pool, input(id, '{"timing":3}'), storage);
    await expect(write(pool, input(id, '{"timing":7}'), storage)).rejects.toBeInstanceOf(
      CanonicalProjectFileVersionConflictError,
    );
    await expect(write(pool, input(id, '{"timing":7}', randomUUID()), storage)).rejects.toBeInstanceOf(
      CanonicalProjectFileVersionConflictError,
    );
    const second = await write(pool, input(id, '{"timing":4}', first.versionId), storage);
    expect(second.fileId).toBe(first.fileId);
    expect((await durable(first.fileId)).text).toBe('{"timing":4}');
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe(
      '{"timing":4}',
    );
  });
  test("three video layers save byte-for-byte to Files and the canonical tree", async () => {
    const id = await project();
    const content = JSON.stringify({
      schema_version: 1,
      composition: {
        tracks: [3, 2, 1].map((layer) => ({
          id: `track-${layer}`,
          items: [`clip-${layer}`],
          hidden: false,
          muted: false,
        })),
        items: Object.fromEntries(
          [3, 2, 1].map((layer) => [
            `clip-${layer}`,
            { type: "video", assetId: `asset-${layer}`, from: layer * 15, durationInFrames: 120 },
          ]),
        ),
        assets: {},
      },
    });
    const saved = await write(pool, input(id, content), storage);
    expect((await durable(saved.fileId)).text).toBe(content);
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe(content);
  });
  test("a pending final file cannot be replaced under an apparently matching version", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old final", null, "video/renders/final.mp4"), storage);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`SELECT set_config('somic.workspace_sync_projection', 'on', true)`);
      await client.query(`UPDATE project_files SET upload_status = 'pending' WHERE id = $1`, [old.fileId]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    await expect(
      write(pool, input(id, "new final", old.versionId, "video/renders/final.mp4"), storage),
    ).rejects.toBeInstanceOf(CanonicalProjectFileVersionConflictError);
    expect((await durable(old.fileId)).text).toBe("old final");
  });
  test("sibling project lease rejects save before bytes or Files change", async () => {
    const id = await project();
    const lock = await tryAcquireRuntimeTurnLock({
      connect: () => pool.connect(),
      serverId: projectTreeRuntimeTurnLockId(id),
    });
    if (lock.status !== "acquired") throw new Error("Synthetic lock unavailable");
    try {
      await expect(write(pool, input(id, "candidate"), storage)).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_WRITE_BUSY",
      });
    } finally {
      await lock.lease.release();
    }
    expect((await pool.query(`SELECT id FROM project_files WHERE project_id = $1`, [id])).rows).toHaveLength(0);
  });
  test("two first saves have one winner and never silently overwrite", async () => {
    const id = await project();
    const results = await Promise.allSettled([
      write(pool, input(id, "first"), storage),
      write(pool, input(id, "second"), storage),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const winner = results.find((result) => result.status === "fulfilled");
    if (winner?.status !== "fulfilled") throw new Error("No first save");
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe(
      (await durable(winner.value.fileId)).text,
    );
  });
  test("divergent workspace bytes survive a manual save", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old"), storage);
    const path = join(resolveProjectWorkspacePath(id), "video/composition.json");
    await writeFile(path, "unsaved chat bytes");
    await expect(write(pool, input(id, "candidate", old.versionId), storage)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_WRITE_DIVERGED",
    });
    expect(await readFile(path, "utf8")).toBe("unsaved chat bytes");
    expect((await durable(old.fileId)).text).toBe("old");
  });
  for (const kind of ["symlink", "hardlink"] as const)
    test(`${kind} leaf is preserved without modifying its target`, async () => {
      const id = await project();
      const root = resolveProjectWorkspacePath(id);
      await mkdir(join(root, "video"), { recursive: true });
      const target = join(root, "private-original");
      await writeFile(target, "keep me");
      if (kind === "symlink") await symlink(target, join(root, "video/composition.json"));
      else await link(target, join(root, "video/composition.json"));
      await expect(write(pool, input(id, "candidate"), storage)).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_WRITE_DIVERGED",
      });
      expect(await readFile(target, "utf8")).toBe("keep me");
    });
  test("failed storage projection restores only the exact candidate", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old"), storage);
    await expect(
      write(pool, input(id, "candidate", old.versionId), {
        ...storage,
        put: async () => {
          throw new Error("storage unavailable");
        },
      }),
    ).rejects.toThrow("storage unavailable");
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe("old");
    expect((await durable(old.fileId)).text).toBe("old");
  });
  test("intervening replacement defeats rollback and is honestly partial", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old"), storage);
    const path = join(resolveProjectWorkspacePath(id), "video/composition.json");
    await expect(
      write(pool, input(id, "candidate", old.versionId), {
        ...storage,
        put: async () => {
          await writeFile(path, "new intervening bytes");
          throw new Error("storage failed");
        },
      }),
    ).rejects.toMatchObject({ code: "PROJECT_WORKSPACE_WRITE_PARTIAL_COMMIT" });
    expect(await readFile(path, "utf8")).toBe("new intervening bytes");
    expect((await durable(old.fileId)).text).toBe("old");
  });
  test("parent replacement cannot redirect publication or its rollback", async () => {
    const id = await project();
    const root = resolveProjectWorkspacePath(id);
    const old = await write(pool, input(id, "old"), storage);
    await expect(
      write(pool, input(id, "candidate", old.versionId), {
        ...storage,
        put: async (key, stream, options) => {
          await rename(join(root, "video"), join(root, "retained-video"));
          await mkdir(join(root, "video"));
          await writeFile(join(root, "video/composition.json"), "replacement tree");
          return storage.put(key, stream, options);
        },
      }),
    ).rejects.toThrow();
    expect(await readFile(join(root, "video/composition.json"), "utf8")).toBe("replacement tree");
    expect(await readFile(join(root, "retained-video/composition.json"), "utf8")).toBe("old");
    expect((await durable(old.fileId)).text).toBe("old");
  });
  test("unknown successful COMMIT retains both committed bytes and version", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old"), storage);
    const uncertainPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql: string, params?: unknown[]) => {
            const result = await client.query(sql, params);
            if (sql === "COMMIT") throw new Error("connection lost after COMMIT");
            return result;
          },
          release: (destroy?: boolean) => client.release(destroy),
        };
      },
    } as unknown as PgPool;
    await expect(write(uncertainPool, input(id, "committed", old.versionId), storage)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_WRITE_PARTIAL_COMMIT",
    });
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe("committed");
    expect((await durable(old.fileId)).text).toBe("committed");
  });
  test("COMMIT not sent leaves detectable divergence and never claims automatic recovery", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old"), storage);
    const uncertainPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql: string, params?: unknown[]) => {
            if (sql === "COMMIT") throw new Error("connection lost before COMMIT");
            return client.query(sql, params);
          },
          release: (destroy?: boolean) => client.release(destroy),
        };
      },
    } as unknown as PgPool;
    await expect(write(uncertainPool, input(id, "uncertain", old.versionId), storage)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_WRITE_PARTIAL_COMMIT",
    });
    expect((await durable(old.fileId)).text).toBe("old");
    await expect(write(pool, input(id, "retry", old.versionId), storage)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_WRITE_DIVERGED",
    });
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe("uncertain");
  });
  test("quiesced rollout refuses manual publication without materializing a tree", async () => {
    const id = await project();
    await pool.query(`UPDATE project_workspace_rollout_state SET state = 'quiesced' WHERE project_id = $1`, [id]);
    await expect(write(pool, input(id, "candidate"), storage)).rejects.toThrow("authority is inconsistent");
    expect((await pool.query(`SELECT id FROM project_files WHERE project_id = $1`, [id])).rows).toHaveLength(0);
  });
  test("persisted task roots cannot acquire manual authority regardless of parked session status", async () => {
    const id = await project();
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO tasks (id, title, team_id, project_id) VALUES ($1, 'Synthetic edit', $2, $3)`, [
      taskId,
      teamId,
      id,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'running', $3)`,
      [sessionId, taskId, resolveProjectWorkspacePath(id)],
    );
    for (const status of ["running", "queued", "compacting"]) {
      await pool.query(`UPDATE agent_sessions SET status = $2 WHERE id = $1`, [sessionId, status]);
      await expect(write(pool, input(id, "candidate"), storage)).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_WRITE_BUSY",
      });
    }
    for (const status of ["awaiting_user", "idle", "archived"]) {
      await pool.query(`UPDATE agent_sessions SET status = $2 WHERE id = $1`, [sessionId, status]);
      const prior = (await pool.query(`SELECT current_version_id FROM project_files WHERE project_id = $1`, [id]))
        .rows[0];
      expect((await write(pool, input(id, status, prior?.current_version_id ?? null), storage)).versionId).toBeTruthy();
    }
    await pool.query(`UPDATE agent_sessions SET status = 'idle', cwd_path = $2 WHERE id = $1`, [
      sessionId,
      resolveTaskWorkspacePath(taskId),
    ]);
    await expect(write(pool, input(id, "candidate"), storage)).rejects.toMatchObject({
      code: "PROJECT_WORKSPACE_WRITE_UNAVAILABLE",
    });
    await pool.query(`UPDATE agent_sessions SET cwd_path = $2 WHERE id = $1`, [
      sessionId,
      resolveProjectWorkspacePath(id),
    ]);
    await pool.query(`UPDATE agent_sessions SET status = 'archived' WHERE id = $1`, [sessionId]);
    const prior = (await pool.query(`SELECT current_version_id FROM project_files WHERE project_id = $1`, [id]))
      .rows[0];
    expect((await write(pool, input(id, "candidate", prior.current_version_id), storage)).versionId).toBeTruthy();
  });
  for (const path of ["video/composition.json", "video/renders/final.mp4"])
    test(`recreates workspace-scan-deleted ${path} only with expected absence`, async () => {
      const id = await project();
      const old = await write(pool, input(id, "old content", null, path), storage);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('somic.workspace_sync_projection', 'on', true)`);
        await client.query(
          `UPDATE project_files SET deleted_at = NOW(), metadata = metadata || $2::jsonb WHERE id = $1`,
          [
            old.fileId,
            JSON.stringify({ [WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]: WORKSPACE_DELETE_AUTHORITY.workspaceScan }),
          ],
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      await rm(join(resolveProjectWorkspacePath(id), path));
      await expect(write(pool, input(id, "new content", old.versionId, path), storage)).rejects.toBeInstanceOf(
        CanonicalProjectFileVersionConflictError,
      );
      // A new untracked leaf must not inherit the deleted version's overwrite authority.
      await writeFile(join(resolveProjectWorkspacePath(id), path), "old content");
      await expect(write(pool, input(id, "new content", null, path), storage)).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_WRITE_DIVERGED",
      });
      await rm(join(resolveProjectWorkspacePath(id), path));
      const recreated = await write(pool, input(id, "new content", null, path), storage);
      expect(recreated.fileId).toBe(old.fileId);
      expect(recreated.versionId).not.toBe(old.versionId);
      expect((await durable(old.fileId)).text).toBe("new content");
      const row = (await pool.query(`SELECT deleted_at, metadata FROM project_files WHERE id = $1`, [old.fileId]))
        .rows[0];
      expect(row.deleted_at).toBeNull();
      expect(row.metadata[WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]).toBeUndefined();
      expect(await readFile(join(resolveProjectWorkspacePath(id), path), "utf8")).toBe("new content");
    });
  for (const authority of [WORKSPACE_DELETE_AUTHORITY.user, null])
    test(`preserves deleted-file authority ${authority ?? "unknown"}`, async () => {
      const id = await project();
      const old = await write(pool, input(id, "user removed this"), storage);
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('somic.workspace_sync_projection', 'on', true)`);
        await client.query(
          `UPDATE project_files SET deleted_at = NOW(), metadata = metadata || $2::jsonb WHERE id = $1`,
          [old.fileId, JSON.stringify({ [WORKSPACE_DELETE_AUTHORITY_METADATA_KEY]: authority })],
        );
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      await rm(join(resolveProjectWorkspacePath(id), "video/composition.json"));
      for (const expected of [null, old.versionId])
        await expect(write(pool, input(id, "must not revive", expected), storage)).rejects.toBeInstanceOf(
          CanonicalProjectFileVersionConflictError,
        );
      expect(
        (await pool.query(`SELECT deleted_at FROM project_files WHERE id = $1`, [old.fileId])).rows[0].deleted_at,
      ).not.toBeNull();
      expect((await durable(old.fileId)).text).toBe("user removed this");
    });
  test("shrinks a durable baseline above the incoming cap and restores it on failed publication", async () => {
    const id = await project();
    const content = "x".repeat(DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1);
    const candidate = input(id, content);
    const client = await pool.connect();
    let old: Awaited<ReturnType<typeof writeCanonicalProjectFileInTransaction>>;
    try {
      await client.query("BEGIN");
      old = await writeCanonicalProjectFileInTransaction(
        client,
        { ...candidate, expectedVersionId: undefined },
        storage,
      );
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    const path = join(resolveProjectWorkspacePath(id), "video/composition.json");
    await mkdir(join(resolveProjectWorkspacePath(id), "video"), { recursive: true });
    await writeFile(path, content);
    await expect(
      write(pool, input(id, "small", old.versionId), {
        ...storage,
        put: async () => {
          throw new Error("storage failed");
        },
      }),
    ).rejects.toThrow("storage failed");
    expect(await readFile(path, "utf8")).toBe(content);
    const saved = await write(pool, input(id, "small", old.versionId), storage);
    expect((await durable(saved.fileId)).text).toBe("small");
    expect(await readFile(path, "utf8")).toBe("small");
  });
  test("an oversized baseline beyond the absolute safe bound is reported explicitly and preserved", async () => {
    const id = await project();
    const old = await write(pool, input(id, "old"), storage);
    const path = join(resolveProjectWorkspacePath(id), "video/composition.json");
    await truncate(path, GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES + 1);
    await pool.query(`UPDATE project_file_versions SET size_bytes = $2 WHERE id = $1`, [
      old.versionId,
      GENERATED_VIDEO_MAX_WORKSPACE_FILE_BYTES + 1,
    ]);
    await expect(write(pool, input(id, "small", old.versionId), storage)).rejects.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
      statusCode: 413,
    });
    expect((await durable(old.fileId)).text).toBe("old");
  });
  test("parked sessions still fence unleased write claims during publication and release after rollback", async () => {
    const id = await project();
    const old = await write(pool, input(id, "original"), storage);
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO tasks (id, title, team_id, project_id) VALUES ($1, 'Parked edit', $2, $3)`, [
      taskId,
      teamId,
      id,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'awaiting_user', $3)`,
      [sessionId, taskId, resolveProjectWorkspacePath(id)],
    );
    const lease = await tryAcquireRuntimeTurnLock({
      connect: () => pool.connect(),
      serverId: projectTreeRuntimeTurnLockId(id),
    });
    if (lease.status !== "acquired") throw new Error("Synthetic lock unavailable");
    try {
      await expect(write(pool, input(id, "candidate", old.versionId), storage)).rejects.toMatchObject({
        code: "PROJECT_WORKSPACE_WRITE_BUSY",
      });
    } finally {
      await lease.lease.release();
    }
    const contender = await pool.connect();
    let blocked = false;
    try {
      await expect(
        write(pool, input(id, "candidate", old.versionId), {
          ...storage,
          put: async () => {
            await contender.query("BEGIN");
            try {
              await contender.query("SET LOCAL lock_timeout = '40ms'");
              await contender.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [sessionId]);
            } catch (error) {
              blocked = (error as { code?: string }).code === "55P03";
            } finally {
              await contender.query("ROLLBACK");
            }
            throw new Error("storage unavailable");
          },
        }),
      ).rejects.toThrow("storage unavailable");
      expect(blocked).toBe(true);
      expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe("original");
      expect((await durable(old.fileId)).text).toBe("original");
      await contender.query("BEGIN");
      await contender.query("SET LOCAL lock_timeout = '40ms'");
      await contender.query(`UPDATE agent_sessions SET status = 'idle' WHERE id = $1`, [sessionId]);
      await contender.query("COMMIT");
      expect((await write(pool, input(id, "saved after rollback", old.versionId), storage)).versionId).toBeTruthy();
    } finally {
      contender.release();
    }
  });
  test("inverted session-API lock order fails before manual mutation and then safely proceeds", async () => {
    const id = await project();
    const old = await write(pool, input(id, "original"), storage);
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO tasks (id, title, team_id, project_id) VALUES ($1, 'Lock order', $2, $3)`, [
      taskId,
      teamId,
      id,
    ]);
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, status, cwd_path) VALUES ($1, $2, 'cursor', 'idle', $3)`,
      [sessionId, taskId, resolveProjectWorkspacePath(id)],
    );
    const contender = await pool.connect();
    const projectLocked = Promise.withResolvers<void>();
    const observedPool = {
      connect: async () => {
        const client = await pool.connect();
        return {
          query: async (sql: string, params?: unknown[]) => {
            const result = await client.query(sql, params);
            if (sql.includes("SELECT team_id, workspace_model_enabled FROM projects")) projectLocked.resolve();
            return result;
          },
          release: (destroy?: boolean) => client.release(destroy),
        };
      },
    } as unknown as PgPool;
    await contender.query("BEGIN");
    await contender.query(`SELECT id FROM agent_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
    const saving = write(observedPool, input(id, "saved", old.versionId), storage);
    try {
      await Promise.race([
        projectLocked.promise,
        saving.then(() => {
          throw new Error("Missing project lock observation");
        }),
      ]);
      expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe("original");
      expect((await durable(old.fileId)).text).toBe("original");
      // The expected timeout aborts the contender transaction and releases its
      // session lock, so the saving writer may finish as soon as it is observed.
      await contender.query("SET LOCAL lock_timeout = '40ms'");
      await expect(contender.query(`SELECT id FROM projects WHERE id = $1 FOR KEY SHARE`, [id])).rejects.toMatchObject({
        code: "55P03",
      });
    } finally {
      await contender.query("ROLLBACK");
      contender.release();
      await saving;
    }
    expect((await durable(old.fileId)).text).toBe("saved");
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/composition.json"), "utf8")).toBe("saved");
  });
  test("export validates complete sources and current final version in one publication", async () => {
    const id = await project();
    const asset = await write(pool, input(id, "source shot", null, "video/assets/shot.mp4"), storage);
    const doc = JSON.stringify({
      schema_version: 1,
      composition: {
        tracks: [{ items: ["shot"] }],
        items: { shot: { assetId: "local-asset" } },
        assets: { "local-asset": { remoteUrl: `/api/files/${asset.fileId}/stream?video_version=${asset.versionId}` } },
      },
    });
    const composition = await write(pool, input(id, doc), storage);
    const receipt: VideoExportSourceReceipt = {
      composition_version_id: composition.versionId,
      assets: [{ file_id: asset.fileId, version_id: asset.versionId }],
      expected_version_id: null,
    };
    const output = { ...input(id, "rendered frames", null, "video/renders/final.mp4"), sourceReceipt: receipt };
    await expect(write(pool, { ...output, sourceReceipt: { ...receipt, assets: [] } }, storage)).rejects.toMatchObject({
      code: "VIDEO_EXPORT_SOURCE_UNSUPPORTED",
    });
    // Attempt an independent SQL mutation while publication is holding source
    // locks. Its bounded lock timeout proves the source cannot change mid-commit.
    const contender = await pool.connect();
    let blockedSource = false;
    const final = await write(pool, output, {
      ...storage,
      put: async (key, stream, options) => {
        await contender.query("BEGIN");
        try {
          await contender.query("SET LOCAL lock_timeout = '40ms'");
          await contender.query(`SELECT id FROM project_files WHERE id = $1 FOR UPDATE`, [asset.fileId]);
        } catch (error) {
          blockedSource = (error as { code?: string }).code === "55P03";
        } finally {
          await contender.query("ROLLBACK");
        }
        return storage.put(key, stream, options);
      },
    }).finally(() => contender.release());
    expect(blockedSource).toBe(true);
    expect((await durable(final.fileId)).metadata.source_receipt).toBe(
      JSON.stringify({ composition_version_id: receipt.composition_version_id, assets: receipt.assets }),
    );
    await expect(write(pool, output, storage)).rejects.toBeInstanceOf(CanonicalProjectFileVersionConflictError);
    await write(pool, input(id, "changed source", asset.versionId, "video/assets/shot.mp4"), storage);
    await expect(
      write(
        pool,
        {
          ...output,
          expectedVersionId: final.versionId,
          sourceReceipt: { ...receipt, expected_version_id: final.versionId },
        },
        storage,
      ),
    ).rejects.toBeInstanceOf(CanonicalProjectFileVersionConflictError);
    expect((await durable(final.fileId)).text).toBe("rendered frames");
    expect(await readFile(join(resolveProjectWorkspacePath(id), "video/renders/final.mp4"), "utf8")).toBe(
      "rendered frames",
    );
  });
});
