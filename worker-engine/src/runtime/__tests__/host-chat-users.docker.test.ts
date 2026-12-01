/**
 * Two host chats of one project run as two Linux users — for real.
 *
 * Inside the worker image (helper installed, cwd /app/worker-engine) the lane MUST be
 * ready, so a misconfigured container fails here instead of skipping; outside
 * the image (CI, native dev) it skips. The verification runner runs it from the
 * repository root:
 *
 *   docker compose build worker && docker compose run --rm --no-deps -e USE_VERCEL_SANDBOX=false \
 *     worker bun test src/runtime/__tests__/host-chat-users.docker.test.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hostAgentRuntimeReadExecuteRoots } from "@/agent/providers/filesystem-confinement.ts";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  type AgentProjectAndContextFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import { type HostChatEndDeps, hostEndChatTurn, systemHostChatEndDeps } from "@/runtime/host-chat-end.ts";
import {
  checkHostChatIsolation,
  HOST_CHAT_SETPRIV,
  type HostChatLaneState,
  systemHostChatIsolationProbe,
} from "@/runtime/host-chat-isolation.ts";
import { hostChatDropArgs, hostChatSpawnCommand, prepareHostChat } from "@/runtime/host-chat-launch.ts";

const lane: HostChatLaneState = checkHostChatIsolation(systemHostChatIsolationProbe).state;
/** The worker image: its helper is installed and the worker runs from /app/worker-engine. */
const insideImage = lane.kind !== "outside-image" && process.cwd() === "/app/worker-engine";

const PROJECT = "7a000000-0000-4000-8000-000000000001";
const OTHER_PROJECT = "7a000000-0000-4000-8000-000000000002";
const SESSIONS = ["7b000000-0000-4000-8000-000000000001", "7b000000-0000-4000-8000-000000000002"] as const;
const base = lane.kind === "ready" ? mkdtempSync("/tmp/host-chat-users-") : "/nonexistent";
const artifacts = join(base, "artifacts");
const CHAT_ENV = { PATH: "/usr/bin:/bin" };

function policy(sessionId: string, projectId = PROJECT): AgentProjectAndContextFilesystemPolicy {
  return {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: "agent_project_and_context_v1",
    projectRoot: join(artifacts, "projects", projectId),
    contextRoot: join(artifacts, ".somic-chat-contexts", projectId, `chat-${sessionId.slice(-1)}`),
    temporaryRoot: join(artifacts, ".somic-agent-turns", sessionId),
    runtimeReadExecuteRoots: hostAgentRuntimeReadExecuteRoots(),
    authReadRoots: [],
  };
}

function prepared(sessionId: string) {
  const chatPolicy = policy(sessionId);
  const principal = prepareHostChat(chatPolicy);
  if (!principal) throw new Error("host lane is not ready");
  return { chatPolicy, principal };
}

