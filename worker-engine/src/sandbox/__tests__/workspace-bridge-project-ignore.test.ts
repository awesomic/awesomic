/**
 * The project's `ignore` list across a real push → agent turn → pull, with the
 * real in-sandbox scanner (bash + GNU find) and the real host bridge.
 *
 * The user-visible promises under test:
 *   - a cache the project lists never comes home, so it cannot break the
 *     bridge's limits and fail the turn;
 *   - a file that becomes ignored is left alone, never deleted;
 *   - the list the agent writes DURING a turn already applies to that turn;
 *   - removing an entry brings the path home again.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { access, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DetachedCommand, SandboxHandle } from "../backend.ts";
import { MAX_BRIDGE_DIRECTORIES } from "../bridge-limits.ts";
import { pullWorkspaceFromSandbox, pushWorkspaceToSandbox } from "../file-bridge.ts";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

/** A host project root at the canonical `projects/<id>` shape plus an empty sandbox root. */
async function roots(): Promise<{ host: string; sandbox: string }> {
  const artifacts = await mkdtemp(join(tmpdir(), "bridge-ignore-host-"));
  const sandbox = await mkdtemp(join(tmpdir(), "bridge-ignore-sandbox-"));
  cleanup.push(artifacts, sandbox);
  const host = join(artifacts, "projects", "10000000-0000-4000-8000-000000000001");
  await mkdir(host, { recursive: true });
  return { host, sandbox };
}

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

async function put(root: string, path: string, content = `content of ${path}`): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), content);
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    () => false,
  );
}

const ignoring = (ignore: unknown) => JSON.stringify({ ignore }, null, 2);

async function turn(
  setupHost: (host: string) => Promise<void>,
  agent: (sandbox: string) => Promise<void>,
): Promise<{ host: string; sandbox: string; pulled: Awaited<ReturnType<typeof pullWorkspaceFromSandbox>> }> {
  const { host, sandbox } = await roots();
  await setupHost(host);
  const sb = localSandbox();
  const pushed = await pushWorkspaceToSandbox(sb, host, { sandboxProjectRoot: sandbox });
  expect(pushed.completion).toBe("completed");
  await agent(sandbox);
  const pulled = await pullWorkspaceFromSandbox(sb, host, {
    sandboxProjectRoot: sandbox,
    allowHostDeletions: true,
    pushDeletionBaseline: pushed.deletionBaseline,
    pushFailedPaths: pushed.failedPaths,
  });
  return { host, sandbox, pulled };
}

