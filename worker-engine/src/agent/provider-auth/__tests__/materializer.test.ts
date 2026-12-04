import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { renameSync, symlinkSync } from "node:fs";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_FILESYSTEM_POLICY_VERSION,
  AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
  type AgentFilesystemPolicy,
} from "@/runtime/agent-filesystem-policy.ts";
import type { RuntimeBackendKind } from "@/runtime/runtime-wire.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { ProviderSubscriptionTurnError } from "../errors.ts";
import {
  ACQUIRE_REMOTE_AUTH_LOCK_SCRIPT,
  createProviderCredentialMaterializer,
  ENSURE_REMOTE_CLAUDE_STATE_SCRIPT,
  RELEASE_REMOTE_AUTH_LOCK_SCRIPT,
  REMOVE_OWNED_REMOTE_AUTH_SCRIPT,
  RESET_REMOTE_PROVIDER_STATE_SCRIPT,
} from "../provider-credential-materializer.ts";

const SCOPE_ID = "10000000-0000-4000-8000-000000000001";
const ACCOUNT_ID = "20000000-0000-4000-8000-000000000002";
const AUTH_EPOCH = "30000000-0000-4000-8000-000000000003";
const SELECTION_ID = "40000000-0000-4000-8000-000000000004";
const roots: string[] = [];

const AUTH_JSON = {
  auth_mode: "chatgpt" as const,
  OPENAI_API_KEY: null,
  tokens: {
    id_token: "header.payload.signature",
    access_token: "access-token-long-enough",
    refresh_token: "refresh-token-long-enough",
    account_id: "provider-account",
  },
  last_refresh: "2026-08-28T12:00:00Z",
};

function marker(runtimeKind: RuntimeBackendKind) {
  return {
    version: 1 as const,
    generation: "50000000-0000-4000-8000-000000000005",
    selectionId: SELECTION_ID,
    accountId: ACCOUNT_ID,
    authEpoch: AUTH_EPOCH,
    provider: "codex" as const,
    runtimeKind,
  };
}

function turnPolicy(projectRoot: string, contextRoot: string, temporaryRoot: string): AgentFilesystemPolicy {
  return {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: AGENT_PROJECT_AND_CONTEXT_FILESYSTEM_POLICY,
    projectRoot,
    contextRoot,
    temporaryRoot,
    runtimeReadExecuteRoots: [],
    authReadRoots: [],
  };
}

