import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { type FileHandle, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PgPool } from "@/db/pool.ts";
import { DEFAULT_WORKSPACE_FILE_MAX_BYTES } from "../workspace-file-limits.ts";
import {
  createWorkspaceSeedFileExclusive,
  inspectWorkspaceSeedTarget,
  prepareWorkspaceHostSeeds,
  WORKSPACE_SEED_SYNC_REASON,
  workspaceSeedSha256,
} from "../workspace-seed-file.ts";
import { WORKSPACE_SEED_STATE_PROVIDER_OPTION, type WorkspaceSeedState } from "../workspace-seed-state.ts";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const SESSION_ID = "22222222-2222-4222-8222-222222222222";
const BRIEF_SEED = {
  path: "brief.md",
  content: "trusted brief",
  source: "task.brief",
  mimeType: "text/markdown",
} as const;

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "workspace-seed-file-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("workspace seed file", () => {
  test("pins sync provenance reason values", () => {
    expect(WORKSPACE_SEED_SYNC_REASON).toEqual({
      LEGACY_UNKNOWN: "legacy_unknown",
      OWNERSHIP_RELINQUISHED: "ownership_relinquished",
    });
    expect(DEFAULT_WORKSPACE_FILE_MAX_BYTES).toBe(20 * 1024 * 1024);
  });

  test("creates one confined direct-child file exclusively and fsyncs before success", async () => {
    const result = await createWorkspaceSeedFileExclusive({
      cwdPath: root,
      path: "brief.md",
      content: "trusted brief",
    });
    expect(result).toEqual({ created: true });
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe("trusted brief");
    expect(await inspectWorkspaceSeedTarget(root, "brief.md")).toEqual({
      kind: "regular",
      sha256: workspaceSeedSha256("trusted brief"),
      size: 13,
    });
  });

  test("calls FileHandle.sync after writing and before reporting creation success", async () => {
    const events: string[] = [];
    const result = await createWorkspaceSeedFileExclusive({
      cwdPath: root,
      path: "brief.md",
      content: "trusted brief",
      openFile: async () =>
        ({
          writeFile: async () => {
            events.push("write");
          },
          sync: async () => {
            events.push("sync");
          },
          close: async () => {
            events.push("close");
          },
        }) as unknown as FileHandle,
    });

    expect(result).toEqual({ created: true });
    expect(events).toEqual(["write", "sync", "close"]);
  });

  test("never overwrites a pre-existing file", async () => {
    await writeFile(join(root, "brief.md"), "user-owned", "utf8");
    expect(
      await createWorkspaceSeedFileExclusive({
        cwdPath: root,
        path: "brief.md",
        content: "host content",
      }),
    ).toEqual({ created: false, reason: "target_present" });
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe("user-owned");
  });

  test("terminally relinquishes a pre-existing same-name seed instead of blessing it", async () => {
    await writeFile(join(root, "brief.md"), "user-owned", "utf8");
    const pool = new SeedTransitionPool();

    const prepared = await prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: root,
      seeds: [BRIEF_SEED],
    });

    expect(prepared).toEqual({ createdPaths: [], internalSeeds: [] });
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe("user-owned");
    expect(pool.state()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
  });

  test("does not follow a symlink target", async () => {
    const outside = join(root, "..", `outside-${Date.now()}.md`);
    await writeFile(outside, "outside", "utf8");
    await symlink(outside, join(root, "design.md"));
    try {
      expect(
        await createWorkspaceSeedFileExclusive({
          cwdPath: root,
          path: "design.md",
          content: "host content",
        }),
      ).toEqual({ created: false, reason: "target_present" });
      expect(await readFile(outside, "utf8")).toBe("outside");
      expect(await inspectWorkspaceSeedTarget(root, "design.md")).toEqual({ kind: "ambiguous" });
    } finally {
      await rm(outside, { force: true });
    }
  });

  test("inspects FIFOs without blocking and terminally relinquishes their path", async () => {
    const fifoPath = join(root, "brief.md");
    const mkfifo = Bun.spawn(["mkfifo", fifoPath], { stdout: "pipe", stderr: "pipe" });
    expect(await mkfifo.exited).toBe(0);
    const pool = new SeedTransitionPool();
    const timeout = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error("FIFO seed inspection blocked")), 1_000);
    });

    expect(await Promise.race([inspectWorkspaceSeedTarget(root, "brief.md"), timeout])).toEqual({
      kind: "ambiguous",
    });
    const prepared = await Promise.race([
      prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: root,
        seeds: [BRIEF_SEED],
      }),
      timeout,
    ]);
    expect(prepared).toEqual({ createdPaths: [], internalSeeds: [] });
    expect(pool.state()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
  });

  test("classifies an oversized regular seed target as ambiguous without buffering it", async () => {
    const target = join(root, "brief.md");
    await writeFile(target, "");
    await truncate(target, DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1);

    expect(await inspectWorkspaceSeedTarget(root, "brief.md")).toEqual({ kind: "ambiguous" });
  });

  test("bounds incremental reads when a regular seed target grows after stat", async () => {
    let totalRead = 0;
    const inspection = await inspectWorkspaceSeedTarget(root, "brief.md", {
      openFile: async () =>
        ({
          stat: async () => ({ isFile: () => true, size: 1 }),
          read: async (buffer: Uint8Array, offset: number, length: number) => {
            const bytesRead = Math.min(length, DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1 - totalRead);
            buffer.fill(97, offset, offset + bytesRead);
            totalRead += bytesRead;
            return { bytesRead, buffer };
          },
          close: async () => undefined,
        }) as unknown as FileHandle,
    });

    expect(inspection).toEqual({ kind: "ambiguous" });
    expect(totalRead).toBe(DEFAULT_WORKSPACE_FILE_MAX_BYTES + 1);
  });

  test("rejects nested and unrecognized paths", async () => {
    await mkdir(join(root, "nested"));
    await expect(
      createWorkspaceSeedFileExclusive({ cwdPath: root, path: "nested/brief.md" as "brief.md", content: "x" }),
    ).rejects.toThrow("recognized direct child");
    await expect(inspectWorkspaceSeedTarget(root, "../brief.md" as "brief.md")).rejects.toThrow(
      "recognized direct child",
    );
  });

  test("clears an absent pending intent and retries through promotion", async () => {
    const pool = new SeedTransitionPool({
      version: 1,
      revision: 1,
      files: {},
      pending_create: { path: "brief.md", sha256: workspaceSeedSha256(BRIEF_SEED.content) },
    });

    const prepared = await prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: root,
      seeds: [BRIEF_SEED],
    });

    expect(prepared.createdPaths).toEqual(["brief.md"]);
    expect(pool.state()).toEqual({
      version: 1,
      revision: 4,
      files: {
        "brief.md": { ownership: "host_owned", sha256: workspaceSeedSha256(BRIEF_SEED.content) },
      },
    });
  });

  test("relinquishes a present partial target after an interrupted create without overwriting it", async () => {
    await writeFile(join(root, "brief.md"), "partial", "utf8");
    const pool = new SeedTransitionPool({
      version: 1,
      revision: 1,
      files: {},
      pending_create: { path: "brief.md", sha256: workspaceSeedSha256(BRIEF_SEED.content) },
    });

    const prepared = await prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: root,
      seeds: [BRIEF_SEED],
    });

    expect(prepared.internalSeeds).toEqual([]);
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe("partial");
    expect(pool.state()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
    expect(pool.state()?.pending_create).toBeUndefined();
  });

  test("leaves durable intent for recovery when creation fails after intent persistence", async () => {
    const pool = new SeedTransitionPool();
    await expect(
      prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: root,
        seeds: [BRIEF_SEED],
        createFile: async (input) => {
          await writeFile(join(input.cwdPath, input.path), "partial", "utf8");
          throw new Error("fsync failed");
        },
      }),
    ).rejects.toThrow("fsync failed");
    expect(pool.state()?.pending_create).toEqual({
      path: "brief.md",
      sha256: workspaceSeedSha256(BRIEF_SEED.content),
    });

    await prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: root,
      seeds: [BRIEF_SEED],
    });
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe("partial");
    expect(pool.state()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
  });

  test("recovers a promotion failure by relinquishing the already-created target", async () => {
    const pool = new SeedTransitionPool();
    pool.failUpdateNumber = 2;

    await expect(
      prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: root,
        seeds: [BRIEF_SEED],
      }),
    ).rejects.toThrow("seed state write failed");
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe(BRIEF_SEED.content);
    expect(pool.state()?.pending_create).toEqual({
      path: "brief.md",
      sha256: workspaceSeedSha256(BRIEF_SEED.content),
    });

    await prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: root,
      seeds: [BRIEF_SEED],
    });
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe(BRIEF_SEED.content);
    expect(pool.state()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
  });

  test("does not touch the target when intent persistence fails", async () => {
    const pool = new SeedTransitionPool();
    pool.failNextUpdate = true;
    await expect(
      prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
        taskId: TASK_ID,
        sessionId: SESSION_ID,
        cwdPath: root,
        seeds: [BRIEF_SEED],
      }),
    ).rejects.toThrow("seed state write failed");
    expect(await inspectWorkspaceSeedTarget(root, "brief.md")).toEqual({ kind: "absent" });
  });

  test("relinquishes without overwriting when a target appears between intent and exclusive open", async () => {
    const pool = new SeedTransitionPool();
    const prepared = await prepareWorkspaceHostSeeds(pool as unknown as PgPool, {
      taskId: TASK_ID,
      sessionId: SESSION_ID,
      cwdPath: root,
      seeds: [BRIEF_SEED],
      createFile: async (input) => {
        await writeFile(join(input.cwdPath, input.path), "user won the race", "utf8");
        return createWorkspaceSeedFileExclusive(input);
      },
    });

    expect(prepared).toEqual({ createdPaths: [], internalSeeds: [] });
    expect(await readFile(join(root, "brief.md"), "utf8")).toBe("user won the race");
    expect(pool.state()?.files["brief.md"]).toEqual({ ownership: "relinquished" });
    expect(pool.state()?.pending_create).toBeUndefined();
  });
});

