import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxHandle } from "../../../sandbox/backend.ts";
import { PROJECT_DRIVE_OPS_SCRIPT } from "../../../sandbox/project-vm-drive-ops.ts";
import type { WorkspaceIgnoreRules } from "../../workspace-ignore-rules.ts";
import {
  isolatedChildWorkspacePath,
  prepareIsolatedChildWorkspace,
  prepareSharedTreeChildRoots,
} from "../workspace-isolation.ts";

describe("isolatedChildWorkspacePath", () => {
  test("namespaces by occurrence id and strips unsafe chars", () => {
    expect(isolatedChildWorkspacePath("/tmp", "occ-1/../x")).toBe("/tmp/somic-fusion-occ-1x");
  });
});

describe("prepareIsolatedChildWorkspace — host", () => {
  let parentCwd: string;

  beforeEach(() => {
    parentCwd = mkdtempSync(join(tmpdir(), "somic-fusion-parent-"));
    writeFileSync(join(parentCwd, "index.html"), "<h1>original</h1>");
  });

  afterEach(() => {
    rmSync(parentCwd, { recursive: true, force: true });
  });

  test("copies the parent workspace into an isolated cwd, leaves parent untouched, cleans up", async () => {
    const workspace = await prepareIsolatedChildWorkspace({ parentCwd, occurrenceId: "occ-host-1" });

    expect(workspace.cwd).not.toBe(parentCwd);
    expect(await readFile(join(workspace.cwd, "index.html"), "utf8")).toBe("<h1>original</h1>");

    // A "child" write to the isolated copy must NOT reach the shared parent file.
    await writeFile(join(workspace.cwd, "index.html"), "<h1>child edit</h1>");
    expect(readFileSync(join(parentCwd, "index.html"), "utf8")).toBe("<h1>original</h1>");

    await workspace.cleanup();
    expect(existsSync(workspace.cwd)).toBe(false);
  });

  test("policy isolation copies only the project and creates a fresh empty child context", async () => {
    const childRoot = join(parentCwd, "..", `policy-child-${crypto.randomUUID()}`);
    const parentContext = join(parentCwd, "..", `parent-context-${crypto.randomUUID()}`);
    const childContext = join(childRoot, "context");
    writeFileSync(join(parentCwd, "project-sentinel.txt"), "project");
    rmSync(parentContext, { recursive: true, force: true });
    try {
      mkdirSync(parentContext);
      writeFileSync(join(parentContext, "parent-context-sentinel.txt"), "private");
      const workspace = await prepareIsolatedChildWorkspace({
        parentCwd,
        occurrenceId: "occ-policy",
        filesystemPolicy: {
          version: 1,
          kind: "agent_project_and_context_v1",
          projectRoot: join(childRoot, "project"),
          contextRoot: childContext,
          temporaryRoot: join(childRoot, "temporary"),
          runtimeReadExecuteRoots: ["/usr"],
          authReadRoots: [],
        },
      });

      expect(await readFile(join(workspace.cwd, "project-sentinel.txt"), "utf8")).toBe("project");
      expect(existsSync(join(childContext, "parent-context-sentinel.txt"))).toBe(false);
      await workspace.cleanup();
      expect(existsSync(childRoot)).toBe(false);
    } finally {
      rmSync(parentContext, { recursive: true, force: true });
      rmSync(childRoot, { recursive: true, force: true });
    }
  });

  test("removes a partially created policy root when the host seed copy fails", async () => {
    const childRoot = join(parentCwd, "..", `policy-child-failed-${crypto.randomUUID()}`);
    const missingParent = join(parentCwd, "missing-parent");
    await expect(
      prepareIsolatedChildWorkspace({
        parentCwd: missingParent,
        occurrenceId: "occ-policy-failed",
        filesystemPolicy: {
          version: 1,
          kind: "agent_project_and_context_v1",
          projectRoot: join(childRoot, "project"),
          contextRoot: join(childRoot, "context"),
          temporaryRoot: join(childRoot, "temporary"),
          runtimeReadExecuteRoots: ["/usr"],
          authReadRoots: [],
        },
      }),
    ).rejects.toThrow();
    expect(existsSync(childRoot)).toBe(false);
  });
});