async function hostTurnPolicy(root: string, temporaryRoot: string): Promise<AgentFilesystemPolicy> {
  const projectRoot = join(root, "project");
  const contextRoot = join(root, "context");
  await mkdir(projectRoot, { recursive: true });
  await mkdir(contextRoot, { recursive: true });
  return turnPolicy(projectRoot, contextRoot, temporaryRoot);
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("provider credential materializer release", () => {
  test("host release removes its auth home, the chat's provider state and output, and keeps the session root", async () => {
    const root = await mkdtemp(join(tmpdir(), "provider-auth-release-"));
    roots.push(root);
    const projectRoot = join(root, "project");
    const projectFile = join(projectRoot, "notes.txt");
    const hostAuthRoot = join(root, "auth");
    // The session root outlives the turn: the chat keeps its own files there.
    const writableStateRoot = join(root, "turn-state");
    const contextRoot = join(root, "context");
    await mkdir(projectRoot);
    await mkdir(contextRoot);
    await writeFile(projectFile, "keep me");
    // A crashed turn's provider state: materialization moves it aside as `codex.stale-<uuid>`.
    await mkdir(join(writableStateRoot, "provider-state", "codex"), { recursive: true });
    await writeFile(join(writableStateRoot, "provider-state", "codex", "auth.json"), JSON.stringify(AUTH_JSON));
    await writeFile(join(writableStateRoot, "agent-scratch.txt"), "keep me");

    const lease = await createProviderCredentialMaterializer({ hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind: "host",
      cwd: projectRoot,
      filesystemPolicy: turnPolicy(projectRoot, contextRoot, writableStateRoot),
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker("host"),
    });
    const providerStateEntries = await readdir(join(writableStateRoot, "provider-state"));
    expect(providerStateEntries.filter((name) => name.startsWith("codex.stale-"))).toHaveLength(1);
    // The CLI printed the login, and the output's own best-effort cleanup never ran.
    const output = join(writableStateRoot, "provider-output", "50000000-0000-4000-8000-0000000000e1");
    await mkdir(output, { recursive: true });
    await writeFile(join(output, "stdout"), `{"auth":${JSON.stringify(AUTH_JSON)}}\n`);

    await lease.release();
    await expect(access(lease.authHome)).rejects.toThrow();
    // Every copy of the login, the stale one included, lived in provider-state.
    await expect(access(join(writableStateRoot, "provider-state"))).rejects.toThrow();
    expect((await stat(writableStateRoot)).isDirectory()).toBe(true);
    await expect(access(join(writableStateRoot, "provider-output"))).rejects.toThrow();
    expect(await readFile(join(writableStateRoot, "agent-scratch.txt"), "utf8")).toBe("keep me");
    for (const entry of await readdir(writableStateRoot, { recursive: true, withFileTypes: true })) {
      expect(entry.name.endsWith("auth.json")).toBe(false);
      if (!entry.isFile()) continue;
      const text = await readFile(join(entry.parentPath, entry.name), "utf8");
      expect(text).not.toContain(AUTH_JSON.tokens.access_token);
      expect(text).not.toContain(AUTH_JSON.tokens.refresh_token);
    }
    expect(await readFile(projectFile, "utf8")).toBe("keep me");
  });

  test("a host turn replaces the provider state a crashed turn of its chat left behind", async () => {
    const root = await mkdtemp(join(tmpdir(), "provider-auth-crash-residue-"));
    roots.push(root);
    const hostAuthRoot = join(root, "auth");
    // The chat's temp root outlives a worker that died before release.
    const writableStateRoot = join(root, "turn-state");
    const leftover = join(writableStateRoot, "provider-state", "codex");
    await mkdir(join(leftover, "sessions"), { recursive: true });
    await writeFile(join(leftover, "auth.json"), JSON.stringify({ stale: true }));
    await writeFile(join(writableStateRoot, "agent-scratch.txt"), "keep me");

    const lease = await createProviderCredentialMaterializer({ hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind: "host",
      cwd: root,
      filesystemPolicy: await hostTurnPolicy(root, writableStateRoot),
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker("host"),
    });

    expect(JSON.parse(await readFile(join(leftover, "auth.json"), "utf8"))).toEqual(AUTH_JSON);
    // The stale sessions directory was moved aside; sessions now links to the chat's.
    expect((await lstat(join(leftover, "sessions"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(writableStateRoot, "agent-scratch.txt"), "utf8")).toBe("keep me");
    await lease.release();
  });

  test("a host turn refuses a provider-state link planted in the chat's temp root and keeps its target", async () => {
    const root = await mkdtemp(join(tmpdir(), "provider-auth-planted-link-"));
    roots.push(root);
    const writableStateRoot = join(root, "turn-state");
    const victim = join(root, "victim");
    await mkdir(join(victim, "codex"), { recursive: true });
    await writeFile(join(victim, "codex", "keep.txt"), "safe");
    await mkdir(writableStateRoot);
    await symlink(victim, join(writableStateRoot, "provider-state"));

    await expect(
      createProviderCredentialMaterializer({ hostAuthRoot: join(root, "auth") }).materialize({
        provider: "codex",
        scopeId: SCOPE_ID,
        runtimeKind: "host",
        cwd: root,
        filesystemPolicy: await hostTurnPolicy(root, writableStateRoot),
        sandbox: null,
        credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
        marker: marker("host"),
      }),
    ).rejects.toMatchObject({ code: "materialize_failed" });
    expect(await readFile(join(victim, "codex", "keep.txt"), "utf8")).toBe("safe");
  });

  test("a provider-state link swapped in after the check never steers the worker outside", async () => {
    const root = await mkdtemp(join(tmpdir(), "provider-auth-swapped-link-"));
    roots.push(root);
    const writableStateRoot = join(root, "turn-state");
    const victim = join(root, "victim");
    await mkdir(join(victim, "codex"), { recursive: true });
    await writeFile(join(victim, "codex", "keep.txt"), "safe");
    await mkdir(join(writableStateRoot, "provider-state", "codex"), { recursive: true });
    await writeFile(join(writableStateRoot, "provider-state", "codex", "auth.json"), "stale");

    const lease = await createProviderCredentialMaterializer({
      hostAuthRoot: join(root, "auth"),
      // The agent renames the checked directory away and plants a link in its place.
      onProviderStatePinned: async () => {
        await rename(join(writableStateRoot, "provider-state"), join(writableStateRoot, "moved"));
        await symlink(victim, join(writableStateRoot, "provider-state"));
      },
    }).materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind: "host",
      cwd: root,
      filesystemPolicy: await hostTurnPolicy(root, writableStateRoot),
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker("host"),
    });

    expect(await readdir(join(victim, "codex"))).toEqual(["keep.txt"]);
    expect(JSON.parse(await readFile(join(writableStateRoot, "moved", "codex", "auth.json"), "utf8"))).toEqual(
      AUTH_JSON,
    );
    // The release removes the planted link without following it, and reports the swap.
    await expect(lease.release()).rejects.toThrow("replaced by a symlink");
    expect(await readFile(join(victim, "codex", "keep.txt"), "utf8")).toBe("safe");
    await expect(lstat(join(writableStateRoot, "provider-state"))).rejects.toThrow();
    await lease.release();
    expect(await readFile(join(victim, "codex", "keep.txt"), "utf8")).toBe("safe");
  });

  test("host release rejects a replaced auth-root symlink without touching its target", async () => {
    const root = await mkdtemp(join(tmpdir(), "provider-auth-symlink-"));
    roots.push(root);
    const hostAuthRoot = join(root, "auth");
    const victim = join(root, "victim");
    await mkdir(victim);
    await writeFile(join(victim, "keep.txt"), "safe");
    const lease = await createProviderCredentialMaterializer({ hostAuthRoot }).materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind: "host",
      cwd: root,
      sandbox: null,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker("host"),
    });
    await rm(lease.authHome, { recursive: true });
    await symlink(victim, lease.authHome);

    await expect(lease.release()).rejects.toThrow("replaced by a symlink");
    expect(await readFile(join(victim, "keep.txt"), "utf8")).toBe("safe");
    await expect(access(lease.authHome)).rejects.toThrow();
  });

  test.each([
    "vercel",
    "digitalocean",
  ] as const)("applies the %s backend-specific release contract", async (runtimeKind) => {
    const commands: Array<{ command: string; args: string[] }> = [];
    const removals: Array<{ path: string; root: string; stopOwner: boolean }> = [];
    let egressRestores = 0;
    const sandbox = {
      name: `${runtimeKind}-sandbox`,
      workspaceRoot: "/runtime/task",
      isPersistent: true,
      allowProviderEgress: async () => ({
        restore: async () => {
          egressRestores += 1;
        },
      }),
      writePrivateAuthFile: async () => undefined,
      removePrivateAuthHome: async (path: string, root: string, options: { stopOwner: boolean }) => {
        removals.push({ path, root, stopOwner: options.stopOwner });
      },
      writeFile: async () => undefined,
      readFile: async () => null,
      removeFile: async () => undefined,
      exists: async () => false,
      mkdir: async () => undefined,
      runCommand: async (command: string, args: string[]) => {
        commands.push({ command, args });
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      runCommandDetached: async () => {
        throw new Error("not used");
      },
      stop: async () => undefined,
      destroy: async () => undefined,
      extendTimeout: async () => undefined,
      getActiveCpuUsageMs: () => null,
    } as never as SandboxHandle;
    const lease = await createProviderCredentialMaterializer().materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind,
      cwd: "/runtime/task/project",
      sandbox,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker(runtimeKind),
    });

    const commandsBeforeRelease = commands.length;
    if (runtimeKind === "vercel") {
      await expect(lease.release()).rejects.toThrow(
        "Vercel provider credentials require permanent runtime destruction",
      );
      await lease.releaseAfterProcessGenerationEmpty();
    } else {
      await lease.release();
    }
    const releaseCommands = commands.slice(commandsBeforeRelease);
    const home = `/tmp/awesomic-provider-auth/${SCOPE_ID}/${marker(runtimeKind).generation}`;
    expect(egressRestores).toBe(1);
    // Both runtimes take one lock per session, then remove this session's auth and read it back.
    expect(commands[0]?.args[2]).toBe(`/tmp/awesomic-provider-auth/${SCOPE_ID}.lock`);
    if (runtimeKind === "vercel") {
      // The chat owns its session auth directory: the backend stops the chat and
      // deletes as it. Root never runs the recursive removal script there.
      expect(removals).toEqual([{ path: home, root: "/tmp/awesomic-provider-auth", stopOwner: true }]);
      expect(commands.some((command) => command.args[1] === REMOVE_OWNED_REMOTE_AUTH_SCRIPT)).toBe(false);
      expect(releaseCommands).toHaveLength(1);
    } else {
      expect(removals).toEqual([]);
      expect(releaseCommands).toHaveLength(2);
      expect(releaseCommands[0]?.args).toEqual([
        "-e",
        REMOVE_OWNED_REMOTE_AUTH_SCRIPT,
        home,
        "/tmp/awesomic-provider-auth",
      ]);
    }
    const lockRelease = releaseCommands.at(-1);
    expect(lockRelease?.args[1]).toBe(RELEASE_REMOTE_AUTH_LOCK_SCRIPT);
    expect(lockRelease?.args[2]).toBe(`/tmp/awesomic-provider-auth/${SCOPE_ID}.lock`);
  });

  test("a Vercel release before any credential is written deletes as the chat without stopping it", async () => {
    const removals: boolean[] = [];
    const sandbox = {
      name: "vercel-early-release",
      workspaceRoot: "/runtime/task",
      isPersistent: true,
      writePrivateAuthFile: async () => undefined,
      removePrivateAuthHome: async (_path: string, _root: string, options: { stopOwner: boolean }) => {
        removals.push(options.stopOwner);
      },
      writeFile: async () => undefined,
      readFile: async () => null,
      removeFile: async () => undefined,
      exists: async () => false,
      mkdir: async () => undefined,
      // The session lock is held by another live turn of the same chat.
      runCommand: async () => ({ exitCode: 5, stdout: "", stderr: "" }),
      runCommandDetached: async () => {
        throw new Error("not used");
      },
      stop: async () => undefined,
      destroy: async () => undefined,
      extendTimeout: async () => undefined,
      getActiveCpuUsageMs: () => null,
    } as never as SandboxHandle;
    await expect(
      createProviderCredentialMaterializer().materialize({
        provider: "codex",
        scopeId: SCOPE_ID,
        runtimeKind: "vercel",
        cwd: "/runtime/task/project",
        sandbox,
        credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
        marker: marker("vercel"),
      }),
    ).rejects.toBeInstanceOf(ProviderSubscriptionTurnError);
    // That other turn keeps running: nothing of ours was written, so nothing is killed.
    expect(removals).toEqual([false]);
  });

  test("a Vercel release whose removal is not read back stays unproven", async () => {
    let removals = 0;
    const sandbox = {
      name: "vercel-unproven-release",
      workspaceRoot: "/runtime/task",
      isPersistent: true,
      writePrivateAuthFile: async () => undefined,
      removePrivateAuthHome: async () => {
        removals += 1;
        throw new Error("Remote provider auth release failed");
      },
      writeFile: async () => undefined,
      readFile: async () => null,
      removeFile: async () => undefined,
      exists: async () => false,
      mkdir: async () => undefined,
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runCommandDetached: async () => {
        throw new Error("not used");
      },
      stop: async () => undefined,
      destroy: async () => undefined,
      extendTimeout: async () => undefined,
      getActiveCpuUsageMs: () => null,
    } as never as SandboxHandle;
    const lease = await createProviderCredentialMaterializer().materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind: "vercel",
      cwd: "/runtime/task/project",
      sandbox,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker("vercel"),
    });
    await expect(lease.releaseAfterProcessGenerationEmpty()).rejects.toThrow("Remote provider auth release failed");
    await expect(lease.releaseAfterProcessGenerationEmpty()).rejects.toThrow();
    expect(removals).toBe(2);
  });

  test.each([
    "vercel",
    "digitalocean",
  ] as const)("a %s turn clears its chat's leftover provider state before writing the login copy", async (runtimeKind) => {
    const calls: string[] = [];
    const sandbox = {
      name: `${runtimeKind}-crash-residue`,
      workspaceRoot: "/runtime/task",
      isPersistent: true,
      writePrivateAuthFile: async (path: string) => void calls.push(`private ${path}`),
      removePrivateAuthHome: async () => undefined,
      writeFile: async (path: string) => void calls.push(`write ${path}`),
      readFile: async () => null,
      removeFile: async () => undefined,
      exists: async () => false,
      mkdir: async (path: string) => void calls.push(`mkdir ${path}`),
      runCommand: async (command: string, args: string[]) => {
        if (command === "bun" && args[1] === RESET_REMOTE_PROVIDER_STATE_SCRIPT) {
          calls.push(`reset ${args[2]}/provider-state/${args[3]} -> ${args[4]?.replace(/[0-9a-f-]{36}$/, "<uuid>")}`);
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      runCommandDetached: async () => {
        throw new Error("not used");
      },
      stop: async () => undefined,
      destroy: async () => undefined,
      extendTimeout: async () => undefined,
      getActiveCpuUsageMs: () => null,
    } as never as SandboxHandle;
    await createProviderCredentialMaterializer().materialize({
      provider: "codex",
      scopeId: SCOPE_ID,
      runtimeKind,
      cwd: "/runtime/task/project",
      filesystemPolicy: turnPolicy("/runtime/task/project", "/runtime/task/context", "/runtime/task/turn-state"),
      sandbox,
      exclusiveRuntimeLease: true,
      credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
      marker: marker(runtimeKind),
    });
    const providerState = "/runtime/task/turn-state/provider-state/codex";
    const touched = calls.filter((call) => call.includes(providerState));
    expect(touched[0]).toBe(`reset ${providerState} -> codex.stale-<uuid>`);
    expect(touched.at(-1)).toBe(`write ${providerState}/auth.json`);
    expect(touched.filter((call) => call.startsWith("reset "))).toHaveLength(1);
  });

  test("a remote turn stops when its chat's leftover provider state cannot be cleared", async () => {
    let writes = 0;
    const sandbox = {
      name: "vercel-residue-stuck",
      workspaceRoot: "/runtime/task",
      isPersistent: true,
      writePrivateAuthFile: async () => {
        writes += 1;
      },
      removePrivateAuthHome: async () => undefined,
      writeFile: async () => {
        writes += 1;
      },
      readFile: async () => null,
      removeFile: async () => undefined,
      exists: async () => false,
      mkdir: async () => undefined,
      runCommand: async (_command: string, args: string[]) => ({
        exitCode: args[1] === RESET_REMOTE_PROVIDER_STATE_SCRIPT ? 3 : 0,
        stdout: "",
        stderr: "",
      }),
      runCommandDetached: async () => {
        throw new Error("not used");
      },
      stop: async () => undefined,
      destroy: async () => undefined,
      extendTimeout: async () => undefined,
      getActiveCpuUsageMs: () => null,
    } as never as SandboxHandle;
    await expect(
      createProviderCredentialMaterializer().materialize({
        provider: "codex",
        scopeId: SCOPE_ID,
        runtimeKind: "digitalocean",
        cwd: "/runtime/task/project",
        filesystemPolicy: turnPolicy("/runtime/task/project", "/runtime/task/context", "/runtime/task/turn-state"),
        sandbox,
        exclusiveRuntimeLease: true,
        credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
        marker: marker("digitalocean"),
      }),
    ).rejects.toMatchObject({ code: "materialize_failed" });
    expect(writes).toBe(0);
  });

  test("marks a Vercel sandbox for containment when setup fails after private auth is written", async () => {
    let privateWrites = 0;
    let egressRestores = 0;
    const sandbox = {
      name: "vercel-partial-materialization",
      workspaceRoot: "/runtime/task",
      isPersistent: true,
      allowProviderEgress: async () => ({
        restore: async () => {
          egressRestores += 1;
        },
      }),
      writePrivateAuthFile: async () => {
        privateWrites += 1;
      },
      writeFile: async () => {
        throw new Error("synthetic writable auth copy failure");
      },
      readFile: async () => null,
      removeFile: async () => undefined,
      exists: async () => false,
      mkdir: async () => undefined,
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      runCommandDetached: async () => {
        throw new Error("not used");
      },
      stop: async () => undefined,
      destroy: async () => undefined,
      extendTimeout: async () => undefined,
      getActiveCpuUsageMs: () => null,
    } as never as SandboxHandle;

    let failure: unknown;
    try {
      await createProviderCredentialMaterializer().materialize({
        provider: "codex",
        scopeId: SCOPE_ID,
        runtimeKind: "vercel",
        cwd: "/runtime/task/project",
        filesystemPolicy: turnPolicy("/runtime/task/project", "/runtime/task/context", "/runtime/task/turn-state"),
        sandbox,
        credential: { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON },
        marker: marker("vercel"),
      });
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ProviderSubscriptionTurnError);
    expect((failure as ProviderSubscriptionTurnError).releaseBlocked).toBe(true);
    expect((failure as ProviderSubscriptionTurnError).retryCredentialRelease).toBeFunction();
    expect(privateWrites).toBe(1);
    expect(egressRestores).toBe(1);
  });
});

