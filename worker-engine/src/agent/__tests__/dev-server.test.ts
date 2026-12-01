import { describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  type AgentFilesystemPolicy,
  APP_PROJECT_ONLY_FILESYSTEM_POLICY,
} from "@/runtime/agent-filesystem-policy.ts";
import { projectVmName } from "@/sandbox/project-vm-name.ts";
import {
  AGENT_DEV_SERVER_CWD_BUSY_CODE,
  AGENT_DEV_SERVER_SESSION_DRAINING_CODE,
  AgentDevServerManager,
  AgentDevServerTerminationUnconfirmedError,
  resolveHostShell,
  terminateAgentDevServerDetachedCommand,
} from "../dev-server.ts";
import { updateAgentDevServerConfig } from "../dev-server-config.ts";
import { AgentDevServerCwdOwnership } from "../dev-server-cwd-ownership.ts";

async function waitForFile(filePath: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!existsSync(filePath) && Date.now() < deadline) await Bun.sleep(10);
  if (!existsSync(filePath)) throw new Error(`Timed out waiting for ${filePath}`);
}

async function fileAppearsWithin(filePath: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(filePath) && Date.now() < deadline) await Bun.sleep(10);
  return existsSync(filePath);
}

describe("AgentDevServerManager", () => {
  test("accepts a confirmed sandbox exit when the SIGTERM RPC never settles", async () => {
    const exited = Promise.withResolvers<{ exitCode: number }>();
    const killSignals: string[] = [];
    const never = new Promise<void>(() => undefined);

    await expect(
      terminateAgentDevServerDetachedCommand(
        {
          async *logs() {},
          wait: () => exited.promise,
          kill: (signal = "SIGTERM") => {
            killSignals.push(signal);
            if (signal === "SIGTERM") queueMicrotask(() => exited.resolve({ exitCode: 143 }));
            return never;
          },
        },
        { termRpcMs: 20, termGraceMs: 20, killRpcMs: 20, killGraceMs: 20 },
      ),
    ).resolves.toBeUndefined();
    expect(killSignals).toEqual(["SIGTERM"]);
  });

  test("rejects an unconfirmed sandbox exit after bounded SIGTERM and SIGKILL", async () => {
    const never = new Promise<never>(() => undefined);
    const killSignals: string[] = [];

    await expect(
      terminateAgentDevServerDetachedCommand(
        {
          async *logs() {},
          wait: () => never,
          kill: (signal = "SIGTERM") => {
            killSignals.push(signal);
            return never;
          },
        },
        { termRpcMs: 5, termGraceMs: 5, killRpcMs: 5, killGraceMs: 5 },
      ),
    ).rejects.toBeInstanceOf(AgentDevServerTerminationUnconfirmedError);
    expect(killSignals).toEqual(["SIGTERM", "SIGKILL"]);
  });

  test("serializes sibling starts that normalize to the same project cwd", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-owner-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: "echo install >> install-count.txt",
          devCommand: "sleep 20",
          port: 51240,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));

    const ownerSessionId = "81111111-2222-3333-4444-555555555555";
    const siblingSessionId = "82222222-2222-3333-4444-555555555555";
    try {
      const ownerStart = manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
      const siblingStart = expect(
        manager.start({
          sessionId: siblingSessionId,
          cwdPath: join(cwd, "."),
        }),
      ).rejects.toMatchObject({ code: AGENT_DEV_SERVER_CWD_BUSY_CODE });

      await expect(ownerStart).resolves.toMatchObject({ state: "running" });
      await siblingStart;
      await expect(manager.start({ sessionId: ownerSessionId, cwdPath: join(cwd, ".") })).resolves.toMatchObject({
        state: "running",
      });
      expect(await Bun.file(join(cwd, "install-count.txt")).text()).toBe("install\n");

      const ownerStatus = await manager.status(ownerSessionId, join(cwd, "."));
      expect(ownerStatus.state).toBe("running");
    } finally {
      await manager.stop(ownerSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("allows independent cwd paths to start independently", async () => {
    const firstCwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-first-"));
    const secondCwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-second-"));
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    await Promise.all([
      writeFile(
        join(firstCwd, "somic.runtime.json"),
        JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51242 } }),
        "utf-8",
      ),
      writeFile(
        join(secondCwd, "somic.runtime.json"),
        JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51243 } }),
        "utf-8",
      ),
    ]);

    try {
      await Promise.all([
        manager.start({ sessionId: "83111111-2222-3333-4444-555555555555", cwdPath: firstCwd }),
        manager.start({ sessionId: "83222222-2222-3333-4444-555555555555", cwdPath: secondCwd }),
      ]);

      expect((await manager.status("83111111-2222-3333-4444-555555555555", firstCwd)).state).toBe("running");
      expect((await manager.status("83222222-2222-3333-4444-555555555555", secondCwd)).state).toBe("running");
    } finally {
      await manager.stop("83111111-2222-3333-4444-555555555555", firstCwd);
      await manager.stop("83222222-2222-3333-4444-555555555555", secondCwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("stops only the selected task sessions and awaits process teardown", async () => {
    const taskCwd = await mkdtemp(join(tmpdir(), "studio-dev-server-task-delete-"));
    const siblingCwd = await mkdtemp(join(tmpdir(), "studio-dev-server-task-sibling-"));
    await Promise.all([
      writeFile(
        join(taskCwd, "somic.runtime.json"),
        JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51244 } }),
        "utf-8",
      ),
      writeFile(
        join(siblingCwd, "somic.runtime.json"),
        JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51245 } }),
        "utf-8",
      ),
    ]);
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const taskSessionId = "83333333-2222-3333-4444-555555555555";
    const siblingSessionId = "84444444-2222-3333-4444-555555555555";

    try {
      await Promise.all([
        manager.start({ sessionId: taskSessionId, cwdPath: taskCwd }),
        manager.start({ sessionId: siblingSessionId, cwdPath: siblingCwd }),
      ]);

      const taskDrain = manager.beginTaskSessionDrain([{ id: taskSessionId, cwdPath: taskCwd }]);
      await taskDrain.drained;

      expect((await manager.status(taskSessionId, taskCwd)).state).not.toBe("running");
      expect((await manager.status(siblingSessionId, siblingCwd)).state).toBe("running");
      await expect(manager.start({ sessionId: taskSessionId, cwdPath: taskCwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_SESSION_DRAINING_CODE,
      });
      taskDrain.commit();
      await expect(manager.start({ sessionId: taskSessionId, cwdPath: taskCwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_SESSION_DRAINING_CODE,
      });
    } finally {
      await manager.stop(taskSessionId, taskCwd);
      await manager.stop(siblingSessionId, siblingCwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("releases task-session start admission after a failed deletion", async () => {
    const manager = new AgentDevServerManager();
    const sessionId = "85555555-2222-3333-4444-555555555555";
    const missingCwd = join(tmpdir(), "studio-dev-server-deleted-task-retry-missing");
    const taskDrain = manager.beginTaskSessionDrain([{ id: sessionId, cwdPath: missingCwd }]);
    await taskDrain.drained;

    await expect(manager.start({ sessionId, cwdPath: missingCwd })).rejects.toMatchObject({
      code: AGENT_DEV_SERVER_SESSION_DRAINING_CODE,
    });
    taskDrain.release();
    await expect(manager.start({ sessionId, cwdPath: missingCwd })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  test("bounds committed task-session tombstones while rejecting recent late starts", async () => {
    const manager = new AgentDevServerManager(undefined, {
      maxCommittedSessionTombstones: 2,
      committedSessionTombstoneTtlMs: 60_000,
    });
    const missingCwd = join(tmpdir(), "studio-dev-server-task-tombstone-missing");
    for (const sessionId of ["session-oldest", "session-middle", "session-latest"]) {
      const taskDrain = manager.beginTaskSessionDrain([{ id: sessionId, cwdPath: missingCwd }]);
      await taskDrain.drained;
      taskDrain.commit();
    }

    await expect(manager.start({ sessionId: "session-oldest", cwdPath: missingCwd })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(manager.start({ sessionId: "session-latest", cwdPath: missingCwd })).rejects.toMatchObject({
      code: AGENT_DEV_SERVER_SESSION_DRAINING_CODE,
    });
  });

  test("keeps sibling starts and config writes blocked until explicit stop finishes service teardown", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-stop-teardown-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          services: [
            {
              name: "app-stack",
              startCommand: "true",
              stopCommand:
                "touch teardown-started; while [ ! -f teardown-release ]; do sleep 0.05; done; echo stopped > teardown-finished",
            },
          ],
          devCommand: "sleep 20",
          port: 51247,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const ownerSessionId = "84888888-2222-3333-4444-555555555555";
    const siblingSessionId = "84999999-2222-3333-4444-555555555555";

    try {
      await manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
      const stopping = manager.stop(ownerSessionId, cwd);
      await waitForFile(join(cwd, "teardown-started"));

      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: siblingSessionId }),
      ).rejects.toMatchObject({ code: AGENT_DEV_SERVER_CWD_BUSY_CODE });

      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await stopping;
      expect(existsSync(join(cwd, "teardown-finished"))).toBe(true);
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: siblingSessionId }),
      ).resolves.toMatchObject({ devCommand: "sleep 21" });
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).resolves.toMatchObject({
        state: "running",
      });
    } finally {
      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(siblingSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("stopAll resolves only after service teardown and cwd release complete", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-stop-all-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          services: [
            {
              name: "app-stack",
              startCommand: "true",
              stopCommand:
                "touch teardown-started; while [ ! -f teardown-release ]; do sleep 0.05; done; echo stopped > teardown-finished",
            },
          ],
          devCommand: "sleep 20",
          port: 51251,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const ownerSessionId = "85666666-2222-3333-4444-555555555555";
    const siblingSessionId = "85777777-2222-3333-4444-555555555555";
    let stoppingAll: Promise<unknown> | null = null;

    try {
      await manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
      stoppingAll = Promise.resolve(manager.stopAll());
      await waitForFile(join(cwd, "teardown-started"));
      let stopAllSettled = false;
      void stoppingAll.then(
        () => {
          stopAllSettled = true;
        },
        () => {
          stopAllSettled = true;
        },
      );
      await Bun.sleep(100);
      expect(stopAllSettled).toBe(false);
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toThrow(
        /no longer accepts starts/i,
      );

      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await stoppingAll;
      expect(existsSync(join(cwd, "teardown-finished"))).toBe(true);
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: siblingSessionId }),
      ).resolves.toMatchObject({ devCommand: "sleep 21" });
    } finally {
      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await stoppingAll?.catch(() => {});
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(siblingSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("stopAll fences new starts and drains a start waiting behind a config mutation", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-stop-all-start-"));
    const lateCwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-stop-all-late-"));
    await Promise.all([
      writeFile(
        join(cwd, "somic.runtime.json"),
        JSON.stringify({
          app: {
            installCommand: false,
            services: [{ name: "app-stack", startCommand: "true", stopCommand: "touch teardown-finished" }],
            devCommand: "sleep 20",
            port: 51252,
          },
        }),
        "utf-8",
      ),
      writeFile(
        join(lateCwd, "somic.runtime.json"),
        JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51253 } }),
        "utf-8",
      ),
    ]);
    const cwdOwnership = new AgentDevServerCwdOwnership();
    const manager = new AgentDevServerManager(cwdOwnership);
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const mutationStarted = Promise.withResolvers<void>();
    const mutationRelease = Promise.withResolvers<void>();
    const ownerSessionId = "85888888-2222-3333-4444-555555555555";
    const siblingSessionId = "85999999-2222-3333-4444-555555555555";
    const lateSessionId = "86000000-2222-3333-4444-555555555555";
    const mutation = cwdOwnership.withMutation(cwd, ownerSessionId, async () => {
      mutationStarted.resolve();
      await mutationRelease.promise;
    });
    let starting: Promise<unknown> | null = null;
    let stoppingAll: Promise<void> | null = null;

    try {
      await mutationStarted.promise;
      starting = manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
      stoppingAll = manager.stopAll();
      let stopAllSettled = false;
      void stoppingAll.then(
        () => {
          stopAllSettled = true;
        },
        () => {
          stopAllSettled = true;
        },
      );
      await Bun.sleep(100);
      expect(stopAllSettled).toBe(false);
      await expect(manager.start({ sessionId: lateSessionId, cwdPath: lateCwd })).rejects.toThrow(
        /no longer accepts starts/i,
      );

      mutationRelease.resolve();
      await mutation;
      await starting;
      await stoppingAll;
      expect((await manager.status(ownerSessionId, cwd)).state).not.toBe("running");
      expect(existsSync(join(cwd, "teardown-finished"))).toBe(true);

      const claimedCwd = await cwdOwnership.acquire(cwd, siblingSessionId);
      expect(claimedCwd).toBe(cwd);
      cwdOwnership.release(claimedCwd, siblingSessionId);
    } finally {
      mutationRelease.resolve();
      await mutation.catch(() => {});
      await starting?.catch(() => {});
      await stoppingAll?.catch(() => {});
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(lateSessionId, lateCwd);
      fetchSpy.mockRestore();
    }
  });

  test("natural app exit tears down services before releasing cwd ownership", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-natural-teardown-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          services: [
            {
              name: "app-stack",
              startCommand: "true",
              stopCommand:
                "touch teardown-started; while [ ! -f teardown-release ]; do sleep 0.05; done; echo stopped > teardown-finished",
            },
          ],
          devCommand: "sleep 0.05",
          port: 51248,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const ownerSessionId = "85000000-2222-3333-4444-555555555555";
    const siblingSessionId = "85111111-2222-3333-4444-555555555555";

    try {
      await manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
      await waitForFile(join(cwd, "teardown-started"));
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 20" }, { sessionId: siblingSessionId }),
      ).rejects.toMatchObject({ code: AGENT_DEV_SERVER_CWD_BUSY_CODE });

      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await manager.stop(ownerSessionId, cwd);
      expect(existsSync(join(cwd, "teardown-finished"))).toBe(true);
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 20" }, { sessionId: siblingSessionId }),
      ).resolves.toMatchObject({ devCommand: "sleep 20" });
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).resolves.toMatchObject({
        state: "running",
      });
    } finally {
      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(siblingSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("natural exit cannot tear down or release cwd ownership while verify is still running", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-verify-teardown-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          services: [
            {
              name: "app-stack",
              startCommand: "true",
              stopCommand:
                "touch teardown-started; while [ ! -f teardown-release ]; do sleep 0.05; done; echo stopped > teardown-finished",
            },
          ],
          devCommand: "while [ ! -f app-exit-release ]; do sleep 0.05; done",
          verifyCommands: [
            {
              name: "paused-verify",
              command:
                "touch verify-started; while [ ! -f verify-release ]; do sleep 0.05; done; echo verified > verify-finished",
            },
          ],
          port: 51249,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const ownerSessionId = "85222222-2222-3333-4444-555555555555";
    const siblingSessionId = "85333333-2222-3333-4444-555555555555";
    const starting = manager.start({ sessionId: ownerSessionId, cwdPath: cwd });

    try {
      await waitForFile(join(cwd, "verify-started"));
      await writeFile(join(cwd, "app-exit-release"), "", "utf-8");
      const exitDeadline = Date.now() + 2_000;
      while ((await manager.status(ownerSessionId, cwd)).state !== "exited" && Date.now() < exitDeadline) {
        await Bun.sleep(10);
      }
      expect((await manager.status(ownerSessionId, cwd)).state).toBe("exited");
      expect(await fileAppearsWithin(join(cwd, "teardown-started"), 200)).toBe(false);
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 20" }, { sessionId: siblingSessionId }),
      ).rejects.toMatchObject({ code: AGENT_DEV_SERVER_CWD_BUSY_CODE });

      await writeFile(join(cwd, "verify-release"), "", "utf-8");
      await waitForFile(join(cwd, "teardown-started"));
      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await starting;
      await manager.stop(ownerSessionId, cwd);
      expect(existsSync(join(cwd, "verify-finished"))).toBe(true);
      expect(existsSync(join(cwd, "teardown-finished"))).toBe(true);
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 20" }, { sessionId: siblingSessionId }),
      ).resolves.toMatchObject({ devCommand: "sleep 20" });
    } finally {
      await writeFile(join(cwd, "app-exit-release"), "", "utf-8");
      await writeFile(join(cwd, "verify-release"), "", "utf-8");
      await writeFile(join(cwd, "teardown-release"), "", "utf-8");
      await starting.catch(() => {});
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(siblingSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("stop waits for an in-flight install before stopping and releasing cwd ownership", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-cwd-install-stop-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand:
            "touch install-started; while [ ! -f install-release ]; do sleep 0.05; done; echo installed > install-finished",
          devCommand: "sleep 20",
          port: 51250,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    const ownerSessionId = "85444444-2222-3333-4444-555555555555";
    const siblingSessionId = "85555555-2222-3333-4444-555555555555";
    const starting = manager.start({ sessionId: ownerSessionId, cwdPath: cwd });
    let stopping: Promise<unknown> | null = null;

    try {
      await waitForFile(join(cwd, "install-started"));
      stopping = manager.stop(ownerSessionId, cwd);
      let stopSettled = false;
      void stopping.finally(() => {
        stopSettled = true;
      });
      await Bun.sleep(200);
      expect(stopSettled).toBe(false);
      await expect(manager.start({ sessionId: siblingSessionId, cwdPath: cwd })).rejects.toMatchObject({
        code: AGENT_DEV_SERVER_CWD_BUSY_CODE,
      });
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: siblingSessionId }),
      ).rejects.toMatchObject({ code: AGENT_DEV_SERVER_CWD_BUSY_CODE });

      await writeFile(join(cwd, "install-release"), "", "utf-8");
      await stopping;
      await starting;
      expect((await manager.status(ownerSessionId, cwd)).state).not.toBe("running");
      await expect(
        updateAgentDevServerConfig(cwd, { devCommand: "sleep 21" }, { sessionId: siblingSessionId }),
      ).resolves.toMatchObject({ devCommand: "sleep 21" });
    } finally {
      await writeFile(join(cwd, "install-release"), "", "utf-8");
      await starting.catch(() => {});
      await stopping?.catch(() => {});
      await manager.stop(ownerSessionId, cwd);
      await manager.stop(siblingSessionId, cwd);
      await manager.stopAll();
      fetchSpy.mockRestore();
    }
  });

  test("starts a session process with PORT injected and captures logs", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          devCommand: "bun server.ts",
          port: 51234,
        },
      }),
      "utf-8",
    );
    await writeFile(
      join(cwd, "server.ts"),
      `
const port = Number(process.env.PORT);
const hostname = process.env.HOST ?? "127.0.0.1";
Bun.serve({
  hostname,
  port,
  fetch() {
    return new Response("ok");
  },
});
console.log(port);
setTimeout(() => {}, 2000);
`,
      "utf-8",
    );
    const manager = new AgentDevServerManager();

    const started = await manager.start({ sessionId: "11111111-2222-3333-4444-555555555555", cwdPath: cwd });
    expect(started.state).toBe("running");
    expect(started.url).toBe("http://127.0.0.1:51234/");

    await new Promise((resolve) => setTimeout(resolve, 250));
    const running = await manager.status("11111111-2222-3333-4444-555555555555", cwd);
    expect(running.logs.some((line) => line.text.includes("51234"))).toBe(true);

    const stopped = await manager.stop("11111111-2222-3333-4444-555555555555", cwd);
    expect(stopped.state).not.toBe("running");
    await manager.stopAll();
  });

  test("a failed install phase keeps its full output in the retained status", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-install-fail-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: "echo install-out; echo install-err >&2; exit 7",
          devCommand: "bun server.ts",
          port: 51237,
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const sessionId = "11111111-2222-3333-4444-555555555557";

    await expect(manager.start({ sessionId, cwdPath: cwd })).rejects.toThrow(/Command failed with code 7/);

    // The record must survive the failure and already hold the drained output —
    // the route serves this status straight from the catch, so a still-buffered
    // stderr tail would drop the actual error from the response.
    const status = await manager.status(sessionId, cwd);
    expect(status.logs.some((line) => line.stream === "stdout" && line.text.includes("install-out"))).toBe(true);
    expect(status.logs.some((line) => line.stream === "stderr" && line.text.includes("install-err"))).toBe(true);
    const installPhase = status.phaseResults.find((phase) => phase.kind === "install");
    expect(installPhase?.state).toBe("failed");
    await manager.stopAll();
  });

  test("stop kills a process that ignores SIGTERM", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          devCommand: "bun server.ts",
          port: 51235,
        },
      }),
      "utf-8",
    );
    await writeFile(
      join(cwd, "server.ts"),
      `
process.on("SIGTERM", () => console.log("ignored sigterm"));
const port = Number(process.env.PORT);
const hostname = process.env.HOST ?? "127.0.0.1";
Bun.serve({
  hostname,
  port,
  fetch() {
    return new Response("still alive");
  },
});
setInterval(() => {}, 1000);
`,
      "utf-8",
    );
    const manager = new AgentDevServerManager();

    const started = await manager.start({ sessionId: "21111111-2222-3333-4444-555555555555", cwdPath: cwd });
    // Close the probe connection: a pooled keep-alive socket to the killed
    // server makes the final fetch below wait forever instead of rejecting.
    expect(await fetch(started.url, { headers: { connection: "close" } }).then((res) => res.text())).toBe(
      "still alive",
    );

    await manager.stop("21111111-2222-3333-4444-555555555555", cwd);
    await new Promise((resolve) => setTimeout(resolve, 1800));

    await expect(fetch(started.url)).rejects.toThrow();
    await manager.stopAll();
  });

  test("runs service start, readiness, and stop commands around the app", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-services-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: "mkdir -p tmp && echo install >> tmp/order.txt",
          setupCommands: [{ name: "migrate", command: "echo setup >> tmp/order.txt" }],
          devCommand: "bun server.ts",
          port: 51236,
          services: [
            {
              name: "mysql",
              startCommand: "mkdir -p tmp && echo service >> tmp/order.txt && echo started > tmp/mysql.txt",
              readyCommand: "test -f tmp/mysql.txt",
              stopCommand: "echo stopped > tmp/mysql.txt",
            },
          ],
          verifyCommands: [
            {
              name: "smoke",
              command: "curl -fsS $SOMIC_DEV_SERVER_URL > tmp/verify.txt && echo verify >> tmp/order.txt",
            },
          ],
        },
      }),
      "utf-8",
    );
    await writeFile(
      join(cwd, "server.ts"),
      `
const port = Number(process.env.PORT);
const hostname = process.env.HOST ?? "127.0.0.1";
Bun.serve({
  hostname,
  port,
  fetch() {
    return new Response("service ok");
  },
});
setInterval(() => {}, 1000);
`,
      "utf-8",
    );
    const manager = new AgentDevServerManager();

    const started = await manager.start({ sessionId: "31111111-2222-3333-4444-555555555555", cwdPath: cwd });
    expect(started.state).toBe("running");
    expect(started.logs.some((line) => line.text.includes("Starting service mysql"))).toBe(true);
    expect(started.logs.some((line) => line.text.includes("Service mysql ready"))).toBe(true);
    expect(started.phaseResults.map((phase) => `${phase.kind}:${phase.name}`)).toEqual([
      "service:mysql:start",
      "install:install",
      "setup:migrate",
      "app:dev-server",
      "health:/",
      "verify:smoke",
    ]);
    expect(await Bun.file(join(cwd, "tmp/order.txt")).text()).toBe("service\ninstall\nsetup\nverify\n");
    expect(await Bun.file(join(cwd, "tmp/verify.txt")).text()).toBe("service ok");

    const stopped = await manager.stop("31111111-2222-3333-4444-555555555555", cwd);
    expect(stopped.logs.some((line) => line.text.includes("Stopping service mysql"))).toBe(true);
    await manager.stopAll();
  });

  test("does not forward worker secrets into user-controlled app commands", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-env-"));
    const previousAnthropic = process.env.ANTHROPIC_API_KEY;
    const previousDatabase = process.env.DATABASE_URL;
    const forbiddenKeys = [
      "VERCEL_TOKEN",
      "VERCEL_OIDC_TOKEN",
      "OPENAI_API_KEY",
      "CURSOR_API_KEY",
      "OPENROUTER_API_KEY",
      "REDIS_URL",
      "SOMIC_BROKER_TOKEN",
    ];
    const previousForbidden = new Map(forbiddenKeys.map((key) => [key, process.env[key]]));
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret-test";
    process.env.DATABASE_URL = "postgres://secret";
    for (const key of forbiddenKeys) process.env[key] = "must-not-reach-app";
    try {
      await writeFile(
        join(cwd, "somic.runtime.json"),
        JSON.stringify({
          app: {
            installCommand: false,
            setupCommands: [{ name: "capture-env", command: "mkdir -p tmp && env > tmp/env.txt" }],
            devCommand: "bun server.ts",
            port: 51238,
          },
        }),
        "utf-8",
      );
      await writeFile(
        join(cwd, "server.ts"),
        `
const port = Number(process.env.PORT);
const hostname = process.env.HOST ?? "127.0.0.1";
Bun.serve({ hostname, port, fetch() { return new Response("env ok"); } });
setInterval(() => {}, 1000);
`,
        "utf-8",
      );
      const manager = new AgentDevServerManager();

      await manager.start({ sessionId: "51111111-2222-3333-4444-555555555555", cwdPath: cwd });
      const capturedEnv = await Bun.file(join(cwd, "tmp/env.txt")).text();

      expect(capturedEnv).not.toContain("ANTHROPIC_API_KEY");
      expect(capturedEnv).not.toContain("DATABASE_URL");
      for (const key of forbiddenKeys) expect(capturedEnv).not.toContain(key);
      expect(capturedEnv).toContain("HOST=");
      expect(capturedEnv).toContain("PORT=");
      expect(capturedEnv).toContain("SOMIC_DEV_SERVER_URL=");
      await manager.stop("51111111-2222-3333-4444-555555555555", cwd);
      await manager.stopAll();
    } finally {
      if (previousAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previousAnthropic;
      if (previousDatabase === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabase;
      for (const key of forbiddenKeys) {
        const previous = previousForbidden.get(key);
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
    }
  });

  test("redacts a secret-shaped string a command prints to stdout before it is stored or served", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-redact-"));
    const fakeDoPat = `dop_v1_${"a".repeat(40)}`;
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          setupCommands: [{ name: "leaky-setup", command: `echo "token=${fakeDoPat}"` }],
          devCommand: "bun server.ts",
          port: 51239,
        },
      }),
      "utf-8",
    );
    await writeFile(
      join(cwd, "server.ts"),
      `
const port = Number(process.env.PORT);
const hostname = process.env.HOST ?? "127.0.0.1";
Bun.serve({ hostname, port, fetch() { return new Response("ok"); } });
setInterval(() => {}, 1000);
`,
      "utf-8",
    );
    const manager = new AgentDevServerManager();

    const started = await manager.start({ sessionId: "61111111-2222-3333-4444-555555555555", cwdPath: cwd });
    const allText = started.logs.map((line) => line.text).join("\n");

    expect(allText).not.toContain(fakeDoPat);
    expect(allText).toContain("[REDACTED_DO_PAT]");
    await manager.stop("61111111-2222-3333-4444-555555555555", cwd);
    await manager.stopAll();
  });

  test("runs sandbox app commands in the bridged session workspace path", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-sandbox-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          devCommand: "bun server.ts",
          port: 51239,
        },
      }),
      "utf-8",
    );
    const detachedCwds: Array<string | undefined> = [];
    const commandCwds: Array<string | undefined> = [];
    const commandExit = Promise.withResolvers<{ exitCode: number }>();
    const manager = new AgentDevServerManager();

    const started = await manager.start({
      sessionId: "61111111-2222-3333-4444-555555555555",
      cwdPath: cwd,
      sandbox: {
        workspaceRoot: "/srv/project",
        async runCommand(_cmd, _args, opts) {
          commandCwds.push(opts?.cwd);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runCommandDetached(_cmd, _args, opts) {
          detachedCwds.push(opts?.cwd);
          return {
            cmdId: "cmd-remote",
            async *logs() {},
            wait: () => commandExit.promise,
            kill: async () => commandExit.resolve({ exitCode: 143 }),
          };
        },
      },
    });

    expect(started.state).toBe("running");
    expect(started.cwdPath).toBe(cwd);
    expect(started.devServerProcessId).toBe("cmd-remote");
    expect(detachedCwds).toEqual([cwd]);
    expect(commandCwds).toEqual([cwd]);
    await manager.stopAll();
  });

  test("prepares the app temporary root before the host-owned sandbox app lane starts", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-app-lane-temp-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({ app: { installCommand: false, devCommand: "bun server.ts", port: 51252 } }),
      "utf-8",
    );
    const sessionId = "63111111-2222-3333-4444-555555555555";
    const temporaryRoot = `/srv/project/artifacts/.somic-app-runtimes/${sessionId}`;
    const commandExit = Promise.withResolvers<{ exitCode: number }>();
    const mkdirCalls: Array<{ path: string; recursive: boolean | undefined }> = [];
    const removed: string[] = [];
    let temporaryRootPrepared = false;
    let detachedEnv: Record<string, string> | undefined;
    const manager = new AgentDevServerManager();

    const started = await manager.start({
      sessionId,
      cwdPath: cwd,
      requireFilesystemConfinement: true,
      filesystemPolicy: {
        version: AGENT_FILESYSTEM_POLICY_VERSION,
        kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
        projectRoot: "/srv/project/artifacts/projects/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        temporaryRoot,
        runtimeReadExecuteRoots: [
          "/bin",
          "/usr",
          "/lib",
          "/lib64",
          "/etc/resolv.conf",
          "/etc/hosts",
          "/etc/nsswitch.conf",
          "/etc/ssl/certs",
          "/opt/awesomic",
        ],
        authReadRoots: [],
      },
      sandbox: {
        workspaceRoot: "/srv/project",
        async mkdir(path, recursive) {
          mkdirCalls.push({ path, recursive });
          temporaryRootPrepared = true;
        },
        async runCommand() {
          throw new Error("generic sandbox lane must not run");
        },
        async runCommandDetached() {
          throw new Error("generic detached sandbox lane must not run");
        },
        async runAppCommand() {
          expect(temporaryRootPrepared).toBe(true);
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runAppCommandDetached(_cmd, _args, opts) {
          expect(temporaryRootPrepared).toBe(true);
          detachedEnv = opts?.env;
          // The Vercel app lane runs the preview as the project app user, so it needs the app policy.
          expect(opts?.filesystemPolicy?.kind).toBe(APP_PROJECT_ONLY_FILESYSTEM_POLICY);
          return {
            cmdId: "cmd-app-lane",
            async *logs() {},
            wait: () => commandExit.promise,
            kill: async () => commandExit.resolve({ exitCode: 143 }),
          };
        },
        async removeFile(path) {
          removed.push(path);
        },
        async exists() {
          return false;
        },
      },
    });

    expect(started).toMatchObject({ state: "running", devServerProcessId: "cmd-app-lane" });
    expect(mkdirCalls).toEqual([{ path: temporaryRoot, recursive: true }]);
    expect(detachedEnv).toMatchObject({
      HOME: temporaryRoot,
      TMP: temporaryRoot,
      TMPDIR: temporaryRoot,
      TEMP: temporaryRoot,
    });

    await manager.stop(sessionId, cwd);
    expect(removed).toEqual([temporaryRoot]);
  });

  test("a worker shutdown leaves the project VM's preview running and still stops a chat VM's", async () => {
    // RL2 V3: the preview died across worker restarts while the project VM stayed up.
    const projectId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const manager = new AgentDevServerManager();
    const kills: string[] = [];
    const startOn = async (vmName: string, sessionId: string, port: number) => {
      const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-shutdown-"));
      await writeFile(
        join(cwd, "somic.runtime.json"),
        JSON.stringify({ app: { installCommand: false, devCommand: "bun server.ts", port } }),
        "utf-8",
      );
      const exit = Promise.withResolvers<{ exitCode: number }>();
      return manager.start({
        sessionId,
        cwdPath: cwd,
        requireFilesystemConfinement: true,
        filesystemPolicy: {
          version: AGENT_FILESYSTEM_POLICY_VERSION,
          kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
          projectRoot: `/srv/project/artifacts/projects/${projectId}`,
          temporaryRoot: `/srv/project/artifacts/.somic-app-runtimes/${sessionId}`,
          runtimeReadExecuteRoots: ["/bin", "/usr"],
          authReadRoots: [],
        },
        sandbox: {
          name: vmName,
          workspaceRoot: "/srv/project",
          async mkdir() {},
          async runCommand() {
            throw new Error("generic sandbox lane must not run");
          },
          async runCommandDetached() {
            throw new Error("generic detached sandbox lane must not run");
          },
          async runAppCommand() {
            return { exitCode: 0, stdout: "", stderr: "" };
          },
          async runAppCommandDetached() {
            return {
              cmdId: `cmd-${vmName}`,
              async *logs() {},
              wait: () => exit.promise,
              kill: async () => {
                kills.push(vmName);
                exit.resolve({ exitCode: 143 });
              },
            };
          },
          async removeFile() {},
          async exists() {
            return false;
          },
        },
      });
    };

    const projectVm = projectVmName(projectId);
    const chatVm = "chat-bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    expect(await startOn(projectVm, "65111111-2222-3333-4444-555555555555", 51261)).toMatchObject({
      state: "running",
    });
    expect(await startOn(chatVm, "65222222-2222-3333-4444-555555555555", 51262)).toMatchObject({ state: "running" });

    await manager.stopAll();
    expect(kills).toEqual([chatVm]);
  });

  test("keeps polling after a transient sandbox health command timeout", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-health-command-timeout-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({ app: { installCommand: false, devCommand: "bun server.ts", port: 51254 } }),
      "utf-8",
    );
    const sessionId = "63222222-2222-3333-4444-555555555555";
    const temporaryRoot = `/srv/project/artifacts/.somic-app-runtimes/${sessionId}`;
    const commandExit = Promise.withResolvers<{ exitCode: number }>();
    const manager = new AgentDevServerManager();
    let healthAttempts = 0;

    const started = await manager.start({
      sessionId,
      cwdPath: cwd,
      requireFilesystemConfinement: true,
      filesystemPolicy: {
        version: AGENT_FILESYSTEM_POLICY_VERSION,
        kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
        projectRoot: "/srv/project/artifacts/projects/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        temporaryRoot,
        runtimeReadExecuteRoots: [
          "/bin",
          "/usr",
          "/lib",
          "/lib64",
          "/etc/resolv.conf",
          "/etc/hosts",
          "/etc/nsswitch.conf",
          "/etc/ssl/certs",
          "/opt/awesomic",
        ],
        authReadRoots: [],
      },
      sandbox: {
        workspaceRoot: "/srv/project",
        async mkdir() {},
        async runCommand() {
          throw new Error("generic sandbox lane must not run");
        },
        async runCommandDetached() {
          throw new Error("generic detached sandbox lane must not run");
        },
        async runAppCommand() {
          healthAttempts += 1;
          if (healthAttempts === 1) throw new DOMException("The operation timed out.", "TimeoutError");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runAppCommandDetached() {
          return {
            cmdId: "cmd-health-timeout",
            async *logs() {},
            wait: () => commandExit.promise,
            kill: async () => commandExit.resolve({ exitCode: 143 }),
          };
        },
        async removeFile() {},
        async exists() {
          return false;
        },
      },
    });

    expect(started).toMatchObject({ state: "running", devServerProcessId: "cmd-health-timeout" });
    expect(healthAttempts).toBe(2);
    await manager.stop(sessionId, cwd);
  });

  test("contains a detached sandbox wait failure and leaves the app retryable", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-sandbox-wait-failure-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({ app: { installCommand: false, devCommand: "bun server.ts", port: 51253 } }),
      "utf-8",
    );
    const firstCommandExit = Promise.withResolvers<{ exitCode: number }>();
    const retryCommandExit = Promise.withResolvers<{ exitCode: number }>();
    const manager = new AgentDevServerManager();
    const sessionId = "64111111-2222-3333-4444-555555555555";
    const temporaryRoot = `/srv/project/artifacts/.somic-app-runtimes/${sessionId}`;
    let detachedRuns = 0;
    const sandbox = {
      workspaceRoot: "/srv/project",
      async mkdir() {},
      async runCommand() {
        throw new Error("generic sandbox lane must not run");
      },
      async runCommandDetached() {
        throw new Error("generic detached sandbox lane must not run");
      },
      async runAppCommand() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async runAppCommandDetached() {
        detachedRuns += 1;
        const commandExit = detachedRuns === 1 ? firstCommandExit : retryCommandExit;
        return {
          cmdId: detachedRuns === 1 ? "cmd-wait-failure" : "cmd-retry",
          async *logs() {},
          wait: () => commandExit.promise,
          kill: async () => commandExit.resolve({ exitCode: 143 }),
        };
      },
      async removeFile() {
        if (detachedRuns === 1) throw new Error("Sandbox was not found during temporary root cleanup");
      },
      async exists() {
        return false;
      },
    };
    const start = () =>
      manager.start({
        sessionId,
        cwdPath: cwd,
        requireFilesystemConfinement: true,
        filesystemPolicy: {
          version: AGENT_FILESYSTEM_POLICY_VERSION,
          kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
          projectRoot: "/srv/project/artifacts/projects/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          temporaryRoot,
          runtimeReadExecuteRoots: [
            "/bin",
            "/usr",
            "/lib",
            "/lib64",
            "/etc/resolv.conf",
            "/etc/hosts",
            "/etc/nsswitch.conf",
            "/etc/ssl/certs",
            "/opt/awesomic",
          ],
          authReadRoots: [],
        },
        sandbox,
      });

    await start();

    firstCommandExit.reject(new Error("Sandbox was not found and is no longer available"));
    await Bun.sleep(10);

    expect(await manager.status(sessionId, cwd)).toMatchObject({
      state: "exited",
      devServerProcessId: "cmd-wait-failure",
      exitCode: null,
      signalCode: null,
    });
    expect((await manager.status(sessionId, cwd)).phaseResults.find((phase) => phase.kind === "app")).toMatchObject({
      state: "failed",
      exitCode: null,
    });
    expect((await manager.status(sessionId, cwd)).logs.map((line) => line.text).join("\n")).toContain(
      "App server lifecycle observation failed: Sandbox was not found and is no longer available",
    );
    expect((await manager.status(sessionId, cwd)).logs.map((line) => line.text).join("\n")).toContain(
      "App server cleanup failed: Sandbox was not found during temporary root cleanup",
    );

    await expect(start()).resolves.toMatchObject({ state: "running", devServerProcessId: "cmd-retry" });
    await manager.stopAll();
  });

  test("reports an explicitly stopped sandbox app as stopped after its SIGTERM exit settles", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-sandbox-stop-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({ app: { installCommand: false, devCommand: "bun server.ts", port: 51251 } }),
      "utf-8",
    );
    const commandExit = Promise.withResolvers<{ exitCode: number }>();
    const manager = new AgentDevServerManager();
    const sessionId = "62111111-2222-3333-4444-555555555555";

    await manager.start({
      sessionId,
      cwdPath: cwd,
      sandbox: {
        workspaceRoot: "/srv/project",
        async runCommand() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runCommandDetached() {
          return {
            cmdId: "cmd-explicit-stop",
            async *logs() {},
            wait: () => commandExit.promise,
            kill: async () => commandExit.resolve({ exitCode: 143 }),
          };
        },
      },
    });

    const stopped = await manager.stop(sessionId, cwd);
    expect(stopped).toMatchObject({
      state: "stopped",
      devServerProcessId: null,
      exitedAt: null,
      exitCode: null,
      signalCode: null,
    });
    await Bun.sleep(0);
    expect(await manager.status(sessionId, cwd)).toMatchObject({
      state: "stopped",
      devServerProcessId: null,
      exitedAt: null,
      exitCode: null,
      signalCode: null,
    });
    expect((await manager.status(sessionId, cwd)).phaseResults.find((phase) => phase.kind === "app")).toMatchObject({
      state: "passed",
      exitCode: null,
    });
  });

  test("runs Marketplace-style Docker/Mix lifecycle through the sandbox handle", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-marketplace-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: false,
          services: [
            {
              name: "marketplace-stack",
              startCommand: "docker compose up -d",
              readyCommand: "docker compose exec -T php-main php artisan --version",
              stopCommand: "docker compose stop",
            },
          ],
          setupCommands: [
            {
              name: "migrate",
              command: "docker compose exec -T php-main php artisan migrate --force",
            },
          ],
          devCommand:
            'docker compose exec -T php-main sh -c "npx mix watch --hot -- --host 0.0.0.0 --port 8081 --watch-options-poll=1000"',
          verifyCommands: [{ name: "homepage", command: "curl -fsS $SOMIC_DEV_SERVER_URL" }],
          port: 8081,
        },
      }),
      "utf-8",
    );
    const commands: Array<{
      command: string;
      env: Record<string, string> | undefined;
      policy: AgentFilesystemPolicy | undefined;
    }> = [];
    const detachedCommands: Array<{
      command: string;
      env: Record<string, string> | undefined;
      policy: AgentFilesystemPolicy | undefined;
    }> = [];
    const mkdirCalls: string[] = [];
    const teardownEvents: string[] = [];
    const commandExit = Promise.withResolvers<{ exitCode: number }>();
    const manager = new AgentDevServerManager();
    const filesystemPolicy: AgentFilesystemPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
      projectRoot: "/srv/marketplace/artifacts/projects/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      temporaryRoot: "/srv/marketplace/artifacts/.somic-app-runtimes/71111111-2222-3333-4444-555555555555",
      runtimeReadExecuteRoots: [
        "/bin",
        "/usr",
        "/lib",
        "/lib64",
        "/dev",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/nsswitch.conf",
        "/etc/ssl/certs",
        "/opt/awesomic",
      ],
      authReadRoots: [],
    };

    const started = await manager.start({
      sessionId: "71111111-2222-3333-4444-555555555555",
      cwdPath: cwd,
      filesystemPolicy,
      sandbox: {
        workspaceRoot: "/srv/marketplace",
        async mkdir(path) {
          mkdirCalls.push(path);
        },
        async runCommand(_cmd, args, opts) {
          commands.push({ command: args.join(" "), env: opts?.env, policy: opts?.filesystemPolicy });
          if (args.join(" ").includes("docker compose stop")) teardownEvents.push("stop-services");
          return { exitCode: 0, stdout: "", stderr: "" };
        },
        async runCommandDetached(_cmd, args, opts) {
          detachedCommands.push({ command: args.join(" "), env: opts?.env, policy: opts?.filesystemPolicy });
          return {
            async *logs() {},
            wait: () => commandExit.promise,
            kill: async () => commandExit.resolve({ exitCode: 143 }),
          };
        },
        async removeFile(path) {
          teardownEvents.push(`remove:${path}`);
        },
        async exists() {
          return false;
        },
      },
    });

    expect(started.state).toBe("running");
    expect(started.cwdPath).toBe(cwd);
    expect(commands.map(({ command }) => command)).toEqual([
      "-c docker compose up -d",
      "-c docker compose exec -T php-main php artisan --version",
      "-c docker compose exec -T php-main php artisan migrate --force",
      "-c curl -fsS 'http://127.0.0.1:8081/' >/dev/null",
      "-c curl -fsS $SOMIC_DEV_SERVER_URL",
    ]);
    expect(detachedCommands.map(({ command }) => command)).toEqual([
      '-c set -e\nexec docker compose exec -T php-main sh -c "npx mix watch --hot -- --host 0.0.0.0 --port 8081 --watch-options-poll=1000"',
    ]);
    expect(commands.every(({ policy }) => JSON.stringify(policy) === JSON.stringify(filesystemPolicy))).toBe(true);
    expect(detachedCommands.every(({ policy }) => JSON.stringify(policy) === JSON.stringify(filesystemPolicy))).toBe(
      true,
    );
    for (const env of [...commands, ...detachedCommands].map(({ env }) => env)) {
      expect(env).toMatchObject({
        HOME: filesystemPolicy.temporaryRoot,
        TMP: filesystemPolicy.temporaryRoot,
        TMPDIR: filesystemPolicy.temporaryRoot,
        TEMP: filesystemPolicy.temporaryRoot,
      });
    }
    expect(mkdirCalls).toEqual([]);
    await manager.stopAll();
    expect(teardownEvents).toEqual(["stop-services", `remove:${filesystemPolicy.temporaryRoot}`]);
  });

  test("fails closed when a confined app runtime starts without an app-only policy", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-policy-required-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51249 } }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();

    await expect(
      manager.start({
        sessionId: "72111111-2222-3333-4444-555555555555",
        cwdPath: cwd,
        requireFilesystemConfinement: true,
      }),
    ).rejects.toThrow("app filesystem policy is required");
    await manager.stopAll();
  });

  test("fails closed when shared-mode host policy names a different project root", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-policy-mismatch-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({ app: { installCommand: false, devCommand: "sleep 20", port: 51250 } }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();

    await expect(
      manager.start({
        sessionId: "73111111-2222-3333-4444-555555555555",
        cwdPath: cwd,
        requireFilesystemConfinement: true,
        filesystemPolicy: {
          version: AGENT_FILESYSTEM_POLICY_VERSION,
          kind: APP_PROJECT_ONLY_FILESYSTEM_POLICY,
          projectRoot: join(cwd, "sibling"),
          temporaryRoot: join(tmpdir(), "somic-agent-turns", "73111111-2222-3333-4444-555555555555"),
          runtimeReadExecuteRoots: [
            "/bin",
            "/usr",
            "/lib",
            "/lib64",
            "/dev",
            "/etc/resolv.conf",
            "/etc/hosts",
            "/etc/nsswitch.conf",
            "/etc/ssl/certs",
            "/opt/awesomic",
          ],
          authReadRoots: [],
        },
      }),
    ).rejects.toThrow("does not match");
  });

  test("tears down already-started services when a startup phase fails", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "studio-dev-server-fail-"));
    await writeFile(
      join(cwd, "somic.runtime.json"),
      JSON.stringify({
        app: {
          installCommand: "exit 1",
          devCommand: "bun server.ts",
          port: 51237,
          services: [
            {
              name: "mysql",
              startCommand: "mkdir -p tmp && echo started > tmp/mysql.txt",
              readyCommand: "test -f tmp/mysql.txt",
              stopCommand: "echo stopped > tmp/mysql.txt",
            },
          ],
        },
      }),
      "utf-8",
    );
    const manager = new AgentDevServerManager();
    const sessionId = "41111111-2222-3333-4444-555555555555";

    // The service starts, then `install` fails — start() must reject and clean up.
    await expect(manager.start({ sessionId, cwdPath: cwd })).rejects.toThrow();

    // stopCommand ran during cleanup, overwriting the started marker.
    expect(await Bun.file(join(cwd, "tmp/mysql.txt")).text()).toBe("stopped\n");

    // The session is left in a clean, retryable state — no orphaned record state.
    const status = await manager.status(sessionId, cwd);
    expect(status.state).toBe("exited");
    expect(status.phaseResults.some((phase) => phase.kind === "service" && phase.name === "mysql:start")).toBe(true);
    expect(status.phaseResults.some((phase) => phase.kind === "install" && phase.state === "failed")).toBe(true);
    expect(status.phaseResults.some((phase) => phase.kind === "service" && phase.name === "mysql:stop")).toBe(true);
    await manager.stopAll();
  });
});

describe("resolveHostShell", () => {
  test("returns the first candidate that exists", () => {
    expect(resolveHostShell([process.execPath, "/bin/sh"])).toBe(process.execPath);
  });

  test("skips missing candidates", () => {
    expect(resolveHostShell(["/nonexistent/somic-test-zsh", process.execPath])).toBe(process.execPath);
  });

  test("falls back to /bin/sh when no candidate exists", () => {
    // Prod worker containers (Debian-based bun image) ship no zsh — the host
    // path must never hardcode a shell that only exists on macOS dev machines.
    expect(resolveHostShell(["/nonexistent/somic-test-zsh", "/nonexistent/somic-test-bash"])).toBe("/bin/sh");
  });
});
