import { describe, expect, test } from "bun:test";
import { AGENT_FILESYSTEM_POLICY_VERSION, type AgentFilesystemPolicy } from "@/runtime/agent-filesystem-policy.ts";
import {
  HOST_CHAT_END_TURN_COMMAND,
  HOST_CHAT_EVICT_COMMAND,
  type HostChatEndDeps,
  hostEndChatTurn,
  hostEvictChatSessions,
  hostStopProjectAppLane,
} from "@/runtime/host-chat-end.ts";
import { vercelAppUserForProject, vercelChatUserForSession } from "@/sandbox/backends/vercel-chat-principal.ts";

const PROJECT = "50000000-0000-4000-8000-000000000005";
const SESSION = "30000000-0000-4000-8000-00000000000a";
const CHILD = "60000000-0000-4000-8000-000000000006";
const ARTIFACTS = "/app/worker-engine/artifacts";
const chatPolicy: AgentFilesystemPolicy = {
  version: AGENT_FILESYSTEM_POLICY_VERSION,
  kind: "agent_project_and_context_v1",
  projectRoot: `${ARTIFACTS}/projects/${PROJECT}`,
  contextRoot: `${ARTIFACTS}/.somic-chat-contexts/${PROJECT}/chat-a`,
  temporaryRoot: `${ARTIFACTS}/.somic-agent-turns/${SESSION}`,
  runtimeReadExecuteRoots: [],
  authReadRoots: [],
};

function fakeDeps(kind: "ready" | "outside-image" = "ready", exitCode = 0) {
  const runs: string[][] = [];
  const deps: HostChatEndDeps = {
    laneState: () => (kind === "ready" ? { kind } : { kind }),
    run: async (argv) => {
      runs.push([...argv]);
      return { exitCode, stderr: exitCode ? "kill timed out" : "" };
    },
    list: (dir) => {
      if (dir === `${ARTIFACTS}/.somic-agent-children`) return [PROJECT];
      if (dir === `${ARTIFACTS}/.somic-agent-children/${PROJECT}/${SESSION}`) return [CHILD];
      return [];
    },
    artifactsRoot: ARTIFACTS,
  };
  return { deps, runs };
}

describe("host chat turn end", () => {
  test("kills the chat user and its Fusion children, then shares the chat's files with the project group", async () => {
    const { deps, runs } = fakeDeps();
    await hostEndChatTurn(SESSION, chatPolicy, deps);
    expect(runs).toHaveLength(1);
    const [bash, flags, script, , shared, gid, uid, ...killed] = runs[0] as string[];
    expect([bash, flags, script]).toEqual(["/bin/bash", "-ceu", HOST_CHAT_END_TURN_COMMAND]);
    expect(shared).toBe(chatPolicy.projectRoot);
    expect(uid).toBe(String(vercelChatUserForSession(SESSION).uid));
    expect(Number(gid)).toBeGreaterThanOrEqual(100_000);
    expect(killed).toHaveLength(2);
    expect(killed[0]).toBe(uid);
    expect(killed[1]).not.toBe(uid);
  });

  test("never ends a preview user, a remote turn's policy, or anything when the lane is not ready", async () => {
    const app: AgentFilesystemPolicy = {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: "app_project_only_v1",
      projectRoot: chatPolicy.projectRoot,
      temporaryRoot: `${ARTIFACTS}/.somic-app-runtimes/${SESSION}`,
      runtimeReadExecuteRoots: [],
      authReadRoots: [],
    };
    const remote = JSON.parse(JSON.stringify(chatPolicy).replaceAll("/app/worker-engine", "/vercel/sandbox"));
    const ready = fakeDeps();
    await hostEndChatTurn(SESSION, app, ready.deps);
    await hostEndChatTurn(SESSION, remote, ready.deps);
    const outside = fakeDeps("outside-image");
    await hostEndChatTurn(SESSION, chatPolicy, outside.deps);
    await hostEvictChatSessions([SESSION], outside.deps);
    expect([...ready.runs, ...outside.runs]).toEqual([]);
  });

  test("a failed kill rejects, so the worker keeps the pull prohibited", async () => {
    const { deps } = fakeDeps("ready", 1);
    await expect(hostEndChatTurn(SESSION, chatPolicy, deps)).rejects.toThrow("kill timed out");
  });

  test("eviction kills each session and child and removes only their temporary roots", async () => {
    const { deps, runs } = fakeDeps();
    await hostEvictChatSessions([SESSION], deps);
    const entries = (runs[0] as string[]).slice(4);
    expect(entries[0]).toBe(`${vercelChatUserForSession(SESSION).uid}:${chatPolicy.temporaryRoot}`);
    expect(entries[1]).toEndWith(`:${ARTIFACTS}/.somic-agent-children/${PROJECT}/${SESSION}/${CHILD}`);
    await hostStopProjectAppLane(PROJECT, deps);
    expect((runs[1] as string[]).slice(4)).toEqual([`${vercelAppUserForProject(PROJECT).uid}:-`]);
  });

  test("the root scripts are valid bash, refuse system uids, and remove nothing outside chat roots", async () => {
    for (const script of [HOST_CHAT_END_TURN_COMMAND, HOST_CHAT_EVICT_COMMAND]) {
      expect(await Bun.spawn(["bash", "-n", "-c", script]).exited).toBe(0);
    }
    // As a fake root with no processes left: a system uid and a foreign path are refused.
    const run = async (...args: string[]) =>
      Bun.spawn(["bash", "-ceu", `id() { echo 0; }; pgrep() { return 1; }; ${HOST_CHAT_EVICT_COMMAND}`, "x", ...args], {
        stdout: "ignore",
        stderr: "ignore",
      }).exited;
    expect(await run("1001:-")).not.toBe(0);
    expect(await run(`${vercelChatUserForSession(SESSION).uid}:/etc`)).toBe(64);
    expect(await run(`${vercelChatUserForSession(SESSION).uid}:-`)).toBe(0);
  });
});