describe("remote provider auth lock on a re-sent command", () => {
  async function acquire(lockPath: string, ownerToken: string): Promise<number> {
    const expiresAt = String(Date.now() + 60_000);
    const child = Bun.spawn(
      ["bun", "-e", ACQUIRE_REMOTE_AUTH_LOCK_SCRIPT, lockPath, expiresAt, SCOPE_ID, ownerToken, "0"],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    return child.exited;
  }
  async function release(lockPath: string, ownerToken: string): Promise<number> {
    const child = Bun.spawn(["bun", "-e", RELEASE_REMOTE_AUTH_LOCK_SCRIPT, lockPath, ownerToken], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return child.exited;
  }

  test("the same acquire or release run twice succeeds; another owner is still refused", async () => {
    // The Vercel SDK re-sends POST /cmd after a gateway error or a dropped
    // connection even when the first request ran, so one acquire can run twice.
    const root = await mkdtemp(join(tmpdir(), "remote-auth-lock-"));
    roots.push(root);
    const lockPath = join(root, "auth", `${SCOPE_ID}.lock`);
    const ownerToken = "70000000-0000-4000-8000-000000000007";

    expect(await acquire(lockPath, ownerToken)).toBe(0);
    const owner = await readFile(join(lockPath, "owner.json"), "utf8");
    expect(await acquire(lockPath, ownerToken)).toBe(0);
    expect(await readFile(join(lockPath, "owner.json"), "utf8")).toBe(owner);

    expect(await acquire(lockPath, "80000000-0000-4000-8000-000000000008")).toBe(5);
    expect(await readFile(join(lockPath, "owner.json"), "utf8")).toBe(owner);

    // Another turn's token never releases it; the owner's release, run twice, succeeds both times.
    expect(await release(lockPath, "80000000-0000-4000-8000-000000000008")).toBe(6);
    expect(await readFile(join(lockPath, "owner.json"), "utf8")).toBe(owner);
    expect(await release(lockPath, ownerToken)).toBe(0);
    await expect(access(lockPath)).rejects.toThrow();
    expect(await release(lockPath, ownerToken)).toBe(0);
  });
});

describe("remote provider state reset after a crashed turn", () => {
  const stale = "codex.stale-60000000-0000-4000-8000-000000000006";
  async function reset(stateRoot: string, provider = "codex", staleName = stale): Promise<number> {
    const child = Bun.spawn(["bun", "-e", RESET_REMOTE_PROVIDER_STATE_SCRIPT, stateRoot, provider, staleName], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return child.exited;
  }

  test("moves the leftover aside inside the chat's temp root and creates nothing", async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "remote-state-reset-"));
    roots.push(stateRoot);
    await mkdir(join(stateRoot, "provider-state", "codex"), { recursive: true });
    await writeFile(join(stateRoot, "provider-state", "codex", "auth.json"), "stale");

    expect(await reset(stateRoot)).toBe(0);
    expect(await readdir(join(stateRoot, "provider-state"))).toEqual([stale]);
    expect(await readFile(join(stateRoot, "provider-state", stale, "auth.json"), "utf8")).toBe("stale");
  });

  test("a chat with no provider state left has nothing to reset", async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "remote-state-none-"));
    roots.push(stateRoot);
    expect(await reset(stateRoot)).toBe(0);
    expect(await readdir(stateRoot)).toEqual([]);
  });

  test("a planted provider-state link is refused and its target keeps its codex directory", async () => {
    const base = await mkdtemp(join(tmpdir(), "remote-state-link-"));
    roots.push(base);
    const stateRoot = join(base, "turn-state");
    const otherChat = join(base, "other-chat-provider-state");
    await mkdir(join(otherChat, "codex"), { recursive: true });
    await writeFile(join(otherChat, "codex", "auth.json"), "another chat's login");
    await mkdir(stateRoot);
    await symlink(otherChat, join(stateRoot, "provider-state"));

    expect(await reset(stateRoot)).toBe(3);
    expect(await readdir(otherChat)).toEqual(["codex"]);
    expect(await readFile(join(otherChat, "codex", "auth.json"), "utf8")).toBe("another chat's login");
  });

  test("refuses a provider or aside name outside the closed set", async () => {
    const stateRoot = await mkdtemp(join(tmpdir(), "remote-state-args-"));
    roots.push(stateRoot);
    expect(await reset(stateRoot, "../../etc")).toBe(2);
    expect(await reset(stateRoot, "codex", "../escape")).toBe(2);
    expect(await reset(stateRoot, "codex", "claude.stale-60000000-0000-4000-8000-000000000006")).toBe(2);
  });
});

