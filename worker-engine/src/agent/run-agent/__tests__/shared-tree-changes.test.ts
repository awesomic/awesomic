/**
 * What a shared-tree sub-agent changed is read from the tree itself, so a shell
 * write (`printf > notes/from-codex.md`), which no write tool reports, still
 * reaches the parent turn's manifest and the `files_changed` the caller reads.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTurnAgentCallRunner } from "@/agent/agent-call/turn-runner.ts";
import { prepareSharedTreeChildRoots, SHARED_TREE_HAND_BACK_SCRIPT } from "@/agent/agent-call/workspace-isolation.ts";
import type { NormalizedEvent } from "@/agent/providers/normalized-event.ts";
import type { AgentProvider, ProviderRunOpts } from "@/agent/providers/provider.ts";
import { AGENT_FILESYSTEM_POLICY_VERSION } from "@/runtime/agent-filesystem-policy.ts";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { vercelChatPrincipalForPolicy } from "@/sandbox/backends/vercel-chat-principal.ts";

const PROJECT = "11111111-1111-4111-8111-111111111111";
const SESSION = "33333333-3333-4333-8333-333333333333";
const CHILD = "22222222-2222-4222-8222-222222222222";

function policyUnder(workspace: string) {
  const childRoot = join(workspace, "artifacts/.somic-agent-children", PROJECT, SESSION, CHILD);
  return {
    childRoot,
    policy: {
      version: AGENT_FILESYSTEM_POLICY_VERSION,
      kind: "agent_project_and_context_v1" as const,
      projectRoot: join(workspace, "artifacts/projects", PROJECT),
      contextRoot: join(childRoot, "context"),
      temporaryRoot: join(childRoot, "temporary"),
      runtimeReadExecuteRoots: [],
      authReadRoots: [],
    },
  };
}

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("shared-tree sub-agent changes", () => {
  test("without a child uid of its own (host, DigitalOcean) nothing is claimed by scan", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "run-agent-changes-"));
    dirs.push(workspace);
    const { policy, childRoot } = policyUnder(workspace);
    await mkdir(policy.projectRoot, { recursive: true });
    const roots = await prepareSharedTreeChildRoots({ filesystemPolicy: policy, ownership: null });
    await writeFile(join(policy.projectRoot, "anyone.md"), "x");
    // One uid writes for every chat there, so a tree change cannot be pinned on the child.
    expect(await roots.changedFiles()).toEqual([]);
    await roots.cleanup();
    expect(existsSync(childRoot)).toBe(false);
    // Only the child's own roots go; the shared project stays.
    expect(existsSync(join(policy.projectRoot, "anyone.md"))).toBe(true);
  });

  test("in a sandbox: a no-follow find for files the child's uid owns, newer than its start marker", async () => {
    const { policy, childRoot } = policyUnder("/vercel/sandbox");
    const commands: string[] = [];
    const sandbox = {
      async mkdir() {},
      async runCommand(_command: string, args: string[]) {
        const script = args[1] ?? "";
        commands.push(script);
        if (script.startsWith("find ")) {
          return {
            exitCode: 0,
            stdout: `${policy.projectRoot}/notes/from-codex.md\0${policy.projectRoot}/a.html\0/elsewhere/x\0`,
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as SandboxHandle;

    const roots = await prepareSharedTreeChildRoots({
      sandbox,
      filesystemPolicy: policy,
      ownership: { childUid: 123456, parentUid: 654321, projectGid: 777 },
    });
    expect(await roots.changedFiles()).toEqual(["a.html", "notes/from-codex.md"]);
    const scan = commands.find((command) => command.startsWith("find "));
    expect(scan).toContain(`find -P '${policy.projectRoot}' -xdev`);
    expect(scan).toContain(`-type f -uid 123456 -newer '${childRoot}/started'`);
    expect(scan).toContain("-name '.git' -o -name 'node_modules'");
    expect(commands).toContain(`: > '${childRoot}/started'`);
  });

  test("in a sandbox: hand-back runs the root-lane script with the child, parent and group ids and the scanned paths", async () => {
    const { policy } = policyUnder("/vercel/sandbox");
    const calls: string[][] = [];
    const sandbox = {
      async mkdir() {},
      async runCommand(command: string, args: string[]) {
        calls.push([command, ...args]);
        return { exitCode: 0, stdout: command.endsWith("python3") ? "a.html\n" : "", stderr: "" };
      },
    } as unknown as SandboxHandle;
    const roots = await prepareSharedTreeChildRoots({
      sandbox,
      filesystemPolicy: policy,
      ownership: { childUid: 123456, parentUid: 654321, projectGid: 777 },
    });
    expect(await roots.handBack(["a.html", "notes/b.md"])).toEqual(["a.html"]);
    expect(calls.at(-1)).toEqual([
      "/usr/bin/python3",
      "-I",
      "-c",
      SHARED_TREE_HAND_BACK_SCRIPT,
      policy.projectRoot,
      "123456",
      "654321",
      "777",
      "a.html",
      "notes/b.md",
    ]);
    // Nothing to hand back, or no ownership: no command at all.
    const before = calls.length;
    expect(await roots.handBack([])).toEqual([]);
    const noOwner = await prepareSharedTreeChildRoots({ sandbox, filesystemPolicy: policy, ownership: null });
    expect(await noOwner.handBack(["a.html"])).toEqual([]);
    expect(calls.filter((call) => call[0] === "/usr/bin/python3")).toHaveLength(1);
    expect(calls.length).toBeGreaterThan(before);
  });

  test("the hand-back script changes only regular files the child owns, inside the project, through no symlink", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "run-agent-handback-"));
    dirs.push(workspace);
    const root = join(workspace, "project");
    const outside = join(workspace, "outside");
    await mkdir(join(root, "notes"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(join(root, "notes/created.md"), "x");
    await writeFile(join(outside, "secret.txt"), "s");
    await symlink(join(outside, "secret.txt"), join(root, "leaf-link.txt"));
    await symlink(outside, join(root, "dir-link"));
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const run = (child: number, paths: string[]) => {
      const result = Bun.spawnSync([
        "python3",
        "-I",
        "-c",
        SHARED_TREE_HAND_BACK_SCRIPT,
        root,
        String(child),
        String(uid),
        String(gid),
        ...paths,
      ]);
      expect(result.exitCode).toBe(0);
      return result.stdout.toString().split("\n").filter(Boolean);
    };
    const refused = [
      "leaf-link.txt",
      "dir-link/secret.txt",
      "../outside/secret.txt",
      "/etc/passwd",
      "notes",
      "notes//created.md",
      "missing.md",
    ];
    expect(run(uid, ["notes/created.md", ...refused])).toEqual(["notes/created.md"]);
    // A file not owned by the child (a sibling's, or the parent's own) is never touched.
    expect(run(uid + 1, ["notes/created.md"])).toEqual([]);
    expect((await lstat(join(root, "notes/created.md"))).uid).toBe(uid);
  });

  test("a handed-back file keeps its permission bits but never setuid, setgid or sticky", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "run-agent-handback-mode-"));
    dirs.push(workspace);
    const root = join(workspace, "project");
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "setuid.sh"), "x");
    await writeFile(join(root, "setgid.sh"), "x");
    await chmod(join(root, "setuid.sh"), 0o4755);
    await chmod(join(root, "setgid.sh"), 0o2755);
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    const result = Bun.spawnSync([
      "python3",
      "-I",
      "-c",
      SHARED_TREE_HAND_BACK_SCRIPT,
      root,
      String(uid),
      String(uid),
      String(gid),
      "setuid.sh",
      "setgid.sh",
    ]);
    expect(result.exitCode).toBe(0);
    for (const name of ["setuid.sh", "setgid.sh"]) {
      expect((await lstat(join(root, name))).mode & 0o7777).toBe(0o755);
    }
  });

  test("under a real shell: the child's own shell write counts; a sibling chat's write in the same window does not", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "run-agent-scan-"));
    dirs.push(workspace);
    const { policy } = policyUnder(workspace);
    await mkdir(join(policy.projectRoot, ".git"), { recursive: true });
    await writeFile(join(policy.projectRoot, "old.txt"), "old");
    await Bun.sleep(20);
    const local = {
      async mkdir(path: string) {
        await mkdir(path, { recursive: true });
      },
      async runCommand(command: string, args: string[]) {
        const run = Bun.spawnSync([command, ...args]);
        return { exitCode: run.exitCode, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
      },
    } as unknown as SandboxHandle;
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    // This process plays the child: its uid owns what it writes.
    const asChild = await prepareSharedTreeChildRoots({
      sandbox: local,
      filesystemPolicy: policy,
      ownership: { childUid: uid, parentUid: uid, projectGid: gid },
    });
    await Bun.sleep(20);
    const shell = Bun.spawnSync(["sh", "-c", "printf hi > 'notes from codex.md' && printf x > .git/HEAD"], {
      cwd: policy.projectRoot,
    });
    expect(shell.exitCode).toBe(0);
    expect(await asChild.changedFiles()).toEqual(["notes from codex.md"]);
    // The same write seen from a child running as another uid: a sibling chat's file, never the child's.
    const asOtherChild = await prepareSharedTreeChildRoots({
      sandbox: local,
      filesystemPolicy: {
        ...policy,
        contextRoot: `${policy.contextRoot}-b`,
        temporaryRoot: `${policy.temporaryRoot}-b`,
      },
      ownership: { childUid: uid + 1, parentUid: uid, projectGid: gid },
    });
    await Bun.sleep(20);
    await writeFile(join(policy.projectRoot, "sibling.md"), "theirs");
    expect(await asOtherChild.changedFiles()).toEqual([]);
  });
});

describe("turn runner wiring", () => {
  const VERCEL_PROJECT_ROOT = `/vercel/sandbox/artifacts/projects/${PROJECT}`;
  const parent = {
    version: AGENT_FILESYSTEM_POLICY_VERSION,
    kind: "agent_project_and_context_v1" as const,
    projectRoot: VERCEL_PROJECT_ROOT,
    contextRoot: `/vercel/sandbox/artifacts/.somic-chat-contexts/${PROJECT}/chat-a`,
    temporaryRoot: `/vercel/sandbox/artifacts/.somic-agent-turns/${SESSION}`,
    runtimeReadExecuteRoots: [],
    authReadRoots: [],
  };

  async function run(runtimeBackendKind: "vercel" | "host") {
    const scripts: string[] = [];
    let handBack: string[] | undefined;
    let childPolicy: ProviderRunOpts["filesystemPolicy"];
    const sandbox = {
      async mkdir() {},
      async runCommand(command: string, args: string[]) {
        if (command === "/usr/bin/python3" && args[2] === SHARED_TREE_HAND_BACK_SCRIPT) {
          handBack = args.slice(3);
          return { exitCode: 0, stdout: "made.md\n", stderr: "" };
        }
        scripts.push(args[1] ?? "");
        const found = (args[1] ?? "").startsWith("find ") ? `${VERCEL_PROJECT_ROOT}/made.md\0` : "";
        return { exitCode: 0, stdout: found, stderr: "" };
      },
    } as unknown as SandboxHandle;
    const codex: AgentProvider = {
      id: "codex",
      run(opts) {
        childPolicy = opts.filesystemPolicy;
        return {
          events: (async function* () {
            yield { type: "session.completed" } as NormalizedEvent;
          })(),
          interrupt: async () => undefined,
        };
      },
    };
    const runner = createTurnAgentCallRunner(
      {
        cwd: VERCEL_PROJECT_ROOT,
        abortSignal: new AbortController().signal,
        filesystemPolicy: parent,
        sandbox,
        runtimeBackendKind,
        agentProviderRegistry: { select: () => codex },
      },
      codex,
      { onEvent: () => undefined, onSharedWorkspaceWrite: () => undefined },
    );
    await runner.run({ occurrenceId: "c1", provider: "codex", prompt: "x", mode: "workspace_write" });
    return { scan: scripts.find((script) => script.startsWith("find ")), childPolicy, handBack };
  }

  test("on Vercel the scan is scoped to the child's own uid; elsewhere no scan runs", async () => {
    const vercel = await run("vercel");
    const uid = vercelChatPrincipalForPolicy(vercel.childPolicy as never).uid;
    expect(vercel.scan).toContain(`-uid ${uid} `);
    expect(uid).not.toBe(vercelChatPrincipalForPolicy(parent).uid);
    // The child's created file goes back to the parent chat's uid and the project group.
    const parentPrincipal = vercelChatPrincipalForPolicy(parent);
    expect(vercel.handBack).toEqual([
      VERCEL_PROJECT_ROOT,
      String(uid),
      String(parentPrincipal.uid),
      String(parentPrincipal.projectGid),
      "made.md",
    ]);
    // Elsewhere the child runs in the shared tree too, but nothing is claimed by scan or handed back.
    const host = await run("host");
    expect(host.childPolicy).toMatchObject({ projectRoot: VERCEL_PROJECT_ROOT });
    expect(host.scan).toBeUndefined();
    expect(host.handBack).toBeUndefined();
  });
});