class SeedTransitionPool {
  private providerOptions: Record<string, unknown> = {};
  failNextUpdate = false;
  failUpdateNumber: number | null = null;
  private updateCount = 0;

  constructor(state?: WorkspaceSeedState) {
    if (state) this.providerOptions[WORKSPACE_SEED_STATE_PROVIDER_OPTION] = structuredClone(state);
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("JOIN agent_sessions AS candidate")) {
      if (String(params[0]) !== SESSION_ID) return result([] as T[]);
      return result([{ provider_options: this.providerOptions }] as T[]);
    }
    throw new Error(`Unexpected pool query: ${sql}`);
  }

  async connect() {
    return {
      query: async <T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> => {
        if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return result([] as T[]);
        if (sql.includes("SELECT id FROM tasks") && sql.includes("FOR UPDATE")) {
          return result([{ id: TASK_ID }] as T[]);
        }
        if (sql.includes("FROM agent_sessions") && sql.includes("FOR UPDATE")) {
          return result([{ id: SESSION_ID, provider_options: this.providerOptions }] as T[]);
        }
        if (sql.includes("UPDATE agent_sessions") && sql.includes("jsonb_set")) {
          this.updateCount += 1;
          if (this.failNextUpdate || this.failUpdateNumber === this.updateCount) {
            this.failNextUpdate = false;
            throw new Error("seed state write failed");
          }
          this.providerOptions[String(params[1])] = JSON.parse(String(params[2])) as unknown;
          return result([{ provider_options: this.providerOptions }] as T[]);
        }
        throw new Error(`Unexpected client query: ${sql}`);
      },
      release() {},
    };
  }

  state(): WorkspaceSeedState | undefined {
    return this.providerOptions[WORKSPACE_SEED_STATE_PROVIDER_OPTION] as WorkspaceSeedState | undefined;
  }
}

function result<T>(rows: T[]): { rows: T[]; rowCount: number } {
  return { rows, rowCount: rows.length };
}
