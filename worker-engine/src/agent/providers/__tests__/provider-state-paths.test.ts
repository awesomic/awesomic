import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  ensureProviderStateDirectories,
  isProviderStateScratchPath,
  PROVIDER_STATE_SCRATCH_ROOTS,
  resolveProviderStatePaths,
} from "../provider-state-paths.ts";

const NATIVE_STATE_WRITER = `
  import { mkdir } from "node:fs/promises";
  import { join } from "node:path";
  const writes = [
    [process.env.CLAUDE_CONFIG_DIR, ".session.jsonl"],
    [process.env.CODEX_HOME, ".session.json"],
    [process.env.XDG_STATE_HOME, "opencode.lock"],
    [process.env.CURSOR_CONFIG_DIR, "cursor.lock"],
  ];
  for (const [root, name] of writes) {
    if (!root) throw new Error("missing provider state root");
    await mkdir(root, { recursive: true });
    await Bun.write(join(root, process.env.SOMIC_NATIVE_MODE + "-" + name), process.env.SOMIC_CHAT);
  }
`;

describe("resolveProviderStatePaths", () => {
  test("derives durable provider state below a legacy task workspace", () => {
    expect(resolveProviderStatePaths("/work/project", null)).toEqual({
      stateRoot: "/work/project",
      temporaryRoot: null,
      claudeConfigDir: "/work/project/.somic-provider-state/claude",
      codexHome: "/work/project/.somic-provider-state/codex",
      openCodeConfigDir: "/work/project/.somic-provider-state/opencode",
      openCodeXdgConfigHome: "/work/project/.somic-provider-state/opencode/xdg/config",
      openCodeXdgDataHome: "/work/project/.somic-provider-state/opencode/xdg/data",
      openCodeXdgCacheHome: "/work/project/.somic-provider-state/opencode/xdg/cache",
      openCodeXdgStateHome: "/work/project/.somic-provider-state/opencode/xdg/state",
      cursorConfigDir: "/work/project/.somic-provider-state/cursor",
      thinClaudeSeedDir: "/work/project/.somic-provider-state/thin-claude",
    });
  });

  test("allows legacy provider state only at the task root bound by filesystem authority", () => {
    const taskId = "10000000-0000-4000-8000-000000000001";
    const taskRoot = `/work/artifacts/${taskId}`;
    const filesystemPolicy = {
      version: 1 as const,
      kind: "agent_task_v1" as const,
      taskId,
      taskRoot,
      temporaryRoot: "/work/artifacts/.somic-agent-turns/20000000-0000-4000-8000-000000000002",
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    };

    expect(resolveProviderStatePaths(taskRoot, null, filesystemPolicy)).toEqual({
      stateRoot: taskRoot,
      temporaryRoot: filesystemPolicy.temporaryRoot,
      claudeConfigDir: `${taskRoot}/.somic-provider-state/claude`,
      codexHome: `${taskRoot}/.somic-provider-state/codex`,
      openCodeConfigDir: `${taskRoot}/.somic-provider-state/opencode`,
      openCodeXdgConfigHome: `${taskRoot}/.somic-provider-state/opencode/xdg/config`,
      openCodeXdgDataHome: `${taskRoot}/.somic-provider-state/opencode/xdg/data`,
      openCodeXdgCacheHome: `${filesystemPolicy.temporaryRoot}/provider-state/opencode/xdg/cache`,
      openCodeXdgStateHome: `${taskRoot}/.somic-provider-state/opencode/xdg/state`,
      cursorConfigDir: `${taskRoot}/.somic-provider-state/cursor`,
      thinClaudeSeedDir: `${taskRoot}/.somic-provider-state/thin-claude`,
    });
    expect(() =>
      resolveProviderStatePaths("/work/artifacts/30000000-0000-4000-8000-000000000003", null, filesystemPolicy),
    ).toThrow(/filesystem authority requires a chat context root/);
  });

  test("derives distinct provider homes for two external chat contexts", () => {
    const projectId = "10000000-0000-4000-8000-000000000001";
    const cwd = `/work/artifacts/projects/${projectId}`;
    const firstRoot = `/work/artifacts/.somic-chat-contexts/${projectId}/first`;
    const secondRoot = `/work/artifacts/.somic-chat-contexts/${projectId}/second`;
    const first = resolveProviderStatePaths(cwd, firstRoot);
    const second = resolveProviderStatePaths(cwd, secondRoot);

    expect(first.claudeConfigDir).toBe(`${firstRoot}/.claude`);
    expect(first.temporaryRoot).toBeNull();
    expect(first.codexHome).toBe(`${firstRoot}/.codex`);
    expect(first.openCodeConfigDir).toBe(`${firstRoot}/.opencode`);
    expect(first.openCodeXdgConfigHome).toBe(`${firstRoot}/.opencode/xdg/config`);
    expect(first.openCodeXdgDataHome).toBe(`${firstRoot}/.opencode/xdg/data`);
    expect(first.openCodeXdgCacheHome).toBe(`${firstRoot}/.opencode/xdg/cache`);
    expect(first.openCodeXdgStateHome).toBe(`${firstRoot}/.opencode/xdg/state`);
    expect(first.cursorConfigDir).toBe(`${firstRoot}/.cursor`);
    expect(first.thinClaudeSeedDir).toBe(`${firstRoot}/.somic-thin-claude`);
    expect(second).not.toEqual(first);
  });

  test("rejects a context root outside the project's external context store", () => {
    const projectId = "10000000-0000-4000-8000-000000000001";
    expect(() =>
      resolveProviderStatePaths(
        `/work/artifacts/projects/${projectId}`,
        `/work/artifacts/.somic-chat-contexts/20000000-0000-4000-8000-000000000002/chat`,
      ),
    ).toThrow(/outside the chat context store/);
  });

  test("accepts an isolated child context only when the filesystem authority owns it", () => {
    const projectRoot =
      "/work/artifacts/.somic-agent-children/10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002/30000000-0000-4000-8000-000000000003/project";
    const contextRoot =
      "/work/artifacts/.somic-agent-children/10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002/30000000-0000-4000-8000-000000000003/context";
    const filesystemPolicy = {
      version: 1 as const,
      kind: "agent_project_and_context_v1" as const,
      projectRoot,
      contextRoot,
      temporaryRoot:
        "/work/artifacts/.somic-agent-children/10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000002/30000000-0000-4000-8000-000000000003/temporary",
      runtimeReadExecuteRoots: ["/usr"],
      authReadRoots: [],
    };

    const statePaths = resolveProviderStatePaths(projectRoot, contextRoot, filesystemPolicy);
    expect(statePaths.codexHome).toBe(`${contextRoot}/.codex`);
    expect(statePaths.openCodeXdgCacheHome).toBe(`${filesystemPolicy.temporaryRoot}/provider-state/opencode/xdg/cache`);
    expect(statePaths.openCodeXdgStateHome).toBe(`${contextRoot}/.opencode/xdg/state`);
    expect(() => resolveProviderStatePaths(projectRoot, contextRoot)).toThrow(/invalid chat context project id/);
    expect(() => resolveProviderStatePaths(projectRoot, `${contextRoot}-other`, filesystemPolicy)).toThrow(
      /does not match filesystem authority/,
    );
    expect(() => resolveProviderStatePaths(projectRoot, null, filesystemPolicy)).toThrow(
      /filesystem authority requires a chat context root/,
    );
  });

  test("creates nested provider state without following a context-owned symlink", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "provider-state-symlink-"));
    const projectId = "10000000-0000-4000-8000-000000000001";
    const cwd = join(artifactsRoot, "projects", projectId);
    const contextRoot = join(artifactsRoot, ".somic-chat-contexts", projectId, "active");
    const siblingRoot = join(artifactsRoot, ".somic-chat-contexts", projectId, "sibling");
    await Promise.all([
      mkdir(cwd, { recursive: true }),
      mkdir(contextRoot, { recursive: true }),
      mkdir(siblingRoot, { recursive: true }),
    ]);
    await symlink(siblingRoot, join(contextRoot, ".opencode"));

    try {
      const statePaths = resolveProviderStatePaths(cwd, contextRoot);
      expect(() => ensureProviderStateDirectories(statePaths, "opencode")).toThrow();
      expect(await Bun.file(join(siblingRoot, "xdg", "config")).exists()).toBe(false);
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("creates OpenCode cache below temporary authority without following a planted symlink", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "provider-cache-symlink-"));
    const projectId = "10000000-0000-4000-8000-000000000001";
    const turnId = "20000000-0000-4000-8000-000000000002";
    const projectRoot = join(artifactsRoot, "projects", projectId);
    const contextRoot = join(artifactsRoot, ".somic-chat-contexts", projectId, "active");
    const temporaryRoot = join(artifactsRoot, ".somic-agent-turns", turnId);
    const outside = join(artifactsRoot, "outside");
    await Promise.all(
      [projectRoot, contextRoot, temporaryRoot, outside].map((path) => mkdir(path, { recursive: true })),
    );
    await symlink(outside, join(temporaryRoot, "provider-state"));

    try {
      const statePaths = resolveProviderStatePaths(projectRoot, contextRoot, {
        version: 1,
        kind: "agent_project_and_context_v1",
        projectRoot,
        contextRoot,
        temporaryRoot,
        runtimeReadExecuteRoots: ["/usr"],
        authReadRoots: [],
      });
      expect(() => ensureProviderStateDirectories(statePaths, "opencode")).toThrow();
      expect(await Bun.file(join(outside, "opencode", "xdg", "cache")).exists()).toBe(false);
    } finally {
      await rm(artifactsRoot, { recursive: true, force: true });
    }
  });

  test("does not follow a legacy task provider-state symlink", async () => {
    const taskRoot = await mkdtemp(join(tmpdir(), "provider-state-task-symlink-"));
    const outside = await mkdtemp(join(tmpdir(), "provider-state-task-symlink-outside-"));
    await symlink(outside, join(taskRoot, ".somic-provider-state"));

    try {
      const statePaths = resolveProviderStatePaths(taskRoot, null);
      expect(() => ensureProviderStateDirectories(statePaths, "claude")).toThrow();
      expect(await Bun.file(join(outside, "claude")).exists()).toBe(false);
    } finally {
      await Promise.all([
        rm(taskRoot, { recursive: true, force: true }),
        rm(outside, { recursive: true, force: true }),
      ]);
    }
  });

  test("concurrent native state writers stay disjoint on host and sandbox-shaped paths", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "provider-state-native-"));
    const projectId = "10000000-0000-4000-8000-000000000001";
    const cwd = join(artifactsRoot, "projects", projectId);
    const contexts = [
      join(artifactsRoot, ".somic-chat-contexts", projectId, "first"),
      join(artifactsRoot, ".somic-chat-contexts", projectId, "second"),
    ] as const;
    await mkdir(cwd, { recursive: true });
    await Promise.all(contexts.map((context) => mkdir(context, { recursive: true })));
    const states = contexts.map((context) => resolveProviderStatePaths(cwd, context));

    for (const mode of ["host", "sandbox"] as const) {
      await Promise.all(
        states.map(async (state, index) => {
          const runtimePath = (path: string | null): string => {
            if (!path) throw new Error("missing provider state path");
            return mode === "sandbox" ? relative(cwd, path) : path;
          };
          const proc = Bun.spawn([process.execPath, "-e", NATIVE_STATE_WRITER], {
            cwd,
            env: {
              ...process.env,
              CLAUDE_CONFIG_DIR: runtimePath(state.claudeConfigDir),
              CODEX_HOME: runtimePath(state.codexHome),
              XDG_STATE_HOME: runtimePath(state.openCodeXdgStateHome),
              CURSOR_CONFIG_DIR: runtimePath(state.cursorConfigDir),
              SOMIC_CHAT: index === 0 ? "first" : "second",
              SOMIC_NATIVE_MODE: mode,
            },
            stdout: "pipe",
            stderr: "pipe",
          });
          const exitCode = await proc.exited;
          if (exitCode !== 0) throw new Error(await new Response(proc.stderr).text());
        }),
      );
    }

    const requiredPath = (path: string | null): string => {
      if (!path) throw new Error("missing provider state path");
      return path;
    };
    const stateRoots = (state: (typeof states)[number]) => [
      requiredPath(state.claudeConfigDir),
      state.codexHome,
      requiredPath(state.openCodeXdgStateHome),
      requiredPath(state.cursorConfigDir),
    ];
    const names = [".session.jsonl", ".session.json", "opencode.lock", "cursor.lock"];
    for (const [index, state] of states.entries()) {
      const expected = index === 0 ? "first" : "second";
      for (const mode of ["host", "sandbox"]) {
        for (const [rootIndex, root] of stateRoots(state).entries()) {
          expect(await readFile(join(root, `${mode}-${names[rootIndex]}`), "utf-8")).toBe(expected);
        }
      }
    }
    for (const rootName of [".session.jsonl", ".session.json", "opencode.lock", "cursor.lock"]) {
      expect(await Bun.file(join(cwd, rootName)).exists()).toBe(false);
    }
  });
});

