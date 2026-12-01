import { describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SandboxHandle } from "@/sandbox/backend.ts";
import { DEV_SERVER_CONFIG_FILE, parseRuntimeIgnoreSetting } from "../dev-server-config.ts";
import {
  compileWorkspaceIgnoreEntries,
  loadWorkspaceIgnoreRules,
  MAX_WORKSPACE_IGNORE_ENTRIES,
  matchesWorkspaceIgnoreRules,
  negationSafeIgnoreRules,
  sandboxWorkspaceIgnoreFileReader,
  type WorkspaceIgnoreFileRead,
  workspaceIgnoreScannerArgs,
} from "../workspace-ignore-rules.ts";

const PROTECTED = [DEV_SERVER_CONFIG_FILE];

function rulesFor(...entries: string[]) {
  return compileWorkspaceIgnoreEntries(entries, PROTECTED);
}

function readerFor(files: Record<string, string>) {
  return async (relPath: string): Promise<WorkspaceIgnoreFileRead> =>
    relPath in files ? { kind: "data", bytes: Buffer.from(files[relPath] as string) } : { kind: "absent" };
}

describe("a project ignore entry", () => {
  test("a plain name ignores that file or folder at any depth, and nothing that only looks like it", () => {
    const { rules, warnings } = rulesFor(".next");
    expect(warnings).toEqual([]);
    for (const path of [".next", ".next/cache/webpack/0.pack", "apps/web/.next/server/app/page.html"]) {
      expect(matchesWorkspaceIgnoreRules(path, rules)).toBe(true);
    }
    for (const path of ["next.config.js", ".nextrc", "src/.next-notes/a.md", "out/_next/static/main.js"]) {
      expect(matchesWorkspaceIgnoreRules(path, rules)).toBe(false);
    }
  });

  test("a leading **/ means the same plain name", () => {
    const { rules, warnings } = rulesFor("**/vendor");
    expect(warnings).toEqual([]);
    expect(rules).toEqual([{ kind: "name", pattern: "vendor", directoryOnly: false }]);
  });

  test("a trailing slash names folders only, as in .gitignore", () => {
    for (const entry of ["build/", "**/build/"]) {
      const { rules } = rulesFor(entry);
      expect(rules).toEqual([{ kind: "name", pattern: "build", directoryOnly: true }]);
      // A folder, and everything under one, is ignored…
      expect(matchesWorkspaceIgnoreRules("build", rules, true)).toBe(true);
      expect(matchesWorkspaceIgnoreRules("apps/web/build", rules, true)).toBe(true);
      expect(matchesWorkspaceIgnoreRules("build/main.js", rules)).toBe(true);
      // …but a FILE called build is the user's script and still travels.
      expect(matchesWorkspaceIgnoreRules("build", rules)).toBe(false);
      expect(matchesWorkspaceIgnoreRules("bin/build", rules)).toBe(false);
    }
    const anchored = rulesFor("/tmp/cache/").rules;
    expect(anchored).toEqual([{ kind: "path", pattern: "tmp/cache", directoryOnly: true }]);
    expect(matchesWorkspaceIgnoreRules("tmp/cache", anchored, true)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("tmp/cache/a.bin", anchored)).toBe(true);
    expect(matchesWorkspaceIgnoreRules("tmp/cache", anchored)).toBe(false);
  });

  test("a path with a slash is anchored at the project root and covers everything below it", () => {
    for (const entry of ["/tmp/cache", "tmp/cache"]) {
      const { rules } = rulesFor(entry);
      expect(rules).toEqual([{ kind: "path", pattern: "tmp/cache", directoryOnly: false }]);
      expect(matchesWorkspaceIgnoreRules("tmp/cache", rules)).toBe(true);
      expect(matchesWorkspaceIgnoreRules("tmp/cache/a/b.bin", rules)).toBe(true);
      expect(matchesWorkspaceIgnoreRules("tmp/cachex/a.bin", rules)).toBe(false);
      expect(matchesWorkspaceIgnoreRules("app/tmp/cache/a.bin", rules)).toBe(false);
      expect(matchesWorkspaceIgnoreRules("tmp/other.txt", rules)).toBe(false);
    }
    expect(rulesFor("/out").rules).toEqual([{ kind: "path", pattern: "out", directoryOnly: false }]);
  });

  test("* matches any run of characters inside one name, including a leading dot", () => {
    const { rules } = rulesFor("*.log", ".env.*.local", "cache-*-tmp");
    for (const path of ["debug.log", "logs/a/server.log", ".log", ".env.production.local", "x/cache-1-2-tmp/f"]) {
      expect(matchesWorkspaceIgnoreRules(path, rules)).toBe(true);
    }
    for (const path of ["debug.log.txt", "log", ".env.local", "cache--tmpx", "cache-tmp"]) {
      expect(matchesWorkspaceIgnoreRules(path, rules)).toBe(false);
    }
  });

  test("blank lines and comments are not entries", () => {
    expect(rulesFor("", "   ", "# dependencies", "  # indented comment")).toEqual({ rules: [], warnings: [] });
  });

  test.each([
    ["a?.txt", "only the * wildcard"],
    ["[ab].txt", "only the * wildcard"],
    ["a\\b", "only the * wildcard"],
    ["logs/*.log", "* is only supported in a plain name"],
    ["/*.log", "* is only supported in a plain name"],
    ["**/a/b", "**/ is only supported before a plain name"],
    ["a/**/b", "** is only supported"],
    ["**", "** is only supported"],
    ["a/../b", "has an empty, . or .. path segment"],
    ["a//b", "has an empty, . or .. path segment"],
    ["/", "names no path"],
    ["tab\there", "control character"],
    ["x".repeat(256), "longer than 255"],
    ["lone\ud800surrogate", "not valid Unicode"],
  ])("%s is skipped with a reason instead of being guessed at", (entry, reason) => {
    const { rules, warnings } = rulesFor(".next", entry);
    expect(rules).toEqual([{ kind: "name", pattern: ".next", directoryOnly: false }]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(reason);
  });

  test("ordered negation uses the last matching rule without reopening an excluded parent", () => {
    const cases: Array<{ entries: string[]; path: string; isDirectory?: boolean; ignored: boolean }> = [
      { entries: ["*.txt", "!keep.txt"], path: "keep.txt", ignored: false },
      { entries: ["*.txt", "!keep.txt"], path: "n01.txt", ignored: true },
      { entries: ["!keep.txt", "*.txt"], path: "keep.txt", ignored: true },
      { entries: ["build/", "!build/keep.txt"], path: "build/keep.txt", ignored: true },
      { entries: ["/a/b", "!a"], path: "a/b", isDirectory: true, ignored: true },
      { entries: ["build", "!keep.txt"], path: "build/keep.txt", ignored: true },
      { entries: ["build/", "!build/keep.txt"], path: "build/keep.txt", ignored: true },
      { entries: ["a*", "!abc"], path: "abc", isDirectory: true, ignored: false },
      { entries: ["a*", "!abc"], path: "abc/x", ignored: false },
      { entries: ["a*", "!abc"], path: "abd/x", ignored: true },
      { entries: ["cache", "!cache/"], path: "cache", isDirectory: true, ignored: false },
      { entries: ["cache", "!cache/"], path: "cache", isDirectory: false, ignored: true },
      { entries: ["*.txt", "!keep.txt", "*.txt"], path: "keep.txt", ignored: true },
    ];
    for (const item of cases) {
      const { rules, warnings } = rulesFor(...item.entries);
      expect(warnings).toEqual([]);
      expect(matchesWorkspaceIgnoreRules(item.path, rules, item.isDirectory ?? false)).toBe(item.ignored);
    }
  });

  test("an escaped leading exclamation mark is a literal name", () => {
    const { rules, warnings } = rulesFor("\\!important");
    expect(warnings).toEqual([]);
    expect(matchesWorkspaceIgnoreRules("!important", rules)).toBe(true);
  });

  test("an invalid negation fails the whole setting open", () => {
    const compiled = rulesFor("*.txt", "!keep?.txt");
    expect(compiled.rules).toEqual([]);
    expect(compiled.warnings).toEqual([
      'ignore entry "!keep?.txt" could not be applied: only the * wildcard is supported (no ?, [ ], or \\), so no ignore rules were applied',
    ]);
  });

  test("a negation beyond the entry cap fails the whole setting open", () => {
    const entries = [
      "*.txt",
      ...Array.from({ length: MAX_WORKSPACE_IGNORE_ENTRIES - 1 }, (_, index) => `cache-${index}`),
      "!keep.txt",
    ];
    const compiled = rulesFor(...entries);
    expect(compiled.rules).toEqual([]);
    expect(compiled.warnings).toEqual([
      `ignore entry "!keep.txt" appears after the ${MAX_WORKSPACE_IGNORE_ENTRIES}-entry limit, so no ignore rules were applied`,
    ]);
  });

  test("an entry that would stop Studio carrying its own config or ignore file is skipped", () => {
    const compiled = compileWorkspaceIgnoreEntries(
      ["*", "*.json", "somic.runtime.json", ".*", ".gitignore", ".next"],
      [DEV_SERVER_CONFIG_FILE, ".gitignore"],
    );
    expect(compiled.rules).toEqual([{ kind: "name", pattern: ".next", directoryOnly: false }]);
    expect(compiled.warnings).toHaveLength(5);
    expect(compiled.warnings.every((warning) => warning.includes("would stop Studio from copying"))).toBe(true);
  });

  test("duplicates collapse and the list is capped", () => {
    expect(rulesFor(".next", "**/.next", ".next/").rules).toEqual([
      { kind: "name", pattern: ".next", directoryOnly: false },
      { kind: "name", pattern: ".next", directoryOnly: true },
    ]);
    const many = Array.from({ length: MAX_WORKSPACE_IGNORE_ENTRIES + 5 }, (_, index) => `cache-${index}`);
    const capped = rulesFor(...many);
    expect(capped.rules).toHaveLength(MAX_WORKSPACE_IGNORE_ENTRIES);
    expect(capped.warnings).toEqual([`ignore entries after the first ${MAX_WORKSPACE_IGNORE_ENTRIES} were skipped`]);
  });

  test("the scanner receives rules as tagged argv data", () => {
    expect(workspaceIgnoreScannerArgs(rulesFor(".next", "/tmp/cache", "*.log", "build/", "/dist/").rules)).toEqual([
      "name:.next",
      "path:tmp/cache",
      "name:*.log",
      "dir-name:build",
      "dir-path:dist",
    ]);
  });

  test("push-down keeps only positive rules that later negations cannot override", () => {
    const cases = [
      ["cache*", "!cache-a"],
      ["cache-a", "!cache*"],
      ["cache*", "!*tmp"],
      ["cache*", "!root/cache-a"],
      ["root/cache", "!root/cache"],
      ["root/cache", "!cache"],
    ] as const;
    for (const entries of cases) {
      expect(negationSafeIgnoreRules(rulesFor(...entries).rules)).toEqual([]);
    }

    const ancestorOnly = rulesFor("build", "!build/keep.txt").rules;
    expect(negationSafeIgnoreRules(ancestorOnly)).toEqual([{ kind: "name", pattern: "build", directoryOnly: false }]);

    const noNegation = rulesFor("node_modules", "/tmp/cache").rules;
    expect(negationSafeIgnoreRules(noNegation)).toEqual([...noNegation]);
  });

  test("scanner args never contain negations or positives a later negation can override", () => {
    expect(workspaceIgnoreScannerArgs(rulesFor("*.txt", "!keep.txt", "node_modules").rules)).toEqual([
      "name:node_modules",
    ]);
  });

  test("push-down rules never prune a path the host keeps", () => {
    const cases = [
      ["*.txt", "!keep.txt"],
      ["a*", "!abc"],
      ["/a/b", "!a"],
      ["build/", "!build/keep.txt"],
      ["build", "!keep.txt"],
      ["*.txt", "!keep.txt", "*.txt"],
    ];
    for (const entries of cases) {
      const rules = rulesFor(...entries).rules;
      const safe = negationSafeIgnoreRules(rules);
      for (const path of [
        "keep.txt",
        "n01.txt",
        "abc",
        "abc/x",
        "abd/x",
        "a/b",
        "build",
        "build/keep.txt",
        "build/other.txt",
      ]) {
        for (const isDirectory of [false, true]) {
          const hostIgnored = matchesWorkspaceIgnoreRules(path, rules, isDirectory);
          const pushedIgnored = matchesWorkspaceIgnoreRules(path, safe, isDirectory);
          expect(pushedIgnored && !hostIgnored).toBe(false);
        }
      }
    }
  });
});

describe("the ignore setting in somic.runtime.json", () => {
  test("a list is read beside the other fields, or at the top level next to a nested app object", () => {
    expect(
      parseRuntimeIgnoreSetting(JSON.stringify({ app: { dev_command: "bun dev" }, ignore: [".next"] })).setting,
    ).toEqual({ kind: "list", entries: [".next"] });
    expect(parseRuntimeIgnoreSetting(JSON.stringify({ ignore: [".next", "vendor/"] })).setting).toEqual({
      kind: "list",
      entries: [".next", "vendor/"],
    });
    expect(
      parseRuntimeIgnoreSetting(JSON.stringify({ app: { dev_command: "bun dev", ignore: ["tmp"] } })).setting,
    ).toEqual({ kind: "list", entries: ["tmp"] });
  });

  test("a string names a .gitignore-style file inside the project", () => {
    expect(parseRuntimeIgnoreSetting(JSON.stringify({ ignore: " .gitignore " })).setting).toEqual({
      kind: "file",
      path: ".gitignore",
    });
    for (const unsafe of ["../outside", "/etc/passwd", "a//b", "a\\b", "", "x\ud800"]) {
      const parsed = parseRuntimeIgnoreSetting(JSON.stringify({ ignore: unsafe }));
      expect(parsed.setting).toEqual({ kind: "none" });
      expect(parsed.warnings).toHaveLength(1);
    }
  });

  test("a broken setting warns and applies nothing, and never depends on the dev-server fields", () => {
    expect(parseRuntimeIgnoreSetting("{not json").warnings[0]).toContain("not valid JSON");
    expect(parseRuntimeIgnoreSetting(JSON.stringify({ ignore: 42 })).setting).toEqual({ kind: "none" });
    const mixed = parseRuntimeIgnoreSetting(JSON.stringify({ port: "not-a-port", ignore: [".next", 7] }));
    expect(mixed.setting).toEqual({ kind: "list", entries: [".next"] });
    expect(mixed.warnings).toEqual(["ignore[1] skipped: entries must be strings"]);
    expect(parseRuntimeIgnoreSetting(JSON.stringify({ dev_command: "bun dev" }))).toEqual({
      setting: { kind: "none" },
      warnings: [],
    });
  });
});

describe("loading a project's ignore rules from the tree being copied", () => {
  test("no somic.runtime.json means no rules and no warning", async () => {
    expect(await loadWorkspaceIgnoreRules(readerFor({}))).toEqual({ rules: [], warnings: [], usable: true });
    expect(
      await loadWorkspaceIgnoreRules(readerFor({ [DEV_SERVER_CONFIG_FILE]: JSON.stringify({ dev_command: "x" }) })),
    ).toEqual({ rules: [], warnings: [], usable: true });
  });

  test("the list form compiles its entries", async () => {
    const loaded = await loadWorkspaceIgnoreRules(
      readerFor({ [DEV_SERVER_CONFIG_FILE]: JSON.stringify({ ignore: [".next", "logs/*.log"] }) }),
    );
    expect(loaded.rules).toEqual([{ kind: "name", pattern: ".next", directoryOnly: false }]);
    expect(loaded.warnings).toHaveLength(1);
    expect(loaded.usable).toBe(true);
  });

  test("the file form reads the named file and protects it", async () => {
    const loaded = await loadWorkspaceIgnoreRules(
      readerFor({
        [DEV_SERVER_CONFIG_FILE]: JSON.stringify({ ignore: "config/studio.ignore" }),
        "config/studio.ignore": "# caches\r\n.next\n/vendor/\n\n*.ignore\n",
      }),
    );
    expect(loaded.rules).toEqual([
      { kind: "name", pattern: ".next", directoryOnly: false },
      { kind: "path", pattern: "vendor", directoryOnly: true },
    ]);
    expect(loaded.warnings).toEqual([
      'ignore entry "*.ignore" skipped: it would stop Studio from copying config/studio.ignore',
    ]);
  });

  test("a missing ignore file, an unreadable config, or an oversized file applies nothing and says why", async () => {
    const missing = await loadWorkspaceIgnoreRules(
      readerFor({ [DEV_SERVER_CONFIG_FILE]: JSON.stringify({ ignore: ".gitignore" }) }),
    );
    expect(missing.rules).toEqual([]);
    expect(missing.usable).toBe(false);
    expect(missing.warnings[0]).toContain(".gitignore does not exist");

    const unreadable = await loadWorkspaceIgnoreRules(async () => ({ kind: "unreadable" }));
    expect(unreadable.rules).toEqual([]);
    expect(unreadable.usable).toBe(false);
    const broken = await loadWorkspaceIgnoreRules(readerFor({ [DEV_SERVER_CONFIG_FILE]: '{"ignore": [".next"' }));
    expect(broken).toMatchObject({ rules: [], usable: false });
    expect(unreadable.warnings[0]).toContain("could not be read");

    const oversized = await loadWorkspaceIgnoreRules(async (_path, maxBytes) => ({
      kind: "data",
      bytes: Buffer.alloc(maxBytes + 1, 0x20),
    }));
    expect(oversized.rules).toEqual([]);
    expect(oversized.warnings[0]).toContain("could not be read");

    const throwing = await loadWorkspaceIgnoreRules(async () => {
      throw new Error("transport down");
    });
    expect(throwing.rules).toEqual([]);
  });
});

describe("the sandbox ignore-file read", () => {
  // The read runs as root over a tree the chat can change. The chat swaps a
  // folder for a link to another chat's login after any check: a `head` shim
  // lands the swap between a shell check and its read, and the walker meets
  // the link when it opens the folder.
  test.skipIf(!Bun.which("python3"))("never follows a folder swapped for a link to another chat's login", async () => {
    const base = await mkdtemp(join(tmpdir(), "ignore-read-swap-"));
    const root = join(base, "project");
    const secret = join(base, "awesomic-provider-auth", "other-session");
    const shimBin = join(base, "bin");
    try {
      await mkdir(join(root, "dir"), { recursive: true });
      await writeFile(join(root, "dir", "auth.json"), "decoy");
      await mkdir(secret, { recursive: true });
      await writeFile(join(secret, "auth.json"), "other chat token");
      await mkdir(shimBin);
      const swap = `rm -rf "${root}/dir"; ln -s "${secret}" "${root}/dir"`;
      await writeFile(join(shimBin, "head"), `#!/bin/sh\n${swap}\nexec /usr/bin/head "$@"\n`);
      await chmod(join(shimBin, "head"), 0o755);
      const sandbox = {
        async runCommand(cmd: string, args: string[], opts?: { cwd?: string }) {
          if (cmd.endsWith("python3")) {
            await rm(join(root, "dir"), { recursive: true });
            await symlink(secret, join(root, "dir"));
          }
          const run = Bun.spawnSync([cmd, ...args], { cwd: opts?.cwd, env: { PATH: `${shimBin}:/usr/bin:/bin` } });
          return { exitCode: run.exitCode ?? 1, stdout: run.stdout.toString(), stderr: run.stderr.toString() };
        },
      } as unknown as SandboxHandle;

      const read = await sandboxWorkspaceIgnoreFileReader(sandbox, root)("dir/auth.json", 1024);
      expect(read.kind).toBe("unreadable");
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