/** The full host lane: Landlock helper → setpriv → command. */
async function runAsChat(sessionId: string, script: string) {
  const { chatPolicy, principal } = prepared(sessionId);
  const child = Bun.spawn(hostChatSpawnCommand(chatPolicy, principal, "/bin/sh", ["-c", script]), {
    cwd: chatPolicy.projectRoot,
    env: { ...CHAT_ENV, HOME: chatPolicy.temporaryRoot, TMPDIR: chatPolicy.temporaryRoot },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  return { principal, exitCode, stdout: stdout.trim() };
}

/** The user layer alone (setpriv, no Landlock): proves Linux permissions separate chats by themselves. */
function runAsUserWithoutLandlock(sessionId: string, script: string): number {
  const { principal } = prepared(sessionId);
  return (
    Bun.spawnSync([HOST_CHAT_SETPRIV, ...hostChatDropArgs(principal), "--", "/bin/sh", "-c", script], {
      cwd: "/",
      env: CHAT_ENV,
      stdout: "ignore",
      stderr: "ignore",
    }).exitCode ?? 1
  );
}

afterAll(() => {
  if (lane.kind === "ready") rmSync(base, { recursive: true, force: true });
});

describe.skipIf(!insideImage)("host chat lane inside the worker image", () => {
  test("is ready (root, the eight capabilities, setpriv, Landlock)", () => {
    expect(lane).toEqual({ kind: "ready" });
  });
});

describe.skipIf(lane.kind !== "ready")("two host chats in one project", () => {
  test("run in parallel as two users who share the project and nothing else", async () => {
    chmodSync(base, 0o755);
    mkdirSync(join(artifacts, "projects", OTHER_PROJECT), { recursive: true });
    writeFileSync(join(artifacts, "projects", OTHER_PROJECT, "secret.txt"), "other project");
    const [a, b] = SESSIONS;
    await Promise.all([runAsChat(a, 'printf a > "$HOME/private.txt"'), runAsChat(b, 'printf b > "$HOME/private.txt"')]);
    // Both chats run at the same time; each records its uid and tries the sibling's private file.
    const [first, second] = await Promise.all([
      runAsChat(a, `id -u; touch shared-a.txt; sleep 1; cat ${policy(b).temporaryRoot}/private.txt`),
      runAsChat(b, `id -u; touch shared-b.txt; sleep 1; cat ${policy(a).temporaryRoot}/private.txt`),
    ]);
    const uids = [Number(first.stdout.split("\n")[0]), Number(second.stdout.split("\n")[0])];
    expect(uids).toEqual([first.principal.uid, second.principal.uid]);
    expect(uids[0]).not.toBe(uids[1]);
    for (const uid of uids) expect(uid).toBeGreaterThanOrEqual(100_000);
    expect(first.exitCode).not.toBe(0);
    expect(second.exitCode).not.toBe(0);
    for (const name of ["shared-a.txt", "shared-b.txt"]) {
      const info = statSync(join(policy(a).projectRoot, name));
      expect(info.gid).toBe(first.principal.projectGid);
      expect(info.mode & 0o060).toBe(0o060);
    }
    expect((await runAsChat(a, `cat ${join(artifacts, "projects", OTHER_PROJECT, "secret.txt")}`)).exitCode).not.toBe(
      0,
    );
    expect((await runAsChat(a, "cat /proc/1/environ")).exitCode).not.toBe(0);
    // A file the root worker writes (umask 0007, setgid tree) is writable by both chats.
    writeFileSync(join(policy(a).projectRoot, "from-worker.txt"), "worker");
    expect((await runAsChat(a, "printf a >> from-worker.txt")).exitCode).toBe(0);
    expect((await runAsChat(b, "printf b >> from-worker.txt")).exitCode).toBe(0);
  });

  test("the user layer alone keeps chats apart, without Landlock", () => {
    const [a, b] = SESSIONS;
    const projectFile = join(policy(a).projectRoot, "shared-a.txt");
    // Positive control: the same uid can read its own private file and the shared project.
    expect(runAsUserWithoutLandlock(a, `cat ${policy(a).temporaryRoot}/private.txt`)).toBe(0);
    expect(runAsUserWithoutLandlock(b, `cat ${projectFile}`)).toBe(0);
    // Sibling private roots, the worker's process env and the context root: denied by permissions alone.
    expect(runAsUserWithoutLandlock(a, `cat ${policy(b).temporaryRoot}/private.txt`)).not.toBe(0);
    expect(runAsUserWithoutLandlock(a, `ls ${policy(b).contextRoot}`)).not.toBe(0);
    expect(runAsUserWithoutLandlock(a, "cat /proc/1/environ")).not.toBe(0);
  });

  test("a subscription credential the root worker wrote is readable by its chat alone", async () => {
    const [a, b] = SESSIONS;
    // What the materializer does on host: a 0700 root, a 0600 token, both root-owned.
    const authRoot = mkdtempSync(join(base, "provider-auth-"));
    chmodSync(authRoot, 0o700);
    writeFileSync(join(authRoot, "claude-setup-token"), "token", { mode: 0o600 });
    const withAuth = { ...policy(a), authReadRoots: [authRoot] };
    const principal = prepareHostChat(withAuth);
    if (!principal) throw new Error("host lane is not ready");
    const read = Bun.spawnSync(
      hostChatSpawnCommand(withAuth, principal, "/bin/sh", ["-c", `cat ${authRoot}/claude-setup-token`]),
      { cwd: withAuth.projectRoot, env: CHAT_ENV, stdout: "pipe", stderr: "ignore" },
    );
    expect(read.stdout.toString()).toBe("token");
    expect(statSync(authRoot).uid).toBe(principal.uid);
    expect(statSync(authRoot).mode & 0o077).toBe(0);
    expect(runAsUserWithoutLandlock(b, `cat ${authRoot}/claude-setup-token`)).not.toBe(0);
  });

  test("a background process is gone after the turn ends", async () => {
    const [a] = SESSIONS;
    const started = await runAsChat(a, "sleep 999 >/dev/null 2>&1 &");
    expect(started.exitCode).toBe(0);
    const alive = () => Bun.spawnSync(["pgrep", "-U", String(started.principal.uid)]).exitCode === 0;
    expect(alive()).toBe(true);
    const deps: HostChatEndDeps = { ...systemHostChatEndDeps, artifactsRoot: artifacts };
    await hostEndChatTurn(a, policy(a), deps);
    expect(alive()).toBe(false);
  });
});
