import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, openSync } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DIRECTORY_OPEN_FLAGS } from "../../directory-fd.ts";
import {
  isProviderCredentialStorePath,
  PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY,
  REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT,
  removeHostProviderCredentialStores,
} from "../provider-credential-stores.ts";

const STORES = [
  ".claude/.credentials.json",
  ".codex/auth.json",
  ".codex/.credentials.json",
  ".cursor/auth.json",
  ".cursor/cli-config.json",
  ".cursor/runtime-1b2c/auth.json",
  ".cursor/runtime-1b2c/cli-config.json",
  ".opencode/xdg/data/opencode/auth.json",
  ".opencode/xdg/data/opencode/mcp-auth.json",
  // A store path that is a directory takes its contents along.
  ".cursor/runtime-9/auth.json/nested",
  // `find`'s `*` matches a newline, so the host rule must too.
  ".cursor/runtime-\n/auth.json",
  ".cursor/runtime-9/cli-config.json/nested\nfile",
  // `*` crosses folders, as in `find`.
  ".cursor/runtime-3/inner/auth.json",
  // A name is never parsed as a path.
  ".cursor/runtime-9/auth.json/evil\\name",
];
const KEPT = [
  ".claude/projects/-workspace/session.jsonl",
  ".claude/settings.json",
  ".claude/skills/brand/SKILL.md",
  ".codex/sessions/2026/12/01/rollout.jsonl",
  ".codex/config.toml",
  ".codex/skills/auth.json/SKILL.md",
  ".cursor/mcp.json",
  ".opencode/xdg/data/opencode/storage/session.json",
  ".opencode/auth.json.bak",
  "auth.json",
  ".credentials.json",
  "notes/.claude/.credentials.json",
];

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function fixture(prefix: string, paths: readonly string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  roots.push(root);
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), path);
  }
  return root;
}

async function present(root: string, paths: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const path of paths) {
    if (
      await access(join(root, path)).then(
        () => true,
        () => false,
      )
    ) {
      out.push(path);
    }
  }
  return out.sort();
}

