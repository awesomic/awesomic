import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { publishTestChatContext } from "../../agent/__tests__/chat-context-fixture.ts";
import { resolveChatContextRoot } from "../../agent/chat-context.ts";
import { WORKSPACE_PROVIDER_CAPABILITY_ROOTS } from "../../agent/workspace-platform-files.ts";
import type { DetachedCommand, SandboxHandle } from "../backend.ts";
import {
  LIST_SANDBOX_CAPABILITY_FILES_SCRIPT,
  MAX_CAPABILITY_SEED_FILES,
  PROVIDER_CAPABILITY_TREES,
  PROVIDER_SKILL_COMMAND_PREFIX,
  SANDBOX_CAPABILITIES_DIGEST_FILE,
  SANDBOX_CAPABILITIES_DIGEST_VERSION,
  SavedSkillCatalogCleanupError,
  seedSandboxCapabilities,
} from "../capabilities-seed.ts";

/** In-memory fake sandbox with a write counter (identity path mapping, Vercel-style). */
function makeSeedSandbox(): SandboxHandle & { fs: Map<string, Buffer>; readonly writes: number } {
  const fs = new Map<string, Buffer>();
  let writes = 0;
  return {
    name: "mem",
    workspaceRoot: "/vercel/sandbox",
    isPersistent: false,
    fs,
    get writes() {
      return writes;
    },
    async readFile(p) {
      return fs.get(p) ?? null;
    },
    async writeFile(p, c) {
      writes++;
      fs.set(p, Buffer.from(c));
    },
    async removeFile(p) {
      fs.delete(p);
    },
    async exists(p) {
      return fs.has(p);
    },
    async mkdir() {},
    async runCommand(cmd, args, options) {
      if (cmd === "sh" && args[0] === "-c" && args[2] === "studio-capability-list") {
        // The listing a real sandbox prints: `<sha256>  <root-relative path>` per file.
        const destination = args[3] ?? "";
        const records = [...fs.entries()].flatMap(([path, content]) => {
          if (!path.startsWith(`${destination}/`)) return [];
          const rel = path.slice(destination.length + 1);
          if (!args.slice(6).some((root) => rel === root || rel.startsWith(`${root}/`))) return [];
          return [`${createHash("sha256").update(content).digest("hex")}  ${rel}\0`];
        });
        return { exitCode: 0, stdout: records.join(""), stderr: "" };
      }
      if (
        cmd === "sh" &&
        args[0] === "-c" &&
        (args[2] === "studio-saved-skill-cleanup" || args[2] === "studio-capability-tree-cleanup")
      ) {
        for (const root of args.slice(3)) {
          const absoluteRoot = root.startsWith("/") ? root : join(options?.cwd ?? "", root);
          for (const path of [...fs.keys()]) {
            if (path === absoluteRoot || path.startsWith(`${absoluteRoot}/`)) fs.delete(path);
          }
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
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

/** Host workspace carrying all three provider capability trees. */
async function makeHostWorkspace(canonicalProject = false): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "cap-seed-"));
  const ws = canonicalProject ? join(root, "projects", "10000000-0000-4000-8000-000000000001") : root;
  await mkdir(ws, { recursive: true });
  await mkdir(join(ws, ".claude/skills/remotion-video"), { recursive: true });
  await writeFile(
    join(ws, ".claude/skills/remotion-video/SKILL.md"),
    "run bun ./.codex/skills/remotion-video/render-video.ts doctor",
  );
  await mkdir(join(ws, ".codex/skills/remotion-video"), { recursive: true });
  await writeFile(
    join(ws, ".codex/skills/remotion-video/SKILL.md"),
    "run bun ./.codex/skills/remotion-video/render-video.ts doctor",
  );
  await mkdir(join(ws, ".codex/agents"), { recursive: true });
  await writeFile(join(ws, ".codex/agents/researcher.md"), "codex agent");
  await mkdir(join(ws, ".opencode/skills/remotion-video"), { recursive: true });
  await writeFile(
    join(ws, ".opencode/skills/remotion-video/SKILL.md"),
    "run bun ./.codex/skills/remotion-video/render-video.ts doctor",
  );
  return ws;
}

describe("seedSandboxCapabilities", () => {
  test("seeds only the chat context capability tree while preserving the project cwd", async () => {
    const ws = await makeHostWorkspace(true);
    const contextRoot = await publishTestChatContext(ws, "chat-a");
    await mkdir(join(contextRoot, ".codex/skills/private"), { recursive: true });
    await writeFile(join(contextRoot, ".codex/skills/private/SKILL.md"), "chat-a only");
    const sb = makeSeedSandbox();

    const result = await seedSandboxCapabilities(sb, ws, "codex", contextRoot);

    expect(sb.fs.get(join(contextRoot, ".codex/skills/private/SKILL.md"))?.toString()).toBe("chat-a only");
    expect(sb.fs.has(join(ws, ".codex/skills/remotion-video/SKILL.md"))).toBe(false);
    expect(sb.fs.has(join(contextRoot, SANDBOX_CAPABILITIES_DIGEST_FILE))).toBe(true);
    expect(result.seeded).toBe(true);
  });

  test("codex seeds .codex/skills AND .codex/agents, never other providers' trees", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();

    const result = await seedSandboxCapabilities(sb, ws, "codex");

    expect(sb.fs.get(join(ws, ".codex/skills/remotion-video/SKILL.md"))?.toString()).toContain(
      "./.codex/skills/remotion-video/render-video.ts",
    );
    expect(sb.fs.get(join(ws, ".codex/agents/researcher.md"))?.toString()).toBe("codex agent");
    expect(sb.fs.has(join(ws, ".claude/skills/remotion-video/SKILL.md"))).toBe(false);
    expect(sb.fs.has(join(ws, ".opencode/skills/remotion-video/SKILL.md"))).toBe(false);
    expect(result.seeded).toBe(true);
    expect(result.count).toBe(2);
  });

  test("claude seeds only .claude/skills", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();

    const result = await seedSandboxCapabilities(sb, ws, "claude");

    const skill = sb.fs.get(join(ws, ".claude/skills/remotion-video/SKILL.md"))?.toString() ?? "";
    expect(skill).toContain("./.claude/skills/remotion-video/render-video.ts");
    expect(skill).not.toContain("./.codex/skills/");
    expect(sb.fs.has(join(ws, ".codex/skills/remotion-video/SKILL.md"))).toBe(false);
    expect(result.count).toBe(1);
  });

  test("opencode seed rewrites canonical codex skill command paths", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();

    await seedSandboxCapabilities(sb, ws, "opencode");

    const skill = sb.fs.get(join(ws, ".opencode/skills/remotion-video/SKILL.md"))?.toString() ?? "";
    expect(skill).toContain("./.opencode/skills/remotion-video/render-video.ts");
    expect(skill).not.toContain("./.codex/skills/");
  });

  test("writes the digest marker inside the sandbox after seeding", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();

    await seedSandboxCapabilities(sb, ws, "claude");

    const marker = sb.fs.get(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE));
    expect(marker?.toString().trim().length ?? 0).toBeGreaterThan(0);
  });

  test("a matching digest still exact-restores provider-mutated capability bytes", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();

    await seedSandboxCapabilities(sb, ws, "codex");
    const skillPath = join(ws, ".codex/skills/remotion-video/SKILL.md");
    const expected = sb.fs.get(skillPath)?.toString();
    sb.fs.set(skillPath, Buffer.from("provider-mutated handbook"));
    const writesAfterFirst = sb.writes;

    const second = await seedSandboxCapabilities(sb, ws, "codex");

    expect(second.seeded).toBe(true);
    expect(second.count).toBeGreaterThan(0);
    expect(sb.writes).toBeGreaterThan(writesAfterFirst);
    expect(sb.fs.get(skillPath)?.toString()).toBe(expected);
  });

  test("changed host content re-seeds and rewrites the marker", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();

    await seedSandboxCapabilities(sb, ws, "claude");
    const markerBefore = sb.fs.get(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE))?.toString();

    await writeFile(
      join(ws, ".claude/skills/remotion-video/SKILL.md"),
      "updated bun ./.codex/skills/remotion-video/render-video.ts doctor",
    );
    const result = await seedSandboxCapabilities(sb, ws, "claude");

    expect(result.seeded).toBe(true);
    expect(sb.fs.get(join(ws, ".claude/skills/remotion-video/SKILL.md"))?.toString()).toContain(
      "./.claude/skills/remotion-video/render-video.ts",
    );
    const markerAfter = sb.fs.get(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE))?.toString();
    expect(markerAfter).toBeDefined();
    expect(markerAfter).not.toBe(markerBefore);
  });

  test("a static digest change exact-replaces the active tree and removes deleted skills", async () => {
    const ws = await makeHostWorkspace();
    const removedRoot = join(ws, ".codex/skills/remove-me");
    await mkdir(removedRoot, { recursive: true });
    await writeFile(join(removedRoot, "SKILL.md"), "remove me");
    const sb = makeSeedSandbox();

    await seedSandboxCapabilities(sb, ws, "codex");
    expect(sb.fs.has(join(removedRoot, "SKILL.md"))).toBe(true);

    await rm(removedRoot, { recursive: true, force: true });
    const second = await seedSandboxCapabilities(sb, ws, "codex");

    expect(second.staticCapabilitiesComplete).toBe(true);
    expect(sb.fs.has(join(removedRoot, "SKILL.md"))).toBe(false);
    expect(sb.fs.has(join(ws, ".codex/skills/remotion-video/SKILL.md"))).toBe(true);
  });

  test("an unversioned warm-sandbox marker forces exact active-tree cleanup", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    await seedSandboxCapabilities(sb, ws, "codex");
    const markerPath = join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE);
    const versionedMarker = sb.fs.get(markerPath)?.toString().trim() ?? "";
    sb.fs.set(markerPath, Buffer.from(`${versionedMarker.split(":").at(-1)}\n`));
    const stalePath = join(ws, ".codex/skills/stale-private/SKILL.md");
    sb.fs.set(stalePath, Buffer.from("stale private bytes"));

    await seedSandboxCapabilities(sb, ws, "codex");

    expect(sb.fs.has(stalePath)).toBe(false);
    expect(sb.fs.get(markerPath)?.toString()).toStartWith(`${SANDBOX_CAPABILITIES_DIGEST_VERSION}:codex:`);
  });

  test("a provider switch removes every inactive provider capability tree", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    sb.fs.set(join(ws, ".claude/skills/private/SKILL.md"), Buffer.from("stale claude private"));
    sb.fs.set(join(ws, ".opencode/skills/private/SKILL.md"), Buffer.from("stale opencode private"));
    sb.fs.set(join(ws, "keep.txt"), Buffer.from("unrelated"));

    await seedSandboxCapabilities(sb, ws, "codex");

    expect(sb.fs.has(join(ws, ".claude/skills/private/SKILL.md"))).toBe(false);
    expect(sb.fs.has(join(ws, ".opencode/skills/private/SKILL.md"))).toBe(false);
    expect(sb.fs.get(join(ws, "keep.txt"))?.toString()).toBe("unrelated");
  });

  test("exactly replaces a saved-skill catalog in a reused sandbox without touching siblings", async () => {
    const ws = await makeHostWorkspace(true);
    const contextRoot = await publishTestChatContext(ws, "chat-a");
    const hostCatalogRoot = join(contextRoot, ".codex/skills/studio-saved-skill-catalog");
    const remoteCatalogRoot = join(contextRoot, ".codex/skills/studio-saved-skill-catalog");
    await mkdir(join(hostCatalogRoot, "launch-qa"), { recursive: true });
    await writeFile(join(hostCatalogRoot, "catalog.json"), '{"skills":[{"slug":"launch-qa"}]}');
    await writeFile(join(hostCatalogRoot, "launch-qa/SKILL.md"), "PRIVATE_V1");
    const sb = makeSeedSandbox();
    sb.fs.set(join(contextRoot, "keep.txt"), Buffer.from("sibling"));
    sb.fs.set(join(ws, "project.txt"), Buffer.from("project"));

    await seedSandboxCapabilities(sb, ws, "codex", contextRoot, undefined, true);
    expect(sb.fs.get(join(remoteCatalogRoot, "launch-qa/SKILL.md"))?.toString()).toBe("PRIVATE_V1");

    await rm(hostCatalogRoot, { recursive: true, force: true });
    await mkdir(hostCatalogRoot, { recursive: true });
    await writeFile(join(hostCatalogRoot, "catalog.json"), '{"skills":[]}');
    const second = await seedSandboxCapabilities(sb, ws, "codex", contextRoot, undefined, true);

    expect(second.skipped).toEqual({});
    expect(sb.fs.has(join(remoteCatalogRoot, "launch-qa/SKILL.md"))).toBe(false);
    expect(sb.fs.get(join(remoteCatalogRoot, "catalog.json"))?.toString()).toBe('{"skills":[]}');
    expect(sb.fs.get(join(contextRoot, "keep.txt"))?.toString()).toBe("sibling");
    expect(sb.fs.get(join(ws, "project.txt"))?.toString()).toBe("project");
  });

  test("delivers dot-directory catalog entries and drops an old-layout entry from a reused sandbox", async () => {
    // The materializer writes each entry under `<slug>/.skill/` so native skill
    // scanners skip it; the seed must still carry that dot-directory whole.
    const ws = await makeHostWorkspace();
    const catalogRoot = join(ws, ".codex/skills/studio-saved-skill-catalog");
    await mkdir(join(catalogRoot, "launch-qa/.skill/references"), { recursive: true });
    await writeFile(join(catalogRoot, "catalog.json"), '{"skills":[{"slug":"launch-qa"}]}');
    await writeFile(join(catalogRoot, "launch-qa/.skill/SKILL.md"), "PRIVATE_V2");
    await writeFile(join(catalogRoot, "launch-qa/.skill/references/checklist.md"), "CHECKLIST");
    const sb = makeSeedSandbox();
    sb.fs.set(join(catalogRoot, "launch-qa/SKILL.md"), Buffer.from("OLD_LAYOUT_V1"));

    const result = await seedSandboxCapabilities(sb, ws, "codex", null, undefined, true);

    expect(result.skipped).toEqual({});
    expect(result.savedSkillCatalogDelivered).toBe(true);
    expect(result.savedSkillCatalogFileCount).toBe(3);
    expect(sb.fs.get(join(catalogRoot, "launch-qa/.skill/SKILL.md"))?.toString()).toBe("PRIVATE_V2");
    expect(sb.fs.get(join(catalogRoot, "launch-qa/.skill/references/checklist.md"))?.toString()).toBe("CHECKLIST");
    expect(sb.fs.has(join(catalogRoot, "launch-qa/SKILL.md"))).toBe(false);
  });

  test("removes a root-owned saved-skill catalog through the trusted control lane on reuse", async () => {
    const ws = await makeHostWorkspace();
    const catalogRoot = join(ws, ".codex/skills/studio-saved-skill-catalog");
    const stalePath = join(catalogRoot, "private/SKILL.md");
    await mkdir(join(catalogRoot, "current"), { recursive: true });
    await writeFile(join(catalogRoot, "catalog.json"), '{"skills":[{"slug":"current"}]}');
    await writeFile(join(catalogRoot, "current/SKILL.md"), "CURRENT");
    const sb = makeSeedSandbox();
    sb.fs.set(stalePath, Buffer.from("ROOT_OWNED_STALE"));
    const rootOwnedRoots = new Set([catalogRoot]);
    const originalRunCommand = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, options) => {
      if (args[2] === "studio-saved-skill-cleanup") {
        if (
          options?.trustedControlPlane !== "file-bridge" &&
          args.slice(3).some((root) => rootOwnedRoots.has(join(ws, root)))
        ) {
          return { exitCode: 1, stdout: "", stderr: "tenant cannot remove root-owned catalog" };
        }
        rootOwnedRoots.clear();
      }
      return originalRunCommand(cmd, args, options);
    };

    const result = await seedSandboxCapabilities(sb, ws, "codex", null, undefined, true);

    expect(result.savedSkillCatalogDelivered).toBe(true);
    expect(sb.fs.has(stalePath)).toBe(false);
    expect(sb.fs.get(join(catalogRoot, "current/SKILL.md"))?.toString()).toBe("CURRENT");
    expect(rootOwnedRoots.size).toBe(0);
  });

  test("a provider switch clears every stale catalog tree before writing only the active provider copy", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    for (const providerDir of [".claude", ".codex", ".opencode"]) {
      sb.fs.set(
        join(ws, providerDir, "skills/studio-saved-skill-catalog/private/SKILL.md"),
        Buffer.from(`stale ${providerDir}`),
      );
    }
    const hostCatalogRoot = join(ws, ".claude/skills/studio-saved-skill-catalog");
    await mkdir(join(hostCatalogRoot, "current"), { recursive: true });
    await writeFile(join(hostCatalogRoot, "catalog.json"), '{"skills":[{"slug":"current"}]}');
    await writeFile(join(hostCatalogRoot, "current/SKILL.md"), "CURRENT_CLAUDE");

    const result = await seedSandboxCapabilities(sb, ws, "claude", null, undefined, true);

    expect(result.savedSkillCatalogDelivered).toBe(true);
    expect(sb.fs.get(join(hostCatalogRoot, "current/SKILL.md"))?.toString()).toBe("CURRENT_CLAUDE");
    expect(sb.fs.has(join(ws, ".codex/skills/studio-saved-skill-catalog/private/SKILL.md"))).toBe(false);
    expect(sb.fs.has(join(ws, ".opencode/skills/studio-saved-skill-catalog/private/SKILL.md"))).toBe(false);
  });

  test("a partial catalog transfer removes private V1, reports no delivery, then retries exact V2", async () => {
    const ws = await makeHostWorkspace();
    const hostCatalogRoot = join(ws, ".codex/skills/studio-saved-skill-catalog");
    await mkdir(join(hostCatalogRoot, "launch-qa"), { recursive: true });
    await writeFile(join(hostCatalogRoot, "catalog.json"), '{"skills":[{"slug":"launch-qa"}]}');
    await writeFile(join(hostCatalogRoot, "launch-qa/SKILL.md"), "PRIVATE_V2");
    const sb = makeSeedSandbox();
    const remoteHandbook = join(hostCatalogRoot, "launch-qa/SKILL.md");
    sb.fs.set(remoteHandbook, Buffer.from("PRIVATE_V1"));
    sb.fs.set(join(ws, "keep.txt"), Buffer.from("sibling"));
    const originalWrite = sb.writeFile.bind(sb);
    let failV2 = true;
    sb.writeFile = async (path, content) => {
      if (failV2 && path === remoteHandbook) throw new Error("injected V2 transfer failure");
      await originalWrite(path, content);
    };

    const first = await seedSandboxCapabilities(sb, ws, "codex", null, undefined, true);
    expect(first.savedSkillCatalogDelivered).toBe(false);
    expect(first.skipped.transfer_failed).toBe(1);
    expect(sb.fs.has(remoteHandbook)).toBe(false);

    failV2 = false;
    const second = await seedSandboxCapabilities(sb, ws, "codex", null, undefined, true);
    expect(second.savedSkillCatalogDelivered).toBe(true);
    expect(sb.fs.get(remoteHandbook)?.toString()).toBe("PRIVATE_V2");
    expect(sb.fs.get(join(ws, "keep.txt"))?.toString()).toBe("sibling");
  });

  test("removes a stale saved-skill catalog when lookup is unavailable", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    const remoteCatalogRoot = join(ws, ".codex/skills/studio-saved-skill-catalog");
    sb.fs.set(join(remoteCatalogRoot, "private/SKILL.md"), Buffer.from("stale private bytes"));

    const result = await seedSandboxCapabilities(sb, ws, "codex", null, undefined, false);

    expect(result.skipped).toEqual({});
    expect(sb.fs.has(join(remoteCatalogRoot, "private/SKILL.md"))).toBe(false);
  });

  test("treats an absent destination root as clean without using it as the command cwd", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    const destinationRoot = "/vercel/sandbox/artifacts/.somic-chat-contexts/project/chat-new";
    const originalRunCommand = sb.runCommand.bind(sb);
    let cleanupCalls = 0;
    sb.runCommand = async (cmd, args, options) => {
      if (args[2] === "studio-saved-skill-cleanup" || args[2] === "studio-capability-tree-cleanup") {
        cleanupCalls += 1;
        expect(options?.cwd).toBe(sb.workspaceRoot);
        expect(args.slice(3).every((root) => root.startsWith(`${destinationRoot}/`))).toBe(true);
      }
      return originalRunCommand(cmd, args, options);
    };

    await expect(seedSandboxCapabilities(sb, ws, "codex", null, destinationRoot, true)).resolves.toMatchObject({
      staticCapabilitiesComplete: true,
    });
    expect(cleanupCalls).toBeGreaterThan(0);
  });

  test("fails closed when the exact saved-skill catalog cleanup cannot be proven", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    sb.fs.set(join(ws, ".codex/skills/studio-saved-skill-catalog/private/SKILL.md"), Buffer.from("stale"));
    sb.runCommand = async () => ({
      exitCode: 1,
      stdout: "",
      stderr: "cleanup failed",
    });

    await expect(seedSandboxCapabilities(sb, ws, "codex", null, undefined, true)).rejects.toMatchObject({
      name: "SavedSkillCatalogCleanupError",
      message: "saved skill catalog cleanup failed: catalog cleanup command failed (1): cleanup failed",
      cause: expect.objectContaining({ message: "catalog cleanup command failed (1): cleanup failed" }),
    });
  });

  test("preserves a catalog cleanup spawn failure as the typed error cause", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    const spawnFailure = new Error("sandbox command spawn failed");
    sb.runCommand = async () => {
      throw spawnFailure;
    };

    let caught: unknown;
    try {
      await seedSandboxCapabilities(sb, ws, "codex", null, undefined, true);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SavedSkillCatalogCleanupError);
    expect((caught as Error).cause).toBe(spawnFailure);
  });

  test("fails closed when an inactive provider capability tree cannot be removed", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    const originalRunCommand = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, options) => {
      if (args[2] === "studio-capability-tree-cleanup") {
        return { exitCode: 1, stdout: "", stderr: "cleanup failed" };
      }
      return originalRunCommand(cmd, args, options);
    };

    await expect(seedSandboxCapabilities(sb, ws, "codex", null, undefined, true)).rejects.toThrow(
      "sandbox capability tree cleanup failed",
    );
  });

  test("cleanup proof rejects a surviving dangling catalog-root symlink", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    sb.runCommand = async (_cmd, args) => ({
      exitCode: args[1]?.includes('[ ! -L "$path" ]') ? 1 : 0,
      stdout: "",
      stderr: "dangling catalog symlink survived",
    });

    await expect(seedSandboxCapabilities(sb, ws, "codex", null, undefined, true)).rejects.toThrow(
      "saved skill catalog cleanup failed",
    );
  });

  test("symlinks in the host tree are skipped, never followed", async () => {
    const ws = await makeHostWorkspace();
    await writeFile(join(ws, "secret.txt"), "host secret outside the tree");
    await symlink(join(ws, "secret.txt"), join(ws, ".claude/skills/evil.md"));
    const sb = makeSeedSandbox();
    const staleSandboxSkill = join(ws, ".claude/skills/prior-private/SKILL.md");
    sb.fs.set(staleSandboxSkill, Buffer.from("prior actor private bytes"));

    const result = await seedSandboxCapabilities(sb, ws, "claude");

    expect(sb.fs.has(join(ws, ".claude/skills/evil.md"))).toBe(false);
    expect(sb.fs.has(staleSandboxSkill)).toBe(false);
    expect(result.skipped.symlink).toBe(1);
    expect(result.count).toBe(0);
    expect(sb.fs.has(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE))).toBe(false);
  });

  test("missing provider tree records the exact empty-set digest after cleanup", async () => {
    const ws = await mkdtemp(join(tmpdir(), "cap-seed-empty-"));
    const sb = makeSeedSandbox();
    sb.fs.set(join(ws, ".opencode/skills/stale/SKILL.md"), Buffer.from("left by an earlier turn"));

    const result = await seedSandboxCapabilities(sb, ws, "opencode");

    expect(result.seeded).toBe(false);
    expect(result.count).toBe(0);
    expect(sb.fs.has(join(ws, ".opencode/skills/stale/SKILL.md"))).toBe(false);
    expect(sb.writes).toBe(1);
    expect(sb.fs.get(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE))?.toString()).toStartWith(
      `${SANDBOX_CAPABILITIES_DIGEST_VERSION}:opencode:`,
    );
  });

  test("fails closed for an uninitialized or legacy in-project chat context root", async () => {
    const ws = await makeHostWorkspace(true);
    const uninitialized = resolveChatContextRoot(ws, "chat-a");
    await mkdir(join(uninitialized, ".codex/skills/private"), { recursive: true });
    await writeFile(join(uninitialized, ".codex/skills/private/SKILL.md"), "untrusted");

    await expect(seedSandboxCapabilities(makeSeedSandbox(), ws, "codex", uninitialized)).rejects.toThrow(
      "chat context",
    );
    await expect(
      seedSandboxCapabilities(makeSeedSandbox(), ws, "codex", join(ws, ".context", "chat-a")),
    ).rejects.toThrow("chat context root");
  });

  test("a failed file write does not persist the marker, so the next turn retries", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    const originalWrite = sb.writeFile.bind(sb);
    let failed = false;
    sb.writeFile = async (p, c) => {
      if (!failed && p.endsWith("researcher.md")) {
        failed = true;
        throw new Error("rpc write failed");
      }
      await originalWrite(p, c);
    };

    const first = await seedSandboxCapabilities(sb, ws, "codex");

    expect(first.skipped.transfer_failed).toBe(1);
    expect(sb.fs.has(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE))).toBe(false);

    const second = await seedSandboxCapabilities(sb, ws, "codex");
    expect(second.seeded).toBe(true);
    expect(sb.fs.get(join(ws, ".codex/agents/researcher.md"))?.toString()).toBe("codex agent");
    expect(sb.fs.has(join(ws, SANDBOX_CAPABILITIES_DIGEST_FILE))).toBe(true);
  });

  test("contracts are pinned: marker path, file-count cap, provider tree map", () => {
    expect(SANDBOX_CAPABILITIES_DIGEST_FILE).toBe(".somic/capabilities-digest");
    expect(SANDBOX_CAPABILITIES_DIGEST_VERSION).toBe("exact-v2");
    expect(MAX_CAPABILITY_SEED_FILES).toBe(2000);
    expect(PROVIDER_CAPABILITY_TREES).toEqual({
      claude: [".claude/skills"],
      codex: [".codex/skills", ".codex/agents"],
      opencode: [".opencode/skills"],
      // Cursor reuses the canonical codex trees for now (host-only; sandbox fail-closed).
      cursor: [".codex/skills", ".codex/agents"],
    });
    // A legacy task listing hides exactly these trees at its root (#4194).
    expect(new Set<string>(WORKSPACE_PROVIDER_CAPABILITY_ROOTS)).toEqual(
      new Set(Object.values(PROVIDER_CAPABILITY_TREES).flat()),
    );
    expect(PROVIDER_SKILL_COMMAND_PREFIX).toEqual({
      claude: "./.claude/skills/",
      codex: "./.codex/skills/",
      opencode: "./.opencode/skills/",
      cursor: "./.codex/skills/",
    });
  });
});

