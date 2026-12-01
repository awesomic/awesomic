import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskRow } from "@/api/task-db.ts";
import { FUSION_CHILD_DIRECTORY, RUNNER_FILESYSTEM_TURNS_DIRECTORY } from "@/runtime/runner-filesystem-policy.ts";
import { WorkspaceTreeTooDeepError } from "@/shared/errors.ts";
import { ConflictError, ValidationError } from "@/shared/index.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { openFileForReadAt } from "../directory-fd.ts";
import {
  copyTaskWorkspace,
  type DuplicateTaskDeps,
  duplicateTask,
  IN_FLIGHT_AGENT_SESSION_STATUSES,
  isDuplicatablePath,
} from "../duplicate-task.ts";
import { LEGACY_PROVIDER_STATE_ROOT } from "../providers/provider-state-paths.ts";
import type { AgentSession, AgentSessionStore } from "../session.ts";

function srcSession(overrides: Partial<AgentSession> = {}): AgentSession {
  return {
    id: "src-session",
    task_id: "src-task",
    provider: "claude",
    provider_session_id: "provider-abc",
    provider_options: {},
    cwd_path: "/artifacts/src-task",
    status: "idle",
    created_at: new Date(0),
    updated_at: new Date(0),
    last_message_at: null,
    failure_count: 0,
    turn_count: 0,
    codex_usage_cumulative: null,
    ...overrides,
  };
}

function userMsg(seq: number, text: string): AgentEventEnvelope {
  return {
    id: `m${seq}`,
    session_id: "src-session",
    seq,
    role: "user",
    message_type: "message",
    content: { type: "message", role: "user", text },
    parent_id: null,
    subagent_id: null,
    created_at: new Date(0),
  };
}

interface Harness {
  deps: DuplicateTaskDeps;
  created: Array<{ title: string | null; teamId?: string; projectId?: string; createdBy?: string }>;
  removed: string[];
  copies: Array<{ src: string; dest: string }>;
  sessionCwds: string[];
  appended: AgentEventEnvelope[];
  newSessionId: string;
}

function harness(opts: {
  session: AgentSession | null;
  /**
   * Returned by getByTask from the SECOND call onward — simulates a turn
   * being claimed (or claimed-and-finished) on the source session while the
   * copy was in flight. Defaults to `session` (no race: nothing changed).
   */
  postCopySession?: AgentSession | null;
  messages?: AgentEventEnvelope[];
  summary?: string | null;
  summarize?: DuplicateTaskDeps["summarize"];
  copyWorkspace?: (src: string, dest: string) => Promise<void>;
  getOrCreate?: AgentSessionStore["getOrCreate"];
}): Harness {
  const created: Harness["created"] = [];
  const removed: string[] = [];
  const copies: Harness["copies"] = [];
  const sessionCwds: string[] = [];
  const appended: AgentEventEnvelope[] = [];
  const newSessionId = "new-session";
  let getByTaskCalls = 0;

  const taskStore: DuplicateTaskDeps["taskStore"] = {
    create: async (task) => {
      created.push(task);
      return {
        id: "new-task",
        title: task.title,
        brief: "",
        status: "draft",
        hold_reason: null,
        created_at: new Date(0),
        updated_at: new Date(0),
        team_id: task.teamId ?? null,
        created_by: task.createdBy ?? null,
        creator_name: null,
        project_id: task.projectId ?? null,
        engine: task.engine ?? "classic",
        source: "agent",
      } satisfies TaskRow;
    },
    remove: async (id) => {
      removed.push(id);
      return true;
    },
  };

  const sessionStore = {
    getByTask: async () => {
      getByTaskCalls += 1;
      if (getByTaskCalls === 1 || opts.postCopySession === undefined) return opts.session;
      return opts.postCopySession;
    },
    getOrCreate: async (input: Parameters<AgentSessionStore["getOrCreate"]>[0]) => {
      sessionCwds.push(input.cwdPath);
      if (opts.getOrCreate) return opts.getOrCreate(input);
      return srcSession({ id: newSessionId, task_id: "new-task", provider_session_id: null });
    },
    loadMessages: async () => opts.messages ?? [],
    latestSeq: async () => 0,
    appendMessage: async (env: AgentEventEnvelope) => {
      appended.push(env);
    },
  } as unknown as AgentSessionStore;

  const deps: DuplicateTaskDeps = {
    taskStore,
    sessionStore,
    artifactsDir: "/artifacts",
    copyWorkspace:
      opts.copyWorkspace ??
      (async (src, dest) => {
        copies.push({ src, dest });
      }),
    summarize: opts.summarize ?? (async () => opts.summary ?? null),
  };

  return { deps, created, removed, copies, sessionCwds, appended, newSessionId };
}

