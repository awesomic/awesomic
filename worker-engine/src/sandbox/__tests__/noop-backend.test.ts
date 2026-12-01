// worker-engine/src/sandbox/__tests__/noop-backend.test.ts
import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  AGENT_TASK_FILESYSTEM_POLICY,
  APP_TASK_ONLY_FILESYSTEM_POLICY,
} from "../../runtime/agent-filesystem-policy.ts";
import {
  isSafeFilesystemConfinementLauncherMetadata,
  NoopSandboxBackend,
  noopCommandEnvironment,
  prepareNoopFilesystemTemporaryRoot,
} from "../backends/noop.ts";

const confinementPolicy = {
  version: AGENT_FILESYSTEM_POLICY_VERSION,
  kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  projectRoot: "/srv/somic/projects/project-a",
  contextRoot: "/srv/somic/.somic-chat-contexts/project-a/chat-a",
  temporaryRoot: "/srv/somic/.somic-turn-tmp/turn-a",
  runtimeReadExecuteRoots: ["/usr"],
  authReadRoots: [],
} as const;

describe("NoopSandboxBackend", () => {
  test("trusted policy launch prepares only the exact session temporary root", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "noop-policy-"));
    const projectId = randomUUID();
    const sessionId = randomUUID();
    const temporaryRoot = join(workspaceRoot, "artifacts", ".somic-agent-turns", sessionId);
    const policy = {
      ...confinementPolicy,
      projectRoot: join(workspaceRoot, "artifacts", "projects", projectId),
      contextRoot: join(workspaceRoot, "artifacts", ".somic-chat-contexts", projectId, "chat-a"),
    };
    try {
      await mkdir(join(workspaceRoot, "artifacts"));
      await prepareNoopFilesystemTemporaryRoot({ ...policy, temporaryRoot }, workspaceRoot);
      expect((await stat(temporaryRoot)).isDirectory()).toBe(true);
      await expect(
        prepareNoopFilesystemTemporaryRoot({ ...policy, temporaryRoot: "/tmp/caller-chosen" }, workspaceRoot),
      ).rejects.toMatchObject({ code: "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE" });
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("prepares the exact task/session temporary root for legacy policy transport", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "noop-task-policy-"));
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const temporaryRoot = join(workspaceRoot, "artifacts", ".somic-agent-turns", sessionId);
    const taskPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: AGENT_TASK_FILESYSTEM_POLICY,
      taskId,
      taskRoot: join(workspaceRoot, "artifacts", taskId),
      temporaryRoot,
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    } as const;
    try {
      await mkdir(taskPolicy.taskRoot, { recursive: true });
      await prepareNoopFilesystemTemporaryRoot(taskPolicy, workspaceRoot);
      expect((await stat(temporaryRoot)).isDirectory()).toBe(true);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("prepares the exact app temporary root for a legacy app-task policy", async () => {
    const workspaceRoot = await mkdtemp(join(tmpdir(), "noop-app-task-policy-"));
    const taskId = randomUUID();
    const sessionId = randomUUID();
    const temporaryRoot = join(workspaceRoot, "artifacts", ".somic-app-runtimes", sessionId);
    const appTaskPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: APP_TASK_ONLY_FILESYSTEM_POLICY,
      taskId,
      taskRoot: join(workspaceRoot, "artifacts", taskId),
      temporaryRoot,
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    } as const;
    try {
      await mkdir(appTaskPolicy.taskRoot, { recursive: true });
      await prepareNoopFilesystemTemporaryRoot(appTaskPolicy, workspaceRoot);
      expect((await stat(temporaryRoot)).isDirectory()).toBe(true);
    } finally {
      await rm(workspaceRoot, { recursive: true, force: true });
    }
  });

  test("confined commands receive only the caller's explicit environment", () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousVercelToken = process.env.VERCEL_TOKEN;
    process.env.DATABASE_URL = "postgresql://worker-secret";
    process.env.VERCEL_TOKEN = "worker-secret";
    try {
      const env = noopCommandEnvironment({
        filesystemPolicy: confinementPolicy,
        env: { PATH: "/usr/bin:/bin", HOME: "/srv/somic/home" },
      });
      expect(env).toEqual({ PATH: "/usr/bin:/bin", HOME: "/srv/somic/home" });
      expect(env).not.toHaveProperty("DATABASE_URL");
      expect(env).not.toHaveProperty("VERCEL_TOKEN");
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      if (previousVercelToken === undefined) delete process.env.VERCEL_TOKEN;
      else process.env.VERCEL_TOKEN = previousVercelToken;
    }
  });

  test("trusted control commands receive only the caller's explicit environment", () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const previousVercelToken = process.env.VERCEL_TOKEN;
    process.env.DATABASE_URL = "postgresql://worker-secret";
    process.env.VERCEL_TOKEN = "worker-secret";
    try {
      const env = noopCommandEnvironment({
        trustedControlPlane: "file-bridge",
        env: { PATH: "/usr/bin:/bin" },
      });
      expect(env).toEqual({ PATH: "/usr/bin:/bin" });
      expect(env).not.toHaveProperty("DATABASE_URL");
      expect(env).not.toHaveProperty("VERCEL_TOKEN");
    } finally {
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
      if (previousVercelToken === undefined) delete process.env.VERCEL_TOKEN;
      else process.env.VERCEL_TOKEN = previousVercelToken;
    }
  });

  test("launcher metadata rejects setuid and setgid bits", () => {
    const regularRootOwned = {
      isFile: () => true,
      isSymbolicLink: () => false,
      uid: 0,
      mode: 0o100755,
    };
    expect(isSafeFilesystemConfinementLauncherMetadata(regularRootOwned)).toBe(true);
    expect(isSafeFilesystemConfinementLauncherMetadata({ ...regularRootOwned, mode: 0o104755 })).toBe(false);
    expect(isSafeFilesystemConfinementLauncherMetadata({ ...regularRootOwned, mode: 0o102755 })).toBe(false);
  });

  test("writeFile then readFile roundtrip", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-t1",
      persistent: false,
      fromSnapshotId: null,
    });
    await sb.writeFile("hello.txt", Buffer.from("world"));
    expect((await sb.readFile("hello.txt"))?.toString()).toBe("world");
    await sb.destroy();
  });

  test("removeFile recursively removes only an exact app runtime temporary root", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-app-temp-cleanup",
      persistent: false,
      fromSnapshotId: null,
    });
    const appTemporaryRoot = join(
      sb.workspaceRoot,
      "artifacts",
      ".somic-app-runtimes",
      "33333333-3333-4333-8333-333333333333",
    );
    await sb.mkdir(appTemporaryRoot);
    await sb.writeFile(join(appTemporaryRoot, "cache.txt"), Buffer.from("temporary"));
    await sb.removeFile(appTemporaryRoot);
    expect(await sb.exists(appTemporaryRoot)).toBe(false);
    await sb.destroy();
  });

  test("runs recursive cleanup for a non-empty private Cursor home", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-cursor-home-cleanup",
      persistent: false,
      fromSnapshotId: null,
    });
    try {
      await sb.mkdir("cursor-home/.cursor");
      await sb.writeFile("cursor-home/.cursor/mcp.json", Buffer.from('{"mcpServers":{}}'));

      const result = await sb.runCommand("sh", ["-lc", "rm -rf -- 'cursor-home'"], {
        trustedControlPlane: "file-bridge",
      });

      expect(result.exitCode).toBe(0);
      expect(await sb.exists("cursor-home")).toBe(false);
    } finally {
      await sb.destroy();
    }
  });

  test("runCommand echoes", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-t2",
      persistent: false,
      fromSnapshotId: null,
    });
    const r = await sb.runCommand("sh", ["-c", "echo hi"], { trustedControlPlane: "file-bridge" });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe("hi");
    await sb.destroy();
  });

  test("fails closed before attached or detached spawn when filesystem authority is missing", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-missing-authority",
      persistent: false,
      fromSnapshotId: null,
    });
    try {
      await expect(sb.runCommand("sh", ["-c", "touch should-not-exist"])).rejects.toMatchObject({
        code: "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE",
      });
      await expect(sb.runCommandDetached("sh", ["-c", "touch detached-should-not-exist"])).rejects.toMatchObject({
        code: "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE",
      });
      expect(await sb.exists("should-not-exist")).toBe(false);
      expect(await sb.exists("detached-should-not-exist")).toBe(false);
    } finally {
      await sb.destroy();
    }
  });

  test("runCommandDetached: stderr is yielded with stream='stderr' tag", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-detached-stderr",
      persistent: false,
      fromSnapshotId: null,
    });
    const handle = await sb.runCommandDetached("sh", ["-c", "echo to-out; echo to-err 1>&2"], {
      trustedControlPlane: "file-bridge",
    });
    const chunks: Array<{ stream: string; data: string }> = [];
    for await (const c of handle.logs()) chunks.push(c);
    await handle.wait();
    const combined = chunks.map((c) => `${c.stream}:${c.data.trim()}`).join("|");
    expect(combined).toContain("stdout:to-out");
    expect(combined).toContain("stderr:to-err");
    await sb.destroy();
  });

  test("runCommandDetached: logs and wait honor cancellation", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-detached-abort",
      persistent: false,
      fromSnapshotId: null,
    });
    const handle = await sb.runCommandDetached("sh", ["-c", "sleep 30"], { trustedControlPlane: "file-bridge" });
    const controller = new AbortController();
    const logRead = (async () => {
      for await (const _chunk of handle.logs({ signal: controller.signal })) {
        // The sleeping command deliberately emits nothing.
      }
    })();
    const exitWait = handle.wait({ signal: controller.signal });
    const logError = logRead.catch((error) => error);
    const waitError = exitWait.catch((error) => error);

    controller.abort(new Error("turn interrupted"));

    expect(await logError).toBeInstanceOf(Error);
    expect((await logError).message).toBe("turn interrupted");
    expect(await waitError).toBeInstanceOf(Error);
    expect((await waitError).message).toBe("turn interrupted");
    await handle.kill("SIGKILL");
    await sb.destroy();
  });

  test("destroy removes the tmpdir", async () => {
    const sb = await new NoopSandboxBackend().acquire({
      name: "noop-t3",
      persistent: false,
      fromSnapshotId: null,
    });
    const root = sb.workspaceRoot;
    await sb.destroy();
    expect(await Bun.file(`${root}/probe`).exists()).toBe(false);
  });

  test("confinement fails closed before a command on non-Linux hosts", async () => {
    const sb = await new NoopSandboxBackend({ platform: "darwin" }).acquire({
      name: "noop-confinement-non-linux",
      persistent: false,
      fromSnapshotId: null,
    });
    try {
      await expect(
        sb.runCommand("/bin/sh", ["-c", "touch should-not-exist"], {
          filesystemPolicy: confinementPolicy,
        }),
      ).rejects.toMatchObject({
        code: "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE",
      });
      expect(await sb.exists("should-not-exist")).toBe(false);
    } finally {
      await sb.destroy();
    }
  });

  test("detached confinement also fails closed before spawn on non-Linux hosts", async () => {
    const sb = await new NoopSandboxBackend({ platform: "darwin" }).acquire({
      name: "noop-detached-confinement-non-linux",
      persistent: false,
      fromSnapshotId: null,
    });
    try {
      await expect(
        sb.runCommandDetached("/bin/sh", ["-c", "touch should-not-exist"], {
          filesystemPolicy: confinementPolicy,
        }),
      ).rejects.toMatchObject({
        code: "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE",
      });
      expect(await sb.exists("should-not-exist")).toBe(false);
    } finally {
      await sb.destroy();
    }
  });

  test("rejects a malformed runtime policy before checking the launcher", async () => {
    const sb = await new NoopSandboxBackend({ platform: "linux" }).acquire({
      name: "noop-invalid-confinement-policy",
      persistent: false,
      fromSnapshotId: null,
    });
    try {
      await expect(
        sb.runCommand("/bin/true", [], {
          filesystemPolicy: { ...confinementPolicy, fallbackToUnconfined: true },
        } as never),
      ).rejects.toThrow("filesystem policy fields");
    } finally {
      await sb.destroy();
    }
  });

  test("Linux confinement fails closed when the root-owned launcher is missing", async () => {
    const sb = await new NoopSandboxBackend({
      platform: "linux",
      filesystemConfinementExecutable: "/definitely-missing/somic-fs-confinement",
    }).acquire({
      name: "noop-missing-confinement-launcher",
      persistent: false,
      fromSnapshotId: null,
    });
    try {
      await expect(
        sb.runCommand("/bin/true", [], {
          filesystemPolicy: confinementPolicy,
        }),
      ).rejects.toMatchObject({
        code: "AGENT_FILESYSTEM_CONFINEMENT_UNAVAILABLE",
      });
    } finally {
      await sb.destroy();
    }
  });
});