describe("seedSandboxCapabilities on a sandbox that already holds the trees", () => {
  test("an unchanged sandbox costs one listing: no cleanup, no write", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    await seedSandboxCapabilities(sb, ws, "codex");
    const writesAfterFirst = sb.writes;
    const commands: string[] = [];
    const listing = sb.runCommand.bind(sb);
    sb.runCommand = async (cmd, args, options) => {
      commands.push(String(args[2]));
      return listing(cmd, args, options);
    };

    const second = await seedSandboxCapabilities(sb, ws, "codex");

    expect(second).toMatchObject({ seeded: false, count: 0, skipped: {}, staticCapabilitiesComplete: true });
    expect(sb.writes).toBe(writesAfterFirst);
    expect(commands).toEqual(["studio-capability-list"]);
    await rm(ws, { recursive: true, force: true });
  });

  test("a capability file the agent changed in the sandbox takes the full seed and is restored", async () => {
    const ws = await makeHostWorkspace();
    const sb = makeSeedSandbox();
    await seedSandboxCapabilities(sb, ws, "codex");
    const seeded = join(ws, ".codex/agents/researcher.md");
    sb.fs.set(seeded, Buffer.from("tampered by the agent"));

    const second = await seedSandboxCapabilities(sb, ws, "codex");

    expect(second.count).toBeGreaterThan(0);
    expect(sb.fs.get(seeded)?.toString()).toBe("codex agent");
    await rm(ws, { recursive: true, force: true });
  });

  test("the real listing script lets a second seed of a real tree skip, and a changed byte does not", async () => {
    const ws = await makeHostWorkspace();
    const sandboxRoot = await mkdtemp(join(tmpdir(), "cap-seed-real-sandbox-"));
    const sb = makeSeedSandbox();
    // A sandbox whose files and commands are real: the listing runs in `sh`.
    sb.writeFile = async (path, content) => {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, content);
    };
    sb.readFile = async (path) => readFile(path).catch(() => null);
    sb.runCommand = async (cmd, args, options) => {
      const child = Bun.spawnSync([cmd, ...args], { cwd: options?.cwd && existsSync(options.cwd) ? options.cwd : "/" });
      return { exitCode: child.exitCode ?? 1, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
    };

    try {
      const first = await seedSandboxCapabilities(sb, ws, "codex", null, sandboxRoot);
      const second = await seedSandboxCapabilities(sb, ws, "codex", null, sandboxRoot);
      await writeFile(join(sandboxRoot, ".codex/skills/remotion-video/SKILL.md"), "changed in the sandbox");
      const third = await seedSandboxCapabilities(sb, ws, "codex", null, sandboxRoot);

      expect(first.count).toBe(2);
      expect(second.count).toBe(0);
      expect(third.count).toBe(2);
      expect(await readFile(join(sandboxRoot, ".codex/skills/remotion-video/SKILL.md"), "utf8")).toContain(
        "render-video.ts doctor",
      );
    } finally {
      await rm(ws, { recursive: true, force: true });
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  describe("LIST_SANDBOX_CAPABILITY_FILES_SCRIPT bounds (real shell)", () => {
    const list = (root: string, maxEntries: number, maxBytes: number) => {
      const child = Bun.spawnSync([
        "sh",
        "-c",
        LIST_SANDBOX_CAPABILITY_FILES_SCRIPT,
        "studio-capability-list",
        root,
        String(maxEntries),
        String(maxBytes),
        ".codex/skills",
        ".claude/skills",
      ]);
      return { exitCode: child.exitCode, records: child.stdout.toString().split("\0").filter(Boolean) };
    };

    test("more entries than the cap print one mismatch record and hash nothing", async () => {
      const root = await mkdtemp(join(tmpdir(), "cap-list-entries-"));
      try {
        for (let i = 0; i < 6; i++) {
          await mkdir(join(root, ".codex/skills/s"), { recursive: true });
          await writeFile(join(root, `.codex/skills/s/f${i}.md`), "x");
        }
        expect(list(root, 3, 1024)).toEqual({ exitCode: 0, records: ["x  entry-limit"] });
        expect(list(root, 100, 1024).records).toHaveLength(6);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });

    test("a file over the byte cap is listed as a mismatch, never hashed", async () => {
      const root = await mkdtemp(join(tmpdir(), "cap-list-bytes-"));
      try {
        await mkdir(join(root, ".claude/skills/big"), { recursive: true });
        await writeFile(join(root, ".claude/skills/big/blob.bin"), Buffer.alloc(2048));
        await writeFile(join(root, ".claude/skills/big/SKILL.md"), "small");
        const { exitCode, records } = list(root, 100, 1024);
        expect(exitCode).toBe(0);
        expect(records).toContain("x  .claude/skills/big/blob.bin");
        expect(records.some((record) => /^[a-f0-9]{64} {2}\.claude\/skills\/big\/SKILL\.md$/.test(record))).toBe(true);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});