describe.skipIf(process.platform !== "linux")("a project's ignore list over a real turn", () => {
  test("ordinary files cross both directions while only the configured project path stays out", async () => {
    const { host, pulled } = await turn(
      async (host) => {
        await writeFile(join(host, "somic.runtime.json"), ignoring([".next"]));
        await put(host, "node_modules/pkg/index.js", "host dependency");
        await put(host, ".cache/data.bin", "host cache");
        await put(host, ".DS_Store", "host metadata");
        await put(host, ".next/cache/old.bin", "ignored build output");
      },
      async (sandbox) => {
        expect(await readFile(join(sandbox, "node_modules/pkg/index.js"), "utf8")).toBe("host dependency");
        expect(await readFile(join(sandbox, ".cache/data.bin"), "utf8")).toBe("host cache");
        expect(await readFile(join(sandbox, ".DS_Store"), "utf8")).toBe("host metadata");
        expect(await exists(join(sandbox, ".next"))).toBe(false);
        await put(sandbox, "node_modules/pkg/index.js", "agent dependency");
        await put(sandbox, ".cache/data.bin", "agent cache");
        await put(sandbox, ".DS_Store", "agent metadata");
        await put(sandbox, ".next/cache/new.bin", "ignored build output");
      },
    );

    expect(pulled.completion).toBe("completed");
    expect(await readFile(join(host, "node_modules/pkg/index.js"), "utf8")).toBe("agent dependency");
    expect(await readFile(join(host, ".cache/data.bin"), "utf8")).toBe("agent cache");
    expect(await readFile(join(host, ".DS_Store"), "utf8")).toBe("agent metadata");
    expect(await readFile(join(host, ".next/cache/old.bin"), "utf8")).toBe("ignored build output");
    expect(await exists(join(host, ".next/cache/new.bin"))).toBe(false);
  });

  test("a dependency folder the agent lists is never walked, hashed or copied home", async () => {
    const heavyDependencies = async (sandbox: string) => {
      await put(sandbox, "src/index.php", "<?php echo 'hi';");
      // More folders than the bridge carries in one pull, plus files inside.
      await Promise.all(
        Array.from({ length: MAX_BRIDGE_DIRECTORIES + 1 }, (_, index) =>
          put(sandbox, `vendor/package-${index}/src/lib.php`, `<?php // ${index}`),
        ),
      );
    };

    const withoutList = await turn(async () => {}, heavyDependencies);
    expect(await exists(join(withoutList.host, "vendor/package-0/src/lib.php"))).toBe(true);
    expect(withoutList.pulled.count).toBeGreaterThan(MAX_BRIDGE_DIRECTORIES);

    const withList = await turn(
      async () => {},
      async (sandbox) => {
        await writeFile(join(sandbox, "somic.runtime.json"), ignoring(["vendor/"]));
        await heavyDependencies(sandbox);
      },
    );
    expect(withList.pulled.completion).toBe("completed");
    expect(withList.pulled.truncation).toBeUndefined();
    // Only the project's own two files travel: the source and the config.
    expect(withList.pulled.changedPaths).toEqual(["somic.runtime.json", "src/index.php"]);
    expect(await readFile(join(withList.host, "src/index.php"), "utf8")).toBe("<?php echo 'hi';");
    expect(await exists(join(withList.host, "vendor"))).toBe(false);
  }, 60_000);

  test("a build cache written in the same turn as the list stays in the Vercel Sandbox", async () => {
    const { host, pulled } = await turn(
      async (host) => put(host, "app/page.tsx", "export default () => null;"),
      async (sandbox) => {
        await writeFile(join(sandbox, "somic.runtime.json"), ignoring([".next"]));
        await put(sandbox, ".next/cache/webpack/client/0.pack", "x".repeat(4096));
        await put(sandbox, ".next/server/app/index.html", "<html>server output</html>");
        await put(sandbox, "out/index.html", "<html>static export</html>");
        await put(sandbox, "out/_next/static/chunks/main.js", "console.log(1)");
      },
    );
    expect(pulled.completion).toBe("completed");
    expect(await exists(join(host, ".next"))).toBe(false);
    expect(await readFile(join(host, "out/index.html"), "utf8")).toBe("<html>static export</html>");
    expect(await readFile(join(host, "out/_next/static/chunks/main.js"), "utf8")).toBe("console.log(1)");
    expect(pulled.changedPaths).not.toContainEqual(expect.stringMatching(/^\.next\//));
  });

  test("a durable file or folder that becomes ignored mid-turn is left alone, never deleted", async () => {
    const { host, pulled } = await turn(
      async (host) => {
        await put(host, "docs/guide.md", "the user's guide");
        await put(host, "docs/nested/deep.md", "deep");
        await mkdir(join(host, "assets/empty"), { recursive: true });
        await put(host, "index.html", "<html></html>");
      },
      async (sandbox) => {
        await writeFile(join(sandbox, "somic.runtime.json"), ignoring(["docs/", "/assets/empty/"]));
        // Even an agent that clears the folder in the sandbox cannot delete it
        // through an ignore entry: absent from the manifest is not "deleted".
        await rm(join(sandbox, "docs"), { recursive: true, force: true });
      },
    );
    expect(pulled.completion).toBe("completed");
    expect(pulled.deletedPaths).toEqual([]);
    expect(pulled.deletedDirectoryPaths).toEqual([]);
    expect(pulled.skipped.delete_failed ?? 0).toBe(0);
    expect(await readFile(join(host, "docs/guide.md"), "utf8")).toBe("the user's guide");
    expect(await readFile(join(host, "docs/nested/deep.md"), "utf8")).toBe("deep");
    expect((await lstat(join(host, "assets/empty"))).isDirectory()).toBe(true);
  });

  test("the saved list keeps an ignored path out of the push, and removing the entry brings it home", async () => {
    const { host, sandbox, pulled } = await turn(
      async (host) => {
        await writeFile(join(host, "somic.runtime.json"), ignoring(["generated"]));
        await put(host, "generated/old.txt", "on the host from before");
        await put(host, "generated/kept.txt", "host only");
      },
      async (sandbox) => {
        // The push honoured the saved list: nothing under it reached the sandbox.
        expect(await exists(join(sandbox, "generated"))).toBe(false);
        await writeFile(join(sandbox, "somic.runtime.json"), JSON.stringify({}));
        await put(sandbox, "generated/old.txt", "rebuilt in the sandbox");
        await put(sandbox, "generated/new.txt", "new");
      },
    );
    expect(sandbox).toBeTruthy();
    expect(pulled.completion).toBe("completed");
    expect(await readFile(join(host, "generated/old.txt"), "utf8")).toBe("rebuilt in the sandbox");
    expect(await readFile(join(host, "generated/new.txt"), "utf8")).toBe("new");
    // Never pushed, so never a deletion candidate: the host-only file survives.
    expect(await readFile(join(host, "generated/kept.txt"), "utf8")).toBe("host only");
  });

  test("a half-written list in the sandbox falls back to the saved one instead of sending the caches home", async () => {
    const { host, pulled } = await turn(
      async (host) => writeFile(join(host, "somic.runtime.json"), ignoring([".next"])),
      async (sandbox) => {
        await writeFile(join(sandbox, "somic.runtime.json"), '{"ignore": [".next"');
        await put(sandbox, ".next/cache/a.bin", "cache");
        await put(sandbox, "page.html", "<html></html>");
      },
    );
    expect(pulled.completion).toBe("completed");
    expect(await exists(join(host, ".next"))).toBe(false);
    expect(await readFile(join(host, "page.html"), "utf8")).toBe("<html></html>");
  });

  test("a symlinked list is not read: only a file the scanner would carry home can set the rules", async () => {
    const { host, pulled } = await turn(
      async () => {},
      async (sandbox) => {
        const outside = await mkdtemp(join(tmpdir(), "bridge-ignore-outside-"));
        cleanup.push(outside);
        await writeFile(join(outside, "somic.runtime.json"), ignoring(["generated"]));
        await symlink(join(outside, "somic.runtime.json"), join(sandbox, "somic.runtime.json"));
        await put(sandbox, "generated/a.txt", "a");
      },
    );
    expect(pulled.completion).toBe("completed");
    expect(await readFile(join(host, "generated/a.txt"), "utf8")).toBe("a");
  });
});