describe("remote Claude session state setup", () => {
  async function ensureState(home: string, root: string, processUid?: number): Promise<number> {
    // A different process uid stands in for a state root another user (a chat) created.
    const prefix = processUid === undefined ? "" : `process.getuid = () => ${processUid};\n`;
    const child = Bun.spawn(["bun", "-e", `${prefix}${ENSURE_REMOTE_CLAUDE_STATE_SCRIPT}`, home, root], {
      stdout: "pipe",
      stderr: "pipe",
    });
    return child.exited;
  }

  test("refuses a state root this process does not own, before creating anything in it", async () => {
    const base = await mkdtemp(join(tmpdir(), "claude-state-owner-"));
    roots.push(base);
    const root = join(base, "state");
    await mkdir(root);
    await chmod(root, 0o711);
    const home = join(root, SCOPE_ID);

    expect(await ensureState(home, root, (process.getuid?.() ?? 0) + 4242)).toBe(3);
    await expect(access(home)).rejects.toThrow();
  });

  test("keeps the traversable root mode and makes the session directories private", async () => {
    const base = await mkdtemp(join(tmpdir(), "claude-state-modes-"));
    roots.push(base);
    const root = join(base, "state");
    await mkdir(root);
    // chmod, not mkdir's mode: mkdir is filtered by the umask (CI runners use 077).
    await chmod(root, 0o711);
    const home = join(root, SCOPE_ID);

    expect(await ensureState(home, root)).toBe(0);
    expect((await stat(root)).mode & 0o777).toBe(0o711);
    expect((await stat(home)).mode & 0o777).toBe(0o700);
    expect((await stat(join(home, ".claude"))).mode & 0o777).toBe(0o700);
  });

  test("a link planted for the config directory is refused, never followed", async () => {
    const base = await mkdtemp(join(tmpdir(), "claude-state-link-"));
    roots.push(base);
    const root = join(base, "state");
    const outside = join(base, "outside");
    await mkdir(join(root, SCOPE_ID), { recursive: true });
    await mkdir(outside);
    // Exact modes whatever the umask, so a followed link's chmod to 0o700 shows.
    await chmod(root, 0o711);
    await chmod(join(root, SCOPE_ID), 0o700);
    await chmod(outside, 0o755);
    await symlink(outside, join(root, SCOPE_ID, ".claude"));

    // 1 is bun's exit for an uncaught error, here the O_NOFOLLOW open refusing the link;
    // 2 and 3 are the script's own refusals, which would mean the fixture was refused instead.
    expect(await ensureState(join(root, SCOPE_ID), root)).toBe(1);
    expect((await stat(outside)).mode & 0o777).toBe(0o755);
  });
});

