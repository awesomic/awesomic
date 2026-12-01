/**
 * Two Vercel chats in one project save at the same time, each from its own
 * sandbox, through the real bridge (bash + GNU find), the real Files sync and
 * the real PostgreSQL save lock on each turn's pinned lock session.
 *
 * The user-visible promises under test:
 *   - saves happen one at a time, and the later save of a file wins;
 *   - disk and the current Files version always hold the same bytes;
 *   - only the chat that saved over another chat's change names that file;
 *   - the earlier version stays in the file's history.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { syncWorkspaceToProjectFiles } from "@/agent/workspace-sync.ts";
import {
  projectTreeRuntimeTurnLockId,
  type RuntimeTurnLockClient,
  RuntimeTurnTryLockStatus,
  tryAcquireRuntimeAndProjectTurnLocks,
  vercelRuntimeTurnLockId,
} from "@/queue/runtime-turn-lock.ts";
import { LocalDiskDriver } from "@/storage/local-disk-driver.ts";
import type { DetachedCommand, SandboxHandle } from "../backend.ts";
import { pullWorkspaceFromSandbox, pushWorkspaceToSandbox } from "../file-bridge.ts";

const DB_AVAILABLE = await isDbReachable();
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** Runs every bridge command for real, like a sandbox would. */
function localSandbox(): SandboxHandle {
  return {
    name: "local",
    workspaceRoot: "/",
    isPersistent: false,
    async readFile(path) {
      return readFile(path).catch(() => null);
    },
    async writeFile(path, content) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    },
    async removeFile(path) {
      await unlink(path).catch(() => undefined);
    },
    async exists(path) {
      return access(path).then(
        () => true,
        () => false,
      );
    },
    async mkdir(path) {
      await mkdir(path, { recursive: true });
    },
    async runCommand(cmd, args, opts) {
      const child = Bun.spawn([cmd, ...args], { cwd: opts?.cwd, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    },
    async runCommandDetached(): Promise<DetachedCommand> {
      throw new Error("not used");
    },
    async stop() {},
    async destroy() {},
    async extendTimeout() {},
    getActiveCpuUsageMs() {
      return null;
    },
  };
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

async function seedProject(pool: PgPool) {
  const [teamId, userId, projectId, taskA, taskB] = [
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
    randomUUID(),
  ];
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'concurrent saves', $2)`, [
    teamId,
    `concurrent-saves-${teamId}`,
  ]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `concurrent-saves-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(
    `INSERT INTO projects (id, team_id, name, slug, visibility, default_access, created_by)
     VALUES ($1, $2, 'concurrent saves', $3, 'private', 'edit', $4)`,
    [projectId, teamId, `concurrent-saves-${projectId}`, userId],
  );
  await pool.query(
    `INSERT INTO tasks (id, title, team_id, created_by, project_id)
     VALUES ($1, 'chat A', $3, $4, $5), ($2, 'chat B', $3, $4, $5)`,
    [taskA, taskB, teamId, userId, projectId],
  );
  return { teamId, userId, projectId, taskA, taskB };
}

describe.skipIf(!DB_AVAILABLE || process.platform !== "linux")("two chats saving one project at once", () => {
  test("saves run one at a time, the later save wins, and only that chat names the overwritten file", async () => {
    const pool = await getTestPool();
    const ids = await seedProject(pool);
    const parent = await mkdtemp(join(tmpdir(), "concurrent-save-bridge-"));
    cleanup.push(parent);
    const host = join(parent, "projects", ids.projectId);
    const storage = new LocalDiskDriver({ root: join(parent, "storage") });
    await mkdir(host, { recursive: true });
    await writeFile(join(host, "a.html"), "<h1>Menu</h1>");
    await writeFile(join(host, "b.html"), "<footer></footer>");
    const sync = (taskId: string, paths: readonly string[]) =>
      syncWorkspaceToProjectFiles(pool, {
        taskId,
        sessionId: randomUUID(),
        cwdPath: host,
        sourceKind: "agent_write",
        storage,
        allowEmpty: true,
        touchedFiles: paths.map((path) => ({ path, deleted: false })),
      });
    await sync(ids.taskA, ["a.html", "b.html"]);

    const sandbox = localSandbox();
    const push = async (root: string) => {
      const pushed = await pushWorkspaceToSandbox(sandbox, host, { sandboxProjectRoot: root });
      expect(pushed.completion).toBe("completed");
      return pushed;
    };
    const sandboxA = await mkdtemp(join(tmpdir(), "concurrent-save-a-"));
    const sandboxB = await mkdtemp(join(tmpdir(), "concurrent-save-b-"));
    cleanup.push(sandboxA, sandboxB);
    const pushedA = await push(sandboxA);
    const pushedB = await push(sandboxB);
    await writeFile(join(sandboxA, "a.html"), "<h1>Spring menu is here</h1>");
    await writeFile(join(sandboxB, "a.html"), "<button>Order ahead</button>");
    await writeFile(join(sandboxB, "b.html"), "<footer>Mon–Fri 8–18</footer>");

    let inWindow = 0;
    let maxInWindow = 0;
    let markAHolding!: () => void;
    const aHolding = new Promise<void>((resolve) => {
      markAHolding = resolve;
    });
    const save = async (input: {
      taskId: string;
      root: string;
      pushed: Awaited<ReturnType<typeof push>>;
      onLocked?: () => void;
    }) => {
      const locks = await tryAcquireRuntimeAndProjectTurnLocks({
        connect: async () => (await pool.connect()) as unknown as RuntimeTurnLockClient,
        runtimeServerId: vercelRuntimeTurnLockId(input.taskId),
        projectServerId: null,
      });
      if (locks.status !== RuntimeTurnTryLockStatus.Acquired) throw new Error("runtime fence busy");
      const saveLease = await locks.lockOnSession(projectTreeRuntimeTurnLockId(ids.projectId));
      try {
        inWindow += 1;
        maxInWindow = Math.max(maxInWindow, inWindow);
        input.onLocked?.();
        await Bun.sleep(50);
        const pulled = await pullWorkspaceFromSandbox(sandbox, host, {
          sandboxProjectRoot: input.root,
          allowHostDeletions: true,
          pushDeletionBaseline: input.pushed.deletionBaseline,
          pushFailedPaths: input.pushed.failedPaths,
        });
        await sync(input.taskId, pulled.changedPaths ?? []);
        inWindow -= 1;
        return pulled;
      } finally {
        await saveLease.release();
        await locks.runtimeLease?.release();
      }
    };

    try {
      const pullA = save({ taskId: ids.taskA, root: sandboxA, pushed: pushedA, onLocked: markAHolding });
      // Chat B asks for the save lock while chat A holds it, so B settles second.
      const pullB = aHolding.then(() => save({ taskId: ids.taskB, root: sandboxB, pushed: pushedB }));
      const [pulledA, pulledB] = await Promise.all([pullA, pullB]);

      expect(maxInWindow).toBe(1);
      expect(pulledA.skipped.delete_failed ?? 0).toBe(0);
      expect(pulledB.skipped.delete_failed ?? 0).toBe(0);
      expect(await readFile(join(host, "a.html"), "utf8")).toBe("<button>Order ahead</button>");

      const files = await pool.query<{ source_path: string; storage_path: string; version_count: string }>(
        `SELECT pf.metadata ->> 'source_path' AS source_path,
                current.storage_path,
                (SELECT COUNT(*) FROM project_file_versions v WHERE v.file_id = pf.id)::text AS version_count
           FROM project_files pf
           JOIN project_file_versions current ON current.id = pf.current_version_id
          WHERE pf.project_id = $1 AND pf.deleted_at IS NULL
          ORDER BY 1`,
        [ids.projectId],
      );
      expect(files.rows.map((row) => [row.source_path, row.version_count])).toEqual([
        ["a.html", "3"],
        ["b.html", "2"],
      ]);
      for (const row of files.rows) {
        const stored = new Uint8Array(await new Response(await storage.getStream(row.storage_path)).arrayBuffer());
        expect(sha256(stored)).toBe(sha256(await readFile(join(host, row.source_path))));
      }
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [[ids.taskA, ids.taskB]]);
      await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.projectId]);
      await pool.query(`DELETE FROM users WHERE id = $1`, [ids.userId]);
      await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.teamId]);
    }
  });
});