describe("provider credential stores", () => {
  test("the predicate names every CLI login store and nothing beside it", () => {
    for (const path of STORES)
      expect({ path, store: isProviderCredentialStorePath(path) }).toEqual({ path, store: true });
    for (const path of KEPT)
      expect({ path, store: isProviderCredentialStorePath(path) }).toEqual({ path, store: false });
  });

  test("the sandbox find primary selects exactly the predicate's set", async () => {
    const root = await fixture("credential-store-find-", [...STORES, ...KEPT]);
    const found = Bun.spawnSync(["bash", "-c", `find -P . -type f ${PROVIDER_CREDENTIAL_STORE_FIND_PRIMARY} -print0`], {
      cwd: root,
    });
    expect(found.exitCode).toBe(0);
    const selected = found.stdout
      .toString()
      .split("\0")
      .filter(Boolean)
      .map((line) => line.replace(/^\.\//, ""))
      .sort();
    expect(selected).toEqual([...STORES].sort());
    expect(selected).toEqual([...STORES, ...KEPT].filter(isProviderCredentialStorePath).sort());
  });

  test("the sandbox cleanup removes every store, keeps provider state, and never follows a link", async () => {
    const root = await fixture("credential-store-sandbox-", [...STORES, ...KEPT]);
    const outside = await fixture("credential-store-outside-", [".credentials.json", "auth.json"]);
    // A provider directory planted as a link to somewhere the turn must not touch.
    await rm(join(root, ".opencode"), { recursive: true });
    await symlink(outside, join(root, ".opencode"));
    await mkdir(join(root, ".cursor/linked"), { recursive: true });
    await rm(join(root, ".cursor/linked"), { recursive: true });
    await symlink(outside, join(root, ".cursor/linked"));

    const result = Bun.spawnSync(["sh", "-c", REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT, "cleanup", root]);

    expect(result.exitCode).toBe(0);
    expect(
      await present(
        root,
        STORES.filter((path) => !path.startsWith(".opencode/")),
      ),
    ).toEqual([]);
    expect(
      await present(
        root,
        KEPT.filter((path) => !path.startsWith(".opencode/")),
      ),
    ).toEqual(KEPT.filter((path) => !path.startsWith(".opencode/")).sort());
    expect(await readFile(join(outside, ".credentials.json"), "utf8")).toBe(".credentials.json");
    expect(await readFile(join(outside, "auth.json"), "utf8")).toBe("auth.json");
  });

  test("both cleanups remove a provider folder planted as a link, never its target", async () => {
    const outside = await fixture("credential-store-link-outside-", ["data/opencode/keep.json"]);
    const plant = async (root: string) => {
      await mkdir(join(root, "stash"), { recursive: true });
      await writeFile(join(root, "stash/notes.md"), "kept");
      await symlink(join(root, "stash"), join(root, ".claude"));
      await mkdir(join(root, ".opencode/xdg"), { recursive: true });
      await symlink(join(outside, "data"), join(root, ".opencode/xdg/data"));
      await writeFile(join(root, ".codex"), "a file where a folder belongs");
    };
    const sandboxRoot = await fixture("credential-store-link-sandbox-", ["brief.md"]);
    const hostRoot = await fixture("credential-store-link-host-", ["brief.md"]);
    await plant(sandboxRoot);
    await plant(hostRoot);

    const result = Bun.spawnSync([
      "sh",
      "-c",
      REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT,
      "cleanup",
      sandboxRoot,
    ]);
    const hostFd = openSync(hostRoot, DIRECTORY_OPEN_FLAGS);
    let hostRemoved: string[];
    try {
      hostRemoved = removeHostProviderCredentialStores(hostFd);
    } finally {
      closeSync(hostFd);
    }

    expect(result.exitCode).toBe(0);
    expect(hostRemoved.sort()).toEqual([".claude", ".codex", ".opencode/xdg/data"]);
    for (const root of [sandboxRoot, hostRoot]) {
      // The provider writes its next store into a real folder it creates, a name the bridge excludes.
      expect(await present(root, [".claude", ".codex", ".opencode/xdg/data"])).toEqual([]);
      expect(await readFile(join(root, "stash/notes.md"), "utf8")).toBe("kept");
    }
    expect(await readFile(join(outside, "data/opencode/keep.json"), "utf8")).toBe("data/opencode/keep.json");
  });

  test("a provider folder swapped for a link mid-cleanup cannot redirect a removal outside the root", async () => {
    // A leftover tenant process swaps `.opencode` for a link to an outside
    // folder the moment the cleanup runs its first external command.
    const root = await fixture("credential-store-swap-", [".opencode/xdg"]);
    const outside = await fixture("credential-store-swap-outside-", ["xdg", "data"]);
    const shims = await fixture("credential-store-swap-shims-", []);
    const realRm = Bun.which("rm") as string;
    for (const tool of ["find", "rm"]) {
      await writeFile(
        join(shims, tool),
        `#!/bin/sh\nif [ ! -e "${shims}/swapped" ]; then : > "${shims}/swapped"; "${realRm}" -rf "${root}/.opencode" && ln -s "${outside}" "${root}/.opencode"; fi\nexec "${Bun.which(tool)}" "$@"\n`,
        { mode: 0o755 },
      );
    }

    const result = Bun.spawnSync(["sh", "-c", REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT, "cleanup", root], {
      env: { ...process.env, PATH: `${shims}:${process.env.PATH ?? ""}` },
    });

    expect(await present(shims, ["swapped"])).toEqual(["swapped"]);
    expect(result.exitCode).toBe(0);
    expect(await present(outside, ["xdg", "data"])).toEqual(["data", "xdg"]);
    expect(await present(root, [".opencode"])).toEqual([]);
  });

  test("the sandbox cleanup is a no-op for a context root that does not exist yet", () => {
    const result = Bun.spawnSync([
      "sh",
      "-c",
      REMOVE_SANDBOX_PROVIDER_CREDENTIAL_STORES_SCRIPT,
      "cleanup",
      join(tmpdir(), "credential-store-missing-root-0f9e"),
    ]);
    expect(result.exitCode).toBe(0);
  });

  test("the host cleanup removes every store below a retained root and never follows a link", async () => {
    const root = await fixture("credential-store-host-", [...STORES, ...KEPT, ".codex/.tmp/plugins/auth.json"]);
    const outside = await fixture("credential-store-host-outside-", ["auth.json", "cli-config.json"]);
    await symlink(outside, join(root, ".cursor/linked"));
    const rootFd = openSync(root, DIRECTORY_OPEN_FLAGS);
    let removed: string[];
    try {
      removed = removeHostProviderCredentialStores(rootFd);
    } finally {
      closeSync(rootFd);
    }

    expect(removed.sort()).toEqual([...STORES].sort());
    expect(await present(root, STORES)).toEqual([]);
    expect(await present(root, KEPT)).toEqual([...KEPT].sort());
    expect(await readFile(join(outside, "auth.json"), "utf8")).toBe("auth.json");
    // Provider scratch is neither walked nor carried by the bridge.
    expect(await present(root, [".codex/.tmp/plugins/auth.json"])).toEqual([".codex/.tmp/plugins/auth.json"]);
  });
});