/**
 * The host roots are fixed names in the shared system temp directory, and the
 * auth root's name is a wire contract with the runner (`RUNTIME_PROVIDER_AUTH_ROOT`),
 * so they cannot move per user. Another host user can create the name first; the
 * worker must prove a root is its own and private before a credential lands
 * below it, and must create this turn's directory through the checked root.
 */
describe("host provider-auth root ownership", () => {
  const CLAUDE_TOKEN = "claude-setup-token-long-enough";

  function hostMaterialize(
    deps: Parameters<typeof createProviderCredentialMaterializer>[0],
    provider: "codex" | "claude" = "codex",
    generation = marker("host").generation,
  ) {
    return createProviderCredentialMaterializer(deps).materialize({
      provider,
      scopeId: SCOPE_ID,
      runtimeKind: "host",
      cwd: tmpdir(),
      sandbox: null,
      credential:
        provider === "codex"
          ? { bundle_version: 1, provider: "codex", auth_json: AUTH_JSON }
          : { bundle_version: 1, provider: "claude", setup_token: CLAUDE_TOKEN },
      marker: { ...marker("host"), provider, generation },
    });
  }

  async function base(prefix: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  }

  test("refuses a root another host user owns, leaves its mode alone and writes nothing in it", async () => {
    const root = await base("provider-auth-foreign-");
    const hostAuthRoot = join(root, "auth");
    await mkdir(hostAuthRoot);
    await chmod(hostAuthRoot, 0o700);
    // A different process uid stands in for the worker; the root on disk then belongs to someone else.
    const realGetuid = process.getuid;
    const workerUid = (realGetuid?.() ?? 0) + 4242;
    process.getuid = () => workerUid;
    try {
      await expect(hostMaterialize({ hostAuthRoot })).rejects.toMatchObject({ code: "materialize_failed" });
    } finally {
      process.getuid = realGetuid;
    }
    expect(await readdir(hostAuthRoot)).toEqual([]);
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(0o700);
  });

  test.each([
    ["0770", 0o770],
    ["0750", 0o750],
    ["0707", 0o707],
    ["0711", 0o711],
    ["0705", 0o705],
    ["0703", 0o703],
    ["0777", 0o777],
  ] as const)("refuses an owned root open to other users (mode %s) instead of narrowing it", async (_label, mode) => {
    const root = await base("provider-auth-open-mode-");
    const hostAuthRoot = join(root, "auth");
    await mkdir(hostAuthRoot);
    await chmod(hostAuthRoot, mode);
    await expect(hostMaterialize({ hostAuthRoot })).rejects.toMatchObject({ code: "materialize_failed" });
    expect(await readdir(hostAuthRoot)).toEqual([]);
    // Left exactly as found: a mode another user could already use is reported, not repaired.
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(mode);
  });

  test("refuses a Claude session-state root open to other users and rolls back the credential", async () => {
    const root = await base("provider-auth-claude-open-");
    const hostAuthRoot = join(root, "auth");
    const hostClaudeStateRoot = join(root, "claude-state");
    await mkdir(hostClaudeStateRoot);
    await chmod(hostClaudeStateRoot, 0o777);
    await expect(hostMaterialize({ hostAuthRoot, hostClaudeStateRoot }, "claude")).rejects.toMatchObject({
      code: "materialize_failed",
    });
    expect(await readdir(hostClaudeStateRoot)).toEqual([]);
    expect(await readdir(hostAuthRoot)).toEqual([]);
  });

  test("refuses a root that is a link and never touches its target", async () => {
    const root = await base("provider-auth-root-link-");
    const victim = join(root, "victim");
    await mkdir(victim);
    // The worker's own private directory, so only the no-follow open can refuse the link:
    // the owner and mode checks would pass on the target.
    await chmod(victim, 0o700);
    const hostAuthRoot = join(root, "auth");
    await symlink(victim, hostAuthRoot);
    let rootAccepted = false;
    await expect(
      hostMaterialize({
        hostAuthRoot,
        onHostRoot: () => {
          rootAccepted = true;
        },
      }),
    ).rejects.toMatchObject({ code: "materialize_failed" });
    expect(rootAccepted).toBe(false);
    expect(await readdir(victim)).toEqual([]);
    expect((await stat(victim)).mode & 0o777).toBe(0o700);
  });

  test("a root swapped for a link after its check never receives the credential", async () => {
    const root = await base("provider-auth-root-swap-");
    const hostAuthRoot = join(root, "auth");
    const checked = join(root, "checked");
    const attacker = join(root, "attacker");
    await mkdir(attacker);
    await chmod(attacker, 0o700);
    await expect(
      hostMaterialize({
        hostAuthRoot,
        // Between the root check and this turn's directory, the name is swapped for a link.
        onHostRoot: () => {
          renameSync(hostAuthRoot, checked);
          symlinkSync(attacker, hostAuthRoot);
        },
      }),
    ).rejects.toMatchObject({ code: "materialize_failed" });
    expect(await readdir(attacker)).toEqual([]);
    // The directory made through the checked root was rolled back through it too.
    expect(await readdir(checked)).toEqual([]);
  });

  test("refuses a pre-created turn directory and keeps what is in it", async () => {
    const root = await base("provider-auth-precreated-");
    const hostAuthRoot = join(root, "auth");
    const generation = marker("host").generation;
    await mkdir(join(hostAuthRoot, generation), { recursive: true });
    await chmod(hostAuthRoot, 0o700);
    await writeFile(join(hostAuthRoot, generation, "sentinel.txt"), "owned by the prior creator");
    await expect(hostMaterialize({ hostAuthRoot })).rejects.toMatchObject({ code: "materialize_failed" });
    await expect(access(join(hostAuthRoot, generation, "auth.json"))).rejects.toThrow();
    expect(await readFile(join(hostAuthRoot, generation, "sentinel.txt"), "utf8")).toBe("owned by the prior creator");
  });

  // Issue #8: the self-hosted prepare step runs `chmod o+x,go-rw` on the parent of
  // every handed-over auth path, so after the first turn both fixed roots are 0701.
  test.each([
    "codex",
    "claude",
  ] as const)("a second %s host turn materializes after prepare made the roots searchable (0701)", async (provider) => {
    const root = await base(`provider-auth-second-turn-${provider}-`);
    const hostAuthRoot = join(root, "auth");
    const hostClaudeStateRoot = join(root, "claude-state");
    const first = await hostMaterialize({ hostAuthRoot, hostClaudeStateRoot }, provider);
    // Exactly what HOST_CHAT_PREPARE_COMMAND runs on each auth path's parent.
    for (const dir of [hostAuthRoot, hostClaudeStateRoot]) {
      if (
        await access(dir).then(
          () => true,
          () => false,
        )
      )
        execFileSync("chmod", ["o+x,go-rw", dir]);
    }
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(0o701);
    // The first chat is still running while the next turn starts.
    const second = await hostMaterialize(
      { hostAuthRoot, hostClaudeStateRoot },
      provider,
      "60000000-0000-4000-8000-000000000006",
    );
    // The running chat keeps its way in: the root is not narrowed back to 0700.
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(0o701);
    expect(second.authHome).toBe(join(hostAuthRoot, "60000000-0000-4000-8000-000000000006"));
    expect((await lstat(second.authHome)).mode & 0o777).toBe(0o700);
    await second.release();
    await first.release();
  });

  test("repairs an owner-narrow root that prepare made searchable to 0701, keeping o+x", async () => {
    const root = await base("provider-auth-narrow-searchable-");
    const hostAuthRoot = join(root, "auth");
    await mkdir(hostAuthRoot);
    await chmod(hostAuthRoot, 0o501);
    const lease = await hostMaterialize({ hostAuthRoot });
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(0o701);
    await lease.release();
  });

  test("repairs an owned root the umask left owner-only but narrower than 0700", async () => {
    const root = await base("provider-auth-narrow-");
    const hostAuthRoot = join(root, "auth");
    await mkdir(hostAuthRoot);
    await chmod(hostAuthRoot, 0o500);
    const lease = await hostMaterialize({ hostAuthRoot });
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(0o700);
    await lease.release();
  });

  test.each([
    ["setgid", 0o2700],
    ["sticky", 0o1700],
  ] as const)("clears the %s bit on an owned private root", async (_label, mode) => {
    const root = await base("provider-auth-special-bits-");
    const hostAuthRoot = join(root, "auth");
    await mkdir(hostAuthRoot);
    await chmod(hostAuthRoot, mode);
    const lease = await hostMaterialize({ hostAuthRoot });
    expect((await lstat(hostAuthRoot)).mode & 0o7777).toBe(0o700);
    await lease.release();
  });

  test.each(["codex", "claude"] as const)("a %s host turn keeps every credential path private", async (provider) => {
    const root = await base(`provider-auth-happy-${provider}-`);
    const hostAuthRoot = join(root, "auth");
    const hostClaudeStateRoot = join(root, "claude-state");
    const lease = await hostMaterialize({ hostAuthRoot, hostClaudeStateRoot }, provider);
    const credentialName = provider === "codex" ? "auth.json" : "claude-setup-token";
    const credentialFile = join(lease.authHome, credentialName);
    expect(lease.authHome).toBe(join(hostAuthRoot, marker("host").generation));
    expect((await lstat(hostAuthRoot)).mode & 0o777).toBe(0o700);
    expect((await lstat(lease.authHome)).mode & 0o777).toBe(0o700);
    expect((await lstat(credentialFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(lease.authHome)).toEqual([credentialName]);
    if (provider === "codex") {
      expect(JSON.parse(await readFile(credentialFile, "utf8"))).toEqual(AUTH_JSON);
      expect(lease.adapterInput.providerEnv).toEqual({ CODEX_HOME: lease.authHome });
    } else {
      expect(await readFile(credentialFile, "utf8")).toBe(CLAUDE_TOKEN);
      const sessionHome = join(hostClaudeStateRoot, SCOPE_ID);
      for (const directory of [hostClaudeStateRoot, sessionHome, join(sessionHome, ".claude")]) {
        expect((await lstat(directory)).mode & 0o777).toBe(0o700);
      }
      expect(Object.values(lease.adapterInput.providerEnv).sort()).toEqual(
        [credentialFile, sessionHome, join(sessionHome, ".claude")].sort(),
      );
    }
    await lease.release();
    await expect(access(lease.authHome)).rejects.toThrow();
  });
});