const SOURCE = { id: "src-task", title: "Landing page", team_id: "team-1", project_id: "proj-1" };

describe("duplicateTask", () => {
  test("rejects when the source generation is in-flight (409)", async () => {
    expect(IN_FLIGHT_AGENT_SESSION_STATUSES).toContain("compacting");
    for (const status of IN_FLIGHT_AGENT_SESSION_STATUSES) {
      const h = harness({ session: srcSession({ status: status as AgentSession["status"] }) });
      await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toBeInstanceOf(ConflictError);
      expect(h.created).toHaveLength(0);
    }
  });

  test("rejects when the source has no agent session yet (400)", async () => {
    const h = harness({ session: null });
    await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toBeInstanceOf(ValidationError);
    expect(h.created).toHaveLength(0);
  });

  test("keeps task-mode duplication as a private cwd copy with a fresh session and recap", async () => {
    const h = harness({
      session: srcSession(),
      messages: [userMsg(1, "Build a landing page"), userMsg(2, "Make it dark")],
      summary: "User wants a dark landing page.",
    });

    const result = await duplicateTask(h.deps, SOURCE, "user-1");

    expect(result.id).toBe("new-task");
    expect(h.created[0]).toEqual({
      title: "Landing page (copy)",
      createdBy: "user-1",
      teamId: "team-1",
      projectId: "proj-1",
    });
    expect(h.copies[0]).toEqual({ src: "/artifacts/src-task", dest: "/artifacts/new-task" });
    expect(h.sessionCwds).toEqual(["/artifacts/new-task"]);

    expect(h.appended).toHaveLength(1);
    const recap = h.appended[0];
    expect(recap?.session_id).toBe(h.newSessionId);
    expect(recap?.message_type).toBe("compact_boundary");
    expect(recap?.seq).toBe(1);
    expect(recap?.content).toMatchObject({
      type: "compact_boundary",
      summary: "User wants a dark landing page.",
    });
    expect(h.removed).toHaveLength(0);
  });

  test("duplicates a project-mode chat as context metadata without cloning the shared project tree", async () => {
    const projectCwd = "/artifacts/projects/proj-1";
    const h = harness({
      session: srcSession({ cwd_path: projectCwd }),
      messages: [userMsg(1, "Continue the shared project")],
      summary: "Continue the shared project.",
    });

    const result = await duplicateTask(h.deps, SOURCE, "user-1");

    expect(result.id).toBe("new-task");
    expect(h.copies).toHaveLength(0);
    expect(h.sessionCwds).toEqual([projectCwd]);
    expect(h.appended).toHaveLength(1);
    expect(h.appended[0]).toMatchObject({
      session_id: h.newSessionId,
      message_type: "compact_boundary",
      content: {
        type: "compact_boundary",
        summary: "Continue the shared project.",
      },
    });
    expect(h.removed).toHaveLength(0);
  });

  test("never deletes the shared project tree when project-mode session creation fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "duplicate-task-project-"));
    const projectCwd = join(root, "projects", "proj-1");
    await mkdir(projectCwd, { recursive: true });
    await writeFile(join(projectCwd, "sibling.txt"), "keep me");
    const h = harness({
      session: srcSession({ cwd_path: projectCwd }),
      getOrCreate: async () => {
        throw new Error("session insert failed");
      },
    });

    try {
      await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toThrow("session insert failed");
      expect(h.copies).toHaveLength(0);
      expect(await Bun.file(join(projectCwd, "sibling.txt")).text()).toBe("keep me");
      expect(h.removed).toEqual(["new-task"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("skips the recap when there is nothing to summarize", async () => {
    const h = harness({ session: srcSession(), messages: [], summary: null });
    await duplicateTask(h.deps, SOURCE, "user-1");
    expect(h.appended).toHaveLength(0);
  });

  test("keeps the duplicate when the recap summarizer throws (recap is best-effort)", async () => {
    const h = harness({
      session: srcSession(),
      messages: [userMsg(1, "Build a landing page")],
      summarize: async () => {
        throw new Error("anthropic rate limited");
      },
    });

    const result = await duplicateTask(h.deps, SOURCE, "user-1");

    expect(result.id).toBe("new-task");
    expect(h.copies).toHaveLength(1);
    expect(h.appended).toHaveLength(0);
    expect(h.removed).toHaveLength(0);
  });

  test("rolls back the new task when the cwd copy fails", async () => {
    const h = harness({
      session: srcSession(),
      copyWorkspace: async () => {
        throw new Error("disk full");
      },
    });
    await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toThrow("disk full");
    expect(h.removed).toEqual(["new-task"]);
  });

  test("rejects and rolls back when a turn is claimed on the source while the copy is in flight", async () => {
    const h = harness({
      session: srcSession(),
      // Still mid-copy when re-checked: a concurrent submit claimed the turn.
      postCopySession: srcSession({ status: "queued" }),
    });
    await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toBeInstanceOf(ConflictError);
    expect(h.copies).toHaveLength(1);
    expect(h.removed).toEqual(["new-task"]);
  });

  test("rejects and rolls back when a turn claims, runs, and finishes entirely inside the copy window", async () => {
    const h = harness({
      session: srcSession(),
      // Back to idle by the time we check, but turn_count moved — a full turn
      // ran and wrote to the source cwd while we were copying it.
      postCopySession: srcSession({ status: "idle", turn_count: 1 }),
    });
    await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toBeInstanceOf(ConflictError);
    expect(h.removed).toEqual(["new-task"]);
  });

  test("rejects and rolls back when the source session was archived/replaced mid-copy", async () => {
    const h = harness({
      session: srcSession(),
      // provider switch mid-copy archives the old row and inserts a new one.
      postCopySession: srcSession({ id: "replacement-session" }),
    });
    await expect(duplicateTask(h.deps, SOURCE, "user-1")).rejects.toBeInstanceOf(ConflictError);
    expect(h.removed).toEqual(["new-task"]);
  });

  test("falls back to 'Untitled (copy)' when the source title is empty", async () => {
    const h = harness({ session: srcSession() });
    await duplicateTask(h.deps, { ...SOURCE, title: "  " }, "user-1");
    expect(h.created[0]?.title).toBe("Untitled (copy)");
  });
});

describe("isDuplicatablePath", () => {
  const allowed = (src: string) => isDuplicatablePath("/artifacts/src", src);

  test("keeps the result and seeded inputs", () => {
    expect(allowed("/artifacts/src")).toBe(true);
    expect(allowed("/artifacts/src/index.html")).toBe(true);
    expect(allowed("/artifacts/src/brief.md")).toBe(true);
    expect(allowed("/artifacts/src/references/logo.png")).toBe(true);
  });

  test("keeps ordinary dependencies and dotfiles", () => {
    expect(allowed("/artifacts/src/.git/config")).toBe(true);
    expect(allowed("/artifacts/src/node_modules/pkg/index.js")).toBe(true);
    expect(allowed("/artifacts/src/checkpoints/x")).toBe(true);
  });

  test("leaves out platform state at any depth, as the Files route does", () => {
    for (const path of [
      ".session.json",
      ".session.jsonl",
      ".claude.lock",
      ".codex-home/auth.json",
      ".codex/auth.json",
      ".claude/.credentials.json",
      ".cursor/cli-config.json",
      ".opencode/auth.json",
      ".context/chat/notes.md",
      `${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`,
      `site/${LEGACY_PROVIDER_STATE_ROOT}/codex/auth.json`,
      "site/nested/.codex-home/auth.json",
    ]) {
      expect({ path, allowed: allowed(`/artifacts/src/${path}`) }).toEqual({ path, allowed: false });
    }
  });

  test("keeps ordinary caches and project dotfiles", () => {
    expect(allowed("/artifacts/src/.cache/tmp.bin")).toBe(true);
    expect(allowed("/artifacts/src/.env")).toBe(true);
    expect(allowed("/artifacts/src/config/.npmrc")).toBe(true);
  });
});

describe("copyTaskWorkspace", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "duplicate-task-copy-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  test("copies regular files, folders and modes, and drops symlinks wherever they point", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    await mkdir(join(src, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(src, "empty"));
    await writeFile(join(src, "index.html"), "<html></html>");
    await writeFile(join(src, "node_modules", "pkg", "index.js"), "module.exports = {};");
    await writeFile(join(src, "run.sh"), "#!/bin/sh\n");
    // CI runners run with UMask=0077, which filters a `writeFile` mode; set it explicitly.
    await chmod(join(src, "run.sh"), 0o755);
    await symlink(join(src, "index.html"), join(src, "escape-hatch"));
    await symlink("/etc/passwd", join(src, "outside-link"));

    await copyTaskWorkspace(src, dest);

    expect((await readdir(dest)).sort()).toEqual(["empty", "index.html", "node_modules", "run.sh"]);
    expect(await readFile(join(dest, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = {};");
    expect((await stat(join(dest, "run.sh"))).mode & 0o777).toBe(0o755);
  });

  test("copies project-owned dot and checkpoint folders unless config ignores them", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    await mkdir(join(src, ".git"), { recursive: true });
    await mkdir(join(src, "checkpoints"));
    await writeFile(join(src, ".git", "config"), "project git config");
    await writeFile(join(src, "checkpoints", "note.txt"), "user note");
    await writeFile(join(src, "drop.txt"), "excluded");
    await writeFile(join(src, "somic.runtime.json"), JSON.stringify({ ignore: ["drop.txt"] }));

    await copyTaskWorkspace(src, dest);

    expect(await readFile(join(dest, ".git", "config"), "utf8")).toBe("project git config");
    expect(await readFile(join(dest, "checkpoints", "note.txt"), "utf8")).toBe("user note");
    await expect(readFile(join(dest, "drop.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("never copies the source chat's legacy provider state into the duplicate", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    for (const path of ["opencode/xdg/data/opencode/auth.json", "claude/.credentials.json", "codex/auth.json"]) {
      await mkdir(join(src, LEGACY_PROVIDER_STATE_ROOT, path, ".."), { recursive: true });
      await writeFile(join(src, LEGACY_PROVIDER_STATE_ROOT, path), "source owner's state");
    }
    await writeFile(join(src, "index.html"), "<html></html>");

    await copyTaskWorkspace(src, dest);

    expect(await readFile(join(dest, "index.html"), "utf8")).toBe("<html></html>");
    await expect(stat(join(dest, LEGACY_PROVIDER_STATE_ROOT))).rejects.toMatchObject({ code: "ENOENT" });
    expect(isDuplicatablePath(src, join(src, LEGACY_PROVIDER_STATE_ROOT))).toBe(false);
    expect(isDuplicatablePath(src, join(src, LEGACY_PROVIDER_STATE_ROOT, "codex/auth.json"))).toBe(false);
  });

  test("never copies a turn's temporary root or a Fusion child's trees pulled into the source's tree", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    const session = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";
    const turn = join(RUNNER_FILESYSTEM_TURNS_DIRECTORY, session);
    for (const path of [
      join(turn, `.somic-thin-mcp-${session}.json`),
      join(turn, "provider-state", "opencode", "xdg", "cache", ".bun", "install", "cache", "x.js"),
      join(FUSION_CHILD_DIRECTORY, session, session, session, "temporary", "x.json"),
    ]) {
      await mkdir(join(src, path, ".."), { recursive: true });
      await writeFile(join(src, path), "a turn's private state");
    }
    await writeFile(join(src, "index.html"), "<html></html>");

    await copyTaskWorkspace(src, dest);

    expect(await readdir(dest)).toEqual(["index.html"]);
  });

  test("refuses a folder chain deeper than the walk's bound with a typed error and copies a deep one", async () => {
    let deep = join(root, "deep");
    for (let depth = 0; depth < 30; depth += 1) deep = join(deep, `d${depth}`);
    await mkdir(deep, { recursive: true });
    await writeFile(join(deep, "leaf.txt"), "thirty folders down");
    await copyTaskWorkspace(join(root, "deep"), join(root, "deep-copy"));
    expect(await readFile(join(root, "deep-copy", deep.slice(join(root, "deep").length), "leaf.txt"), "utf8")).toBe(
      "thirty folders down",
    );

    let chain = join(root, "chain");
    for (let depth = 0; depth < 40; depth += 1) chain = join(chain, `c${depth}`);
    await mkdir(chain, { recursive: true });
    await expect(copyTaskWorkspace(join(root, "chain"), join(root, "chain-copy"))).rejects.toBeInstanceOf(
      WorkspaceTreeTooDeepError,
    );
  });

  test("never copies a hard link, whose other name can be the source owner's provider state", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    await mkdir(join(src, LEGACY_PROVIDER_STATE_ROOT, "codex"), { recursive: true });
    await writeFile(join(src, LEGACY_PROVIDER_STATE_ROOT, "codex", "auth.json"), "source owner's state");
    await link(join(src, LEGACY_PROVIDER_STATE_ROOT, "codex", "auth.json"), join(src, "notes.txt"));
    await writeFile(join(src, "index.html"), "<html></html>");

    await copyTaskWorkspace(src, dest);

    expect(await readFile(join(dest, "index.html"), "utf8")).toBe("<html></html>");
    await expect(stat(join(dest, "notes.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("never copies a legacy chat's other platform state: `.codex-home`, session files, nested provider trees", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    for (const path of [
      ".codex-home/auth.json",
      ".session.json",
      ".session.jsonl",
      ".claude.lock",
      ".context/chat/notes.md",
      "site/.claude/.credentials.json",
      "site/nested/.codex-home/auth.json",
    ]) {
      await mkdir(join(src, path, ".."), { recursive: true });
      await writeFile(join(src, path), "source owner's state");
    }
    await writeFile(join(src, "site", "index.html"), "<html></html>");

    await copyTaskWorkspace(src, dest);

    expect((await readdir(dest, { recursive: true })).sort()).toEqual(["site", "site/index.html", "site/nested"]);
  });

  test("copies the bytes it checked even when the name becomes a hard link to provider state before the read", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    const state = join(src, LEGACY_PROVIDER_STATE_ROOT, "codex", "auth.json");
    await mkdir(join(state, ".."), { recursive: true });
    await writeFile(state, "source owner's state");
    await writeFile(join(src, "notes.txt"), "ordinary notes");
    let swapped = false;

    await copyTaskWorkspace(src, dest, async (parentFd, name) => {
      const fd = openFileForReadAt(parentFd, name);
      if (name === "notes.txt" && fd !== null) {
        // The source's writer moves the file aside and puts a hard link to the
        // owner's provider state under its name, after the walk opened it.
        await rename(join(src, "notes.txt"), join(src, "moved.txt"));
        await link(state, join(src, "notes.txt"));
        swapped = true;
      }
      return fd;
    });

    expect(swapped).toBe(true);
    expect(await readdir(dest)).toEqual(["notes.txt"]);
    expect(await readFile(join(dest, "notes.txt"), "utf8")).toBe("ordinary notes");
  });

  test("copies names with a backslash as themselves and leaves out a socket, without aborting the copy", async () => {
    const src = join(root, "src");
    const dest = join(root, "dest");
    await mkdir(join(src, "a"), { recursive: true });
    await writeFile(join(src, "a", "b"), "folder a's b");
    for (const name of ["a\\b", "x\\", "a\\..\\b"]) await writeFile(join(src, name), `named ${name}`);
    const socket = await listenOnSocket(join(src, "agent.sock"));
    try {
      await copyTaskWorkspace(src, dest);
    } finally {
      await new Promise((done) => socket.close(done));
    }

    expect((await readdir(dest, { recursive: true })).sort()).toEqual(["a", "a/b", "a\\..\\b", "a\\b", "x\\"].sort());
    expect(await readFile(join(dest, "a", "b"), "utf8")).toBe("folder a's b");
    for (const name of ["a\\b", "x\\", "a\\..\\b"]) {
      expect({ name, bytes: await readFile(join(dest, name), "utf8") }).toEqual({ name, bytes: `named ${name}` });
    }
  });
});

function listenOnSocket(path: string): Promise<Server> {
  return new Promise((done, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(path, () => done(server));
  });
}