describe("prepareIsolatedChildWorkspace — sandbox", () => {
  test("seeds through the no-follow walker inside the sandbox and removes it on cleanup", async () => {
    const commands: string[][] = [];
    const sandbox = {
      async runCommand(cmd: string, args: string[]) {
        commands.push([cmd, ...args]);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as SandboxHandle;

    const workspace = await prepareIsolatedChildWorkspace({
      parentCwd: "/app/work/task-1",
      occurrenceId: "occ-sbx-1",
      sandbox,
    });

    expect(workspace.cwd).toBe("/tmp/somic-fusion-occ-sbx-1");
    expect(commands[0]?.at(-1)).toContain("mkdir -p '/tmp/somic-fusion-occ-sbx-1'");
    // The VM itself stops a copy at 4 minutes: on Vercel an ended wait leaves the command running.
    expect(commands[1]).toEqual([
      "/usr/bin/timeout",
      "-k",
      "1",
      "240",
      "/usr/bin/python3",
      "-I",
      "-c",
      PROJECT_DRIVE_OPS_SCRIPT,
      "/app/work/task-1",
      "seed",
      "/tmp/somic-fusion-occ-sbx-1",
      String(1024 ** 3),
    ]);
    expect(commands.flat().some((part) => part.includes("cp -a"))).toBe(false);

    await workspace.cleanup();
    expect(commands[2]?.at(-1)).toBe("rm -rf '/tmp/somic-fusion-occ-sbx-1'");
  });

  test("throws when the in-sandbox seed copy fails (never silently shares the cwd)", async () => {
    const commands: string[] = [];
    const sandbox = {
      async runCommand(cmd: string, args: string[]) {
        commands.push(args[args.length - 1] ?? "");
        return cmd === "/usr/bin/timeout"
          ? { exitCode: 2, stdout: "", stderr: "No space left on device" }
          : { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as SandboxHandle;

    await expect(
      prepareIsolatedChildWorkspace({ parentCwd: "/app/work/task-1", occurrenceId: "occ-sbx-2", sandbox }),
    ).rejects.toThrow(/No space left on device/);
    expect(commands[2]).toBe("rm -rf '/tmp/somic-fusion-occ-sbx-2'");
  });

  test("removes a partially created policy root when the sandbox seed copy fails", async () => {
    const commands: string[] = [];
    const childRoot = "/workspace/artifacts/.somic-agent-children/task/session/child";
    const sandbox = {
      async runCommand(cmd: string, args: string[]) {
        const command = args[args.length - 1] ?? "";
        commands.push(command);
        return cmd === "/usr/bin/timeout"
          ? { exitCode: 2, stdout: "", stderr: "No space left on device" }
          : { exitCode: 0, stdout: "", stderr: "" };
      },
      async mkdir() {},
    } as unknown as SandboxHandle;

    await expect(
      prepareIsolatedChildWorkspace({
        parentCwd: "/workspace/artifacts/task",
        occurrenceId: "occ-policy-sbx-failed",
        sandbox,
        filesystemPolicy: {
          version: 1,
          kind: "agent_project_and_context_v1",
          projectRoot: `${childRoot}/project`,
          contextRoot: `${childRoot}/context`,
          temporaryRoot: `${childRoot}/temporary`,
          runtimeReadExecuteRoots: ["/usr"],
          authReadRoots: [],
        },
      }),
    ).rejects.toThrow(/No space left on device/);
    expect(commands.filter((command) => command === `rm -rf '${childRoot}'`)).toHaveLength(2);
  });
});

describe("a disk already full when a sub-agent's folders are made", () => {
  const childRoot = "/vercel/sandbox/artifacts/.somic-agent-children/task/session/child";
  const policy = {
    version: 1,
    kind: "agent_project_and_context_v1",
    projectRoot: `${childRoot}/project`,
    contextRoot: `${childRoot}/context`,
    temporaryRoot: `${childRoot}/temporary`,
    runtimeReadExecuteRoots: ["/usr"],
    authReadRoots: [],
  } as const;

  /** A VM whose first `mkdir` fails as `failure`; records every command it runs. */
  function vm(failure: Error) {
    const commands: string[] = [];
    const sandbox = {
      name: "vm-full",
      async mkdir() {
        throw failure;
      },
      async runCommand(cmd: string, args: string[]) {
        commands.push(cmd === "sh" ? (args.at(-1) ?? "") : cmd);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    } as unknown as SandboxHandle;
    return { sandbox, commands };
  }

  function prepare(sandbox: SandboxHandle) {
    return prepareIsolatedChildWorkspace({
      parentCwd: "/vercel/sandbox/artifacts/task",
      occurrenceId: "occ-full",
      sandbox,
      filesystemPolicy: policy,
    });
  }

  test("reads as a plain cause, not the SDK's EACCES label, and never starts the copy", async () => {
    // The Vercel SDK's own wording for a recursive `mkdir` that failed on a full disk.
    const sdk = new Error(
      `EACCES: mkdir: cannot create directory '${childRoot}': No space left on device, mkdir '${childRoot}/project'`,
    );
    const { sandbox, commands } = vm(sdk);

    await expect(prepare(sandbox)).rejects.toThrow(
      /^The project computer's disk is full, so the sub-agent did not start\.$/,
    );
    expect(commands).toEqual([`rm -rf '${childRoot}'`, `rm -rf '${childRoot}'`]);
  });

  test("a mkdir that fails for another reason keeps its own cause", async () => {
    const denied = new Error(`EACCES: mkdir: cannot create directory '${childRoot}': Permission denied`);
    const { sandbox } = vm(denied);

    await expect(prepare(sandbox)).rejects.toBe(denied);
  });

  test("the /tmp copy reads a full disk the same way", async () => {
    const sandbox = {
      async runCommand() {
        return { exitCode: 1, stdout: "", stderr: "mkdir: cannot create directory '/tmp/x': No space left on device" };
      },
    } as unknown as SandboxHandle;

    await expect(
      prepareIsolatedChildWorkspace({ parentCwd: "/app/work/task-1", occurrenceId: "occ-tmp-full", sandbox }),
    ).rejects.toThrow(/^The project computer's disk is full, so the sub-agent did not start\.$/);
  });

  test("a sub-agent working in the shared tree reads a full disk the same way", async () => {
    const sdk = new Error(`EACCES: mkdir: cannot create directory '${childRoot}': No space left on device`);
    const { sandbox, commands } = vm(sdk);

    await expect(
      prepareSharedTreeChildRoots({
        sandbox,
        filesystemPolicy: { ...policy, projectRoot: "/vercel/sandbox/artifacts/task" },
        ownership: null,
      }),
    ).rejects.toThrow(/^The project computer's disk is full, so the sub-agent did not start\.$/);
    expect(commands).toEqual([`rm -rf '${childRoot}'`, `rm -rf '${childRoot}'`]);
  });
});

describe("prepareIsolatedChildWorkspace — the per-VM seed queue", () => {
  /** A VM whose seed command answers through `seed`; every other command succeeds. */
  function vm(seed: (opts: { timeoutMs?: number }) => Promise<{ exitCode: number; stdout: string; stderr: string }>) {
    const seeds: Array<number | undefined> = [];
    const sandbox = {
      name: "vm-queue",
      async mkdir() {},
      async runCommand(cmd: string, _args: string[], opts: { timeoutMs?: number } = {}) {
        if (cmd !== "/usr/bin/timeout") return { exitCode: 0, stdout: "", stderr: "" };
        seeds.push(opts.timeoutMs);
        return seed(opts);
      },
    } as unknown as SandboxHandle;
    return { sandbox, seeds };
  }

  test("a seed that hangs times out with a plain cause, and the next seed on the VM still runs", async () => {
    let calls = 0;
    const { sandbox, seeds } = vm(() =>
      // The first copy never answers; the backend ends the wait at `timeoutMs`, as Vercel's signal does.
      calls++ === 0
        ? new Promise((_, reject) => setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), 5))
        : Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
    );

    const [hung, next] = await Promise.allSettled([
      prepareIsolatedChildWorkspace({ parentCwd: "/p", occurrenceId: "occ-hung", sandbox }),
      prepareIsolatedChildWorkspace({ parentCwd: "/p", occurrenceId: "occ-next", sandbox }),
    ]);

    expect(hung.status === "rejected" && String(hung.reason)).toBe(
      "Error: failed to seed isolated Fusion child workspace: the copy took longer than 4 minutes",
    );
    expect(next.status).toBe("fulfilled");
    // The wait outlasts the VM's own limit and kill, so a copy has stopped before its folder is removed.
    expect(seeds).toEqual([256_000, 256_000]);
  });

  test.each([
    ["stopped it", 124],
    ["had to kill it", 137],
  ])("a copy the VM's time limit %s reads as the same plain cause", async (_how, exitCode) => {
    const { sandbox } = vm(async () => ({ exitCode, stdout: "", stderr: "" }));

    await expect(
      prepareIsolatedChildWorkspace({ parentCwd: "/p", occurrenceId: "occ-limit", sandbox }),
    ).rejects.toThrow(/^failed to seed isolated Fusion child workspace: the copy took longer than 4 minutes$/);
  });

  test("a child stopped while its copy waits in the queue never starts it", async () => {
    const { sandbox, seeds } = vm(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    const stop = new AbortController();
    stop.abort();

    await expect(
      prepareIsolatedChildWorkspace({ parentCwd: "/p", occurrenceId: "occ-stopped", sandbox, signal: stop.signal }),
    ).rejects.toThrow("isolated Fusion child was stopped before its copy started");
    expect(seeds).toEqual([]);
  });

  test("a no-space answer with malformed sizes is reported raw, not as a full disk", async () => {
    const stdout = JSON.stringify({ error: "no_space", needed: -1, free: 5 });
    const { sandbox } = vm(async () => ({ exitCode: 2, stdout, stderr: "" }));

    await expect(prepareIsolatedChildWorkspace({ parentCwd: "/p", occurrenceId: "occ-bad", sandbox })).rejects.toThrow(
      `failed to seed isolated Fusion child workspace (exit 2): ${stdout}`,
    );
  });
});

// Runs the real seed walker with the local python3, so the no-follow guarantee
// is proven on the bytes the VM runs, not on a command string.
describe("prepareIsolatedChildWorkspace — the seed never follows a link", () => {
  const python = Bun.which("python3");
  // GNU `timeout`; a machine without it (macOS) runs the walker unbounded and skips the time-limit test.
  const timeout = Bun.which("timeout");
  let root: string;
  let parentCwd: string;
  let secret: string;
  let childRoot: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "somic-fusion-seed-"));
    parentCwd = join(root, "project");
    secret = join(root, "awesomic-provider-auth");
    childRoot = join(root, "child");
    mkdirSync(join(parentCwd, "dir"), { recursive: true });
    writeFileSync(join(parentCwd, "dir", "page.html"), "page");
    writeFileSync(join(parentCwd, ".env.example"), "dot");
    mkdirSync(join(secret, "other-session"), { recursive: true });
    writeFileSync(join(secret, "other-session", "auth.json"), "other chat token");
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  /**
   * A sandbox that really runs the seed, under the real `timeout`; `prelude` runs
   * before the walker. Runs each command as its own process without blocking, so
   * two seeds can overlap as on a VM. `limit` replaces the seed's time-limit
   * arguments; `waitMs` ends the wait as Vercel's signal does, leaving the command running.
   */
  function localSandbox(prelude = "", vm: { limit?: string[]; waitMs?: number } = {}): SandboxHandle {
    return {
      name: "local-vm",
      async mkdir(path: string) {
        mkdirSync(path, { recursive: true });
      },
      async runCommand(cmd: string, args: string[]) {
        let argv = [cmd, ...args];
        if (cmd === "/usr/bin/timeout") {
          const walker = args.indexOf("/usr/bin/python3");
          const [isolated = "", inline = "", script = "", ...rest] = args.slice(walker + 1);
          const limit = timeout ? [timeout, ...(vm.limit ?? args.slice(0, walker))] : [];
          argv = [...limit, python ?? "python3", isolated, inline, `${prelude}\n${script}`, ...rest];
        }
        const run = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
        const answer = Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]).then(
          ([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }),
        );
        if (vm.waitMs === undefined) return answer;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waitEnds = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DOMException("timed out", "TimeoutError")), vm.waitMs);
        });
        return Promise.race([answer, waitEnds]).finally(() => clearTimeout(timer));
      },
    } as unknown as SandboxHandle;
  }

  function prepare(sandbox: SandboxHandle, ignore?: WorkspaceIgnoreRules, at = childRoot) {
    return prepareIsolatedChildWorkspace({
      parentCwd,
      occurrenceId: "occ-seed",
      sandbox,
      ...(ignore ? { ignore } : {}),
      filesystemPolicy: {
        version: 1,
        kind: "agent_project_and_context_v1",
        projectRoot: join(at, "project"),
        contextRoot: join(at, "context"),
        temporaryRoot: join(at, "temporary"),
        runtimeReadExecuteRoots: ["/usr"],
        authReadRoots: [],
      },
    });
  }

  test.skipIf(!python)("copies files and dotfiles, and a link only as a link", async () => {
    symlinkSync(secret, join(parentCwd, "linked"));
    const workspace = await prepare(localSandbox());

    expect(readFileSync(join(workspace.cwd, "dir", "page.html"), "utf8")).toBe("page");
    expect(readFileSync(join(workspace.cwd, ".env.example"), "utf8")).toBe("dot");
    expect(lstatSync(join(workspace.cwd, "linked")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(workspace.cwd, "linked"))).toBe(secret);
    await workspace.cleanup();
  });

  // The seed lists the root twice: once to size the copy, once to copy it.
  test.skipIf(!python).each([
    ["sizes", 1],
    ["copies", 2],
  ])("refuses a directory swapped for a link to a private root while it %s the tree", async (_walk, listing) => {
    // The swap lands after the walker saw `dir` as a directory and before it
    // opens it: the window GNU `cp -a` follows as root.
    const target = JSON.stringify(join(parentCwd, "dir"));
    const swap = [
      "import os, shutil",
      "_scandir = os.scandir",
      "_listings = [0]",
      "def _racing_scandir(fd):",
      "    entries = list(_scandir(fd))",
      "    for e in entries: e.stat(follow_symlinks=False)",
      "    if any(e.name == 'dir' for e in entries):",
      "        _listings[0] += 1",
      `    if _listings[0] == ${listing} and any(e.name == 'dir' for e in entries):`,
      "        os.scandir = _scandir",
      `        shutil.rmtree(${target})`,
      `        os.symlink(${JSON.stringify(secret)}, ${target})`,
      "    return iter(entries)",
      "os.scandir = _racing_scandir",
    ].join("\n");

    await expect(prepare(localSandbox(swap))).rejects.toThrow(/exit 3/);
    expect(existsSync(join(childRoot, "project", "dir", "other-session", "auth.json"))).toBe(false);
    expect(existsSync(childRoot)).toBe(false);
  });

  // The project's own ignore: dependency folders at any depth, as Files never holds them.
  const IGNORE_NODE_MODULES: WorkspaceIgnoreRules = [{ kind: "name", pattern: "node_modules", directoryOnly: true }];

  /** The destination disk reports `freeBytes` free: the 1 GiB chat floor plus `aboveFloor`. */
  function diskWithFree(aboveFloor: number): string {
    return [
      "import os",
      "_statvfs = os.statvfs",
      "class _Disk:",
      "    f_frsize = 4096",
      `    f_bavail = (${1024 ** 3} + ${aboveFloor}) // 4096`,
      "os.statvfs = lambda fd: _Disk()",
    ].join("\n");
  }

  function writeDependencies() {
    mkdirSync(join(parentCwd, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(parentCwd, "node_modules", "pkg", "index.js"), "x".repeat(1024 * 1024));
    const worktree = join(parentCwd, ".awesomic", "worktrees", "feature");
    mkdirSync(join(worktree, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(worktree, "node_modules", "dep", "index.js"), "y".repeat(1024 * 1024));
    writeFileSync(join(worktree, "app.ts"), "app");
  }

  test.skipIf(!python)("leaves out what the project's ignore lists, at any depth, and keeps the rest", async () => {
    writeDependencies();
    const workspace = await prepare(localSandbox(), IGNORE_NODE_MODULES);

    expect(readFileSync(join(workspace.cwd, "dir", "page.html"), "utf8")).toBe("page");
    expect(readFileSync(join(workspace.cwd, ".awesomic", "worktrees", "feature", "app.ts"), "utf8")).toBe("app");
    expect(existsSync(join(workspace.cwd, "node_modules"))).toBe(false);
    expect(existsSync(join(workspace.cwd, ".awesomic", "worktrees", "feature", "node_modules"))).toBe(false);
    // The parent keeps everything.
    expect(existsSync(join(parentCwd, "node_modules", "pkg", "index.js"))).toBe(true);
    await workspace.cleanup();
  });

  test.skipIf(!python)("sizes only what it copies: ignored folders never count against the disk", async () => {
    writeDependencies();
    // Room for the source files above the chat floor, not for the 2 MiB of dependencies.
    const workspace = await prepare(localSandbox(diskWithFree(256 * 1024)), IGNORE_NODE_MODULES);
    expect(readFileSync(join(workspace.cwd, "dir", "page.html"), "utf8")).toBe("page");
    await workspace.cleanup();
  });

  test.skipIf(!python)("refuses a copy that does not fit before writing, and says why in words", async () => {
    writeDependencies();
    // Any write would fail loudly and differently: the refusal comes before the first byte.
    const noWrites = ["def _no_write(fd, data):", "    raise RuntimeError('wrote')", "os.write = _no_write"].join("\n");
    const failure = await prepare(localSandbox(`${diskWithFree(256 * 1024)}\n${noWrites}`), []).catch(
      (error: Error) => error.message,
    );

    // 2 MiB of dependencies plus eleven 4 KiB blocks for the other files and folders.
    expect(failure).toBe(
      "The project is too big to copy for an isolated sub-agent, so it did not start. The copy needs 2 MB; the project computer has 1.1 GB free, and 1.1 GB of it must stay free for chats. Folders listed in `ignore` in somic.runtime.json are not copied, so listing large folders that can be regenerated there makes the copy smaller.",
    );
    expect(existsSync(childRoot)).toBe(false);
  });

  test.skipIf(!python)("names a disk that fills up mid-copy as no space, not an errno", async () => {
    // Another chat fills the disk after the copy was sized: the write itself fails with ENOSPC.
    const full = [
      "import errno, os",
      "def _full(fd, data):",
      "    raise OSError(errno.ENOSPC, os.strerror(errno.ENOSPC))",
      "os.write = _full",
    ].join("\n");
    const failure = await prepare(localSandbox(full)).catch((error: Error) => error.message);

    expect(failure).toBe(
      "The project computer's disk filled up while copying the project for an isolated sub-agent, so it did not start.",
    );
    expect(existsSync(childRoot)).toBe(false);
  });

  test.skipIf(!python || !timeout)(
    "a copy that outlives its time limit stops on the VM before its folder is removed",
    async () => {
      // 12 MiB at 0.5 s per 1 MiB chunk: a 6 s copy, longer than the 4 s wait below. Each
      // chunk leaves a mark outside the copy, so a copy still writing after the cleanup
      // shows as marks that keep coming.
      writeFileSync(join(parentCwd, "big.bin"), "z".repeat(12 * 1024 * 1024));
      const marks = join(root, "writes.log");
      writeFileSync(marks, "");
      const slow = [
        "import os, time",
        "_write = os.write",
        "def _slow(fd, data):",
        "    time.sleep(0.5)",
        `    with open(${JSON.stringify(marks)}, "a") as log: log.write("w\\n")`,
        "    return _write(fd, data)",
        "os.write = _slow",
      ].join("\n");
      // A 1 s limit stands in for 4 minutes; the wait outlasts it, as the real one does.
      const sandbox = localSandbox(slow, { limit: ["-k", "1", "1"], waitMs: 4_000 });

      const failure = await prepare(sandbox).catch((error: Error) => error.message);

      expect(failure).toBe("failed to seed isolated Fusion child workspace: the copy took longer than 4 minutes");
      const written = readFileSync(marks, "utf8");
      await Bun.sleep(1_200);
      expect(readFileSync(marks, "utf8")).toBe(written);
      expect(existsSync(childRoot)).toBe(false);
    },
    // Room for the wait to end, as it would without the limit, and the marks to be read.
    15_000,
  );

  test.skipIf(!python)("sizes parallel copies one after another, so the second sees the first", async () => {
    writeFileSync(join(parentCwd, "big.bin"), "z".repeat(1024 * 1024));
    const children = join(root, "children");
    // The disk holds the chat floor plus 1.5 MiB, less what copies already hold. Each
    // sizing lingers, so without a queue both measure the empty disk and both copy.
    const disk = [
      "import os, time",
      "def _statvfs(fd):",
      "    used = 0",
      `    for base, _, files in os.walk(${JSON.stringify(children)}):`,
      "        for f in files:",
      "            used += -(-os.lstat(os.path.join(base, f)).st_size // 4096) * 4096",
      "    class _Disk:",
      "        f_frsize = 4096",
      `        f_bavail = (${1024 ** 3 + 1536 * 1024} - used) // 4096`,
      "    time.sleep(0.5)",
      "    return _Disk()",
      "os.statvfs = _statvfs",
    ].join("\n");
    const sandbox = localSandbox(disk);

    const results = await Promise.allSettled(
      ["a", "b"].map((name) => prepare(sandbox, [], join(children, name)).then(() => name)),
    );

    // Whichever reached the queue first copies; the other measures after it and is refused.
    const copied = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
    const refused = results.flatMap((result) => (result.status === "rejected" ? [String(result.reason)] : []));
    expect(copied).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toContain("The project is too big to copy");
    const other = copied[0] === "a" ? "b" : "a";
    expect(readFileSync(join(children, String(copied[0]), "project", "big.bin"), "utf8")).toHaveLength(1024 * 1024);
    expect(existsSync(join(children, other))).toBe(false);
  });
});