describe("provider state scratch", () => {
  test("claims the scratch root itself and everything below it", () => {
    expect(isProviderStateScratchPath(".codex/.tmp")).toBe(true);
    // The production blowup: Codex clones its plugin marketplace, git directory
    // included, below this root on every turn.
    expect(isProviderStateScratchPath(".codex/.tmp/plugins/.git/objects/ab/cdef")).toBe(true);
    expect(isProviderStateScratchPath(".codex/.tmp/plugins.sha")).toBe(true);
  });

  test("leaves durable provider state and project paths alone", () => {
    for (const durable of [
      ".codex",
      ".codex/config.toml",
      ".codex/sessions/rollout.jsonl",
      ".codex/state_5.sqlite",
      ".claude/skills/brand-consistency/SKILL.md",
      ".opencode/xdg/state/opencode.lock",
      "index.html",
    ]) {
      expect(isProviderStateScratchPath(durable)).toBe(false);
    }
  });

  test("does not match a lookalike sibling that merely shares the prefix", () => {
    expect(isProviderStateScratchPath(".codex/.tmpx")).toBe(false);
    expect(isProviderStateScratchPath(".codex/.tmp-keep/session.jsonl")).toBe(false);
    expect(isProviderStateScratchPath("nested/.codex/.tmp/file")).toBe(false);
  });

  test("every scratch root is context-root-relative, so neither side can escape", () => {
    expect(PROVIDER_STATE_SCRATCH_ROOTS.length).toBeGreaterThan(0);
    for (const root of PROVIDER_STATE_SCRATCH_ROOTS) {
      expect(root.startsWith("/")).toBe(false);
      expect(root.endsWith("/")).toBe(false);
      expect(root.split("/")).not.toContain("..");
    }
  });
});
