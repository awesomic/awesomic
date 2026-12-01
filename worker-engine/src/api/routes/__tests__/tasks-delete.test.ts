import { afterEach, describe, expect, test } from "bun:test";
import { closeSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  openInitializedChatContextFd,
  resolveChatContextRoot,
  retryPersistedChatContextDeletion,
  type StagedChatContextDeletion,
  stagePersistedChatContextDeletion,
} from "@/agent/chat-context.ts";
import {
  hasChatContextPublicationReceipt,
  openExistingExternalContextParent,
  openSafeExternalContextParent,
  prepareChatContextPublication,
  publishPreparedChatContext,
} from "@/agent/chat-context-store.ts";
import { DIRECTORY_OPEN_FLAGS } from "@/agent/directory-fd.ts";
import { resolveProjectWorkspacePath } from "@/agent/workspace.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { chatSandboxName } from "@/sandbox/lifecycle.ts";
import { resolveProjectDriveRecordPath } from "@/sandbox/project-drive.ts";
import {
  type TaskResourceCleanupAuthority,
  taskResourceCleanupAuthorityFromError,
} from "@/tasks/resource-cleanup-authority.ts";
import { deleteTaskResources, resolveTaskDeleteDeps } from "../task-delete.ts";
import { createTasksHandlers } from "../tasks.ts";

const CHAT_A = "00000000-0000-4000-8000-0000000000a1";
const CHAT_B = "00000000-0000-4000-8000-0000000000b2";
const PROJECT_ID = "00000000-0000-4000-8000-0000000000c3";
const SESSION_A = "00000000-0000-4000-8000-0000000000d4";
const SESSION_B = "00000000-0000-4000-8000-0000000000e5";
const MISSING_KEY_SUBPROCESS_ENV = "SOMIC_TEST_MISSING_CHAT_CONTEXT_DELETE_KEY";
const MISSING_KEY_WORKSPACE_ENV = "SOMIC_TEST_MISSING_CHAT_CONTEXT_DELETE_WORKSPACE";

const task = {
  id: CHAT_A,
  title: "Chat A",
  brief: "",
  status: "completed" as const,
  created_at: new Date(),
  updated_at: new Date(),
  team_id: "team-1",
  created_by: "user-1",
  creator_name: null,
  project_id: PROJECT_ID,
  runs: [],
};

function auth(): AuthContext {
  return {
    userId: "user-1",
    email: "user@example.com",
    name: "User One",
    userRole: "user",
    sessionToken: "session-token",
    teamId: "team-1",
    teamName: "Team One",
    teamRole: "member",
  };
}

function origin(taskId: string, sourcePath: string) {
  return {
    source_kind: "agent_write",
    task_id: taskId,
    source_path: sourcePath,
  };
}

class DeletePool {
  readonly projectFiles = new Map<string, { projectId: string; metadata: Record<string, string> }>();
  readonly queries: string[] = [];
  readonly transactionEvents: string[] = [];
  readonly cleanupRow: {
    project_id: string | null;
    sandbox_name: string | null;
    chat_context_project_id: string | null;
    chat_context_slug: string | null;
    chat_context_initialized_at: Date | null;
    cwd_path: string | null;
  };
  runIds: string[] = [];
  importIds: string[] = [];
  readonly taskIds = new Set([CHAT_A, CHAT_B]);
  readonly sessionTaskIds = new Map([
    [SESSION_A, CHAT_A],
    [SESSION_B, CHAT_B],
  ]);
  readonly messageTaskIds = new Map([
    ["message-a", CHAT_A],
    ["message-b", CHAT_B],
  ]);
  readonly chatContextTaskIds = new Set([CHAT_A, CHAT_B]);
  beforeTaskLock?: () => Promise<void>;
  onDeleteTask?: (taskId: string) => void;
  failTaskDelete = false;
  failCommitBeforeApply = false;
  failCommitAfterApply = false;
  failCommitReconciliation = false;
  failDelete = false;

  constructor(
    options: {
      cwdPath?: string | null;
      slug?: string | null;
      sandboxName?: string | null;
      projectId?: string | null;
      contextProjectId?: string | null;
      contextInitializedAt?: Date | null;
      importIds?: string[];
    } = {},
  ) {
    this.cleanupRow = {
      project_id: options.projectId === undefined ? PROJECT_ID : options.projectId,
      sandbox_name: options.sandboxName ?? "project-shared-sandbox",
      chat_context_project_id:
        options.contextProjectId === undefined ? (options.slug === null ? null : PROJECT_ID) : options.contextProjectId,
      chat_context_slug: options.slug === undefined ? "persisted-chat-a" : options.slug,
      chat_context_initialized_at:
        options.contextInitializedAt === undefined
          ? options.slug === null
            ? null
            : new Date("2026-01-01T00:00:00.000Z")
          : options.contextInitializedAt,
      cwd_path: options.cwdPath === undefined ? `/workspace/projects/${PROJECT_ID}` : options.cwdPath,
    };
    this.importIds = options.importIds ?? [];
    this.projectFiles.set("chat-a-shared-deliverable", {
      projectId: PROJECT_ID,
      metadata: origin(CHAT_A, "deliverables/chat-a.html"),
    });
    this.projectFiles.set("chat-a-private-platform-row", {
      projectId: PROJECT_ID,
      metadata: origin(CHAT_A, ".context/persisted-chat-a/state.json"),
    });
    this.projectFiles.set("chat-b-file", { projectId: PROJECT_ID, metadata: origin(CHAT_B, "chat-b.md") });
    this.projectFiles.set("shared-import", { projectId: PROJECT_ID, metadata: { imported_from: "shared" } });
  }

  async query<T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount?: number }> {
    this.queries.push(sql);
    const normalized = sql.replace(/\s+/g, " ").trim();
    if (sql.includes("workspace_model_enabled")) {
      throw new Error("task deletion must not use the mutable rollout flag as destructive authority");
    }
    if (sql.includes("task_chat_contexts")) {
      return { rows: [this.cleanupRow as T] };
    }
    // The deleting user owns the project, so delete access rests on a project role.
    if (normalized.includes("SELECT id, team_id, status, visibility, default_access, created_by")) {
      const project = {
        id: params[0],
        team_id: "team-1",
        status: "active",
        visibility: "team",
        default_access: "edit",
        created_by: "user-1",
      };
      return { rows: [project as T] };
    }
    if (normalized.includes("SELECT id, cwd_path FROM agent_sessions")) {
      return {
        rows: [...this.sessionTaskIds]
          .filter(([, taskId]) => taskId === params[0])
          .map(([id]) => ({ id, cwd_path: `/workspace/projects/${PROJECT_ID}` }) as T),
      };
    }
    if (normalized === "SELECT id FROM tasks WHERE id = $1") {
      if (this.failCommitReconciliation) throw new Error("reconciliation unavailable");
      return { rows: this.taskIds.has(params[0] as string) ? ([{ id: params[0] }] as T[]) : [] };
    }
    if (sql.includes("DELETE FROM project_files")) {
      throw new Error("project_files provenance is not chat-private deletion authority");
    }
    if (sql.includes("SELECT sandbox_name FROM tasks")) return { rows: [{ sandbox_name: null } as T] };
    return { rows: [] };
  }

  async connect() {
    let pendingTaskDelete: string | null = null;
    return {
      query: async <T>(sql: string, params: unknown[] = []): Promise<{ rows: T[]; rowCount: number }> => {
        this.queries.push(sql);
        const normalized = sql.replace(/\s+/g, " ").trim();
        if (normalized === "BEGIN") {
          this.transactionEvents.push(normalized);
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("pg_advisory_xact_lock") && normalized.includes("task-preview:")) {
          this.transactionEvents.push("LOCK_PREVIEW");
          return { rows: [], rowCount: 1 };
        }
        if (normalized === "COMMIT") {
          this.transactionEvents.push(normalized);
          if (this.failCommitBeforeApply) throw new Error("commit outcome unknown before apply");
          if (pendingTaskDelete) this.onDeleteTask?.(pendingTaskDelete);
          pendingTaskDelete = null;
          if (this.failCommitAfterApply) throw new Error("commit outcome unknown after apply");
          return { rows: [], rowCount: 0 };
        }
        if (normalized === "ROLLBACK") {
          this.transactionEvents.push(normalized);
          pendingTaskDelete = null;
          return { rows: [], rowCount: 0 };
        }
        if (normalized.includes("SELECT id, project_id FROM tasks") && normalized.includes("FOR UPDATE")) {
          this.transactionEvents.push("LOCK_TASK");
          await this.beforeTaskLock?.();
          const taskExists = this.taskIds.has(params[0] as string);
          return {
            rows: taskExists ? ([{ id: params[0], project_id: this.cleanupRow.project_id }] as T[]) : [],
            rowCount: taskExists ? 1 : 0,
          };
        }
        if (
          normalized.startsWith("SELECT task_id, slug FROM task_chat_contexts") &&
          normalized.includes("FOR UPDATE")
        ) {
          return {
            rows: [...this.chatContextTaskIds].map((taskId) => ({ task_id: taskId, slug: taskId }) as T),
            rowCount: this.chatContextTaskIds.size,
          };
        }
        if (normalized.includes("task_chat_contexts")) {
          this.transactionEvents.push("CAPTURE_AUTHORITY");
          return { rows: [this.cleanupRow as T], rowCount: 1 };
        }
        if (normalized.includes("SELECT id FROM runs")) {
          this.transactionEvents.push("CAPTURE_RUNS");
          return {
            rows: this.runIds.map((id) => ({ id }) as T),
            rowCount: this.runIds.length,
          };
        }
        if (normalized.includes("SELECT id FROM imports")) {
          this.transactionEvents.push("CAPTURE_IMPORTS");
          return { rows: this.importIds.map((id) => ({ id }) as T), rowCount: this.importIds.length };
        }
        if (normalized.includes("SELECT id, cwd_path FROM agent_sessions")) {
          this.transactionEvents.push("CAPTURE_SESSIONS");
          const taskId = params[0];
          const rows = [...this.sessionTaskIds]
            .filter(([, ownerTaskId]) => ownerTaskId === taskId)
            .map(([id]) => ({ id, cwd_path: `/workspace/projects/${PROJECT_ID}` }) as T);
          return {
            rows,
            rowCount: rows.length,
          };
        }
        if (normalized.startsWith("DELETE FROM tasks")) {
          if (this.failTaskDelete) throw new Error("delete failed");
          this.transactionEvents.push("DELETE_TASK");
          if (this.failDelete) throw new Error("controlled task delete failure");
          pendingTaskDelete = params[0] as string;
          return { rows: [], rowCount: 1 };
        }
        throw new Error(`unexpected transaction query: ${normalized}`);
      },
      release: () => {
        this.transactionEvents.push("RELEASE");
      },
    };
  }
}

function createDeleteHarness(
  pool: DeletePool,
  overrides: {
    stageContext?: (
      cwdPath: string,
      slug: string,
      taskId: string,
      initializedAt: Date | null,
      cleanupRoot: string,
    ) => Promise<StagedChatContextDeletion | null>;
    retryContext?: (cleanupRoot: string, taskId: string) => Promise<boolean>;
    destroySandbox?: (name: string) => Promise<void>;
    evictChatSessions?: (input: {
      taskId: string;
      projectId: string | null;
      sandboxName: string;
      sessionIds: readonly string[];
    }) => Promise<unknown>;
    removePath?: (path: string) => Promise<void>;
    acquireTaskRuntimeLock?: (taskId: string) => Promise<{ release(): Promise<void> }>;
    beginTaskDrain?: (
      taskId: string,
      sessionIds: readonly string[],
    ) => {
      drained: Promise<void>;
      commit(): void;
      release(): void;
    };
    stopTaskAppRuntime?: (input: {
      taskId: string;
      projectId: string | null;
      teamId: string | null;
      sessions: readonly { id: string; cwdPath: string }[];
    }) => Promise<{ commit(): Promise<void>; release(): Promise<void> }>;
    omitLifecycleDeps?: boolean;
    runIds?: string[];
  } = {},
) {
  const removedTaskIds: string[] = [];
  const removedPaths: string[] = [];
  const hostEvicted: (readonly string[])[] = [];
  pool.runIds = overrides.runIds ?? [];
  pool.onDeleteTask = (taskId) => {
    removedTaskIds.push(taskId);
    pool.taskIds.delete(taskId);
    for (const [sessionId, ownerTaskId] of pool.sessionTaskIds) {
      if (ownerTaskId === taskId) pool.sessionTaskIds.delete(sessionId);
    }
    for (const [messageId, ownerTaskId] of pool.messageTaskIds) {
      if (ownerTaskId === taskId) pool.messageTaskIds.delete(messageId);
    }
    pool.chatContextTaskIds.delete(taskId);
  };
  const taskStore = {
    getById: async (taskId: string) =>
      pool.taskIds.has(taskId) ? { ...task, id: taskId, project_id: pool.cleanupRow.project_id } : null,
    getRunIds: async () => overrides.runIds ?? [],
    remove: async (taskId: string) => {
      pool.onDeleteTask?.(taskId);
      return true;
    },
  };
  const lifecycleDeps = overrides.omitLifecycleDeps
    ? {}
    : {
        beginTaskDrain:
          overrides.beginTaskDrain ??
          ((_taskId: string, _sessionIds: readonly string[]) => ({
            drained: Promise.resolve(),
            commit() {},
            release() {},
          })),
        publishSessionStop: async () => 1,
        stopTaskAppRuntime:
          overrides.stopTaskAppRuntime ??
          (async () => ({
            async commit() {},
            async release() {},
          })),
      };
  const handlers = (
    createTasksHandlers as unknown as (
      taskStore: unknown,
      pool: DeletePool,
      deps: {
        stagePersistedChatContextDeletion: (
          cwdPath: string,
          slug: string,
          taskId: string,
          initializedAt: Date | null,
          cleanupRoot: string,
        ) => Promise<StagedChatContextDeletion | null>;
        retryPersistedChatContextDeletion: (cleanupRoot: string, taskId: string) => Promise<boolean>;
        destroyChatSandboxByName: (name: string) => Promise<void>;
        evictHostChatSessions: (sessionIds: readonly string[]) => Promise<void>;
        removePath: (path: string) => Promise<void>;
        acquireTaskRuntimeLock: (pool: DeletePool, taskId: string) => Promise<{ release(): Promise<void> }>;
        beginTaskDrain?: (
          taskId: string,
          sessionIds: readonly string[],
        ) => {
          drained: Promise<void>;
          commit(): void;
          release(): void;
        };
        stopTaskAppRuntime?: (input: {
          taskId: string;
          projectId: string | null;
          teamId: string | null;
          sessions: readonly { id: string; cwdPath: string }[];
        }) => Promise<{ commit(): Promise<void>; release(): Promise<void> }>;
      },
    ) => ReturnType<typeof createTasksHandlers>
  )(taskStore, pool, {
    stagePersistedChatContextDeletion:
      overrides.stageContext ??
      (async () => ({
        complete: async () => undefined,
        restore: async () => undefined,
      })),
    retryPersistedChatContextDeletion: overrides.retryContext ?? (async () => false),
    destroyChatSandboxByName: overrides.destroySandbox ?? (async () => undefined),
    ...(overrides.evictChatSessions ? { evictChatSessions: overrides.evictChatSessions } : {}),
    evictHostChatSessions: async (sessionIds) => {
      hostEvicted.push(sessionIds);
    },
    acquireTaskRuntimeLock: (_pool, taskId) =>
      overrides.acquireTaskRuntimeLock?.(taskId) ?? Promise.resolve({ async release() {} }),
    ...lifecycleDeps,
    removePath:
      overrides.removePath ??
      (async (path) => {
        removedPaths.push(path);
      }),
  });
  return { handlers, removedTaskIds, removedPaths, hostEvicted };
}

describe("DELETE /tasks/:id workspace-model scoping", () => {
  test("kills only the deleted project chat's processes on its VM and keeps the VM", async () => {
    const pool = new DeletePool({ sandboxName: `chat-${CHAT_A}` });
    const evictions: Array<{
      taskId: string;
      projectId: string | null;
      sandboxName: string;
      sessionIds: readonly string[];
    }> = [];
    let sandboxDestroyCalls = 0;
    const { handlers, hostEvicted } = createDeleteHarness(pool, {
      evictChatSessions: async (input) => {
        evictions.push(input);
      },
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
    });
    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );
    expect(response.status).toBe(204);
    // Its old per-chat VM and the project's shared VM, derived from the project.
    expect(evictions).toEqual([
      { taskId: CHAT_A, projectId: PROJECT_ID, sandboxName: `chat-${CHAT_A}`, sessionIds: [SESSION_A] },
      { taskId: CHAT_A, projectId: PROJECT_ID, sandboxName: `pvm-${PROJECT_ID}`, sessionIds: [SESSION_A] },
    ]);
    expect(sandboxDestroyCalls).toBe(0);
    // Its processes on this machine run as its own Linux user and are killed too.
    expect(hostEvicted).toEqual([[SESSION_A]]);
  });

  test("deleting a chat on the shared project VM kills only its processes and never stops the VM", async () => {
    // The shared VM name is never stored per chat: it is derived from the project.
    const pool = new DeletePool({ sandboxName: null });
    const evictions: Array<{ sandboxName: string; sessionIds: readonly string[] }> = [];
    let sandboxDestroyCalls = 0;
    const { handlers } = createDeleteHarness(pool, {
      evictChatSessions: async (input) => {
        evictions.push({ sandboxName: input.sandboxName, sessionIds: input.sessionIds });
      },
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
    });
    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );
    expect(response.status).toBe(204);
    expect(evictions).toEqual([{ sandboxName: `pvm-${PROJECT_ID}`, sessionIds: [SESSION_A] }]);
    expect(sandboxDestroyCalls).toBe(0);
  });

  test("a failed eviction keeps the chat so the delete can be retried", async () => {
    const pool = new DeletePool({ sandboxName: `chat-${CHAT_A}` });
    let reachable = false;
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      evictChatSessions: async () => {
        if (!reachable) throw new Error("VM unreachable");
      },
    });
    const remove = () =>
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth());
    await expect(remove()).rejects.toThrow("VM unreachable");
    expect(removedTaskIds).toEqual([]);
    expect(pool.taskIds.has(CHAT_A)).toBe(true);

    reachable = true;
    const response = await remove();
    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
  });

  test("never evicts on a VM name that is not the chat's own", async () => {
    const pool = new DeletePool();
    const evictedNames: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      evictChatSessions: async (input) => {
        evictedNames.push(input.sandboxName);
      },
    });
    await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );
    // The stored "project-shared-sandbox" is not the chat's own; only the
    // project VM derived from the durable project id is addressed.
    expect(evictedNames).toEqual([`pvm-${PROJECT_ID}`]);
  });

  test("removes import blob directories captured before the task cascade", async () => {
    const importId = "00000000-0000-4000-8000-0000000000f6";
    const pool = new DeletePool({ importIds: [importId] });
    const { handlers, removedPaths } = createDeleteHarness(pool);

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedPaths.some((path) => path.endsWith(`/_imports/${importId}`))).toBe(true);
  });

  test("uses the persisted project cwd and slug while preserving every project file and the shared sandbox", async () => {
    const pool = new DeletePool();
    const stagedContexts: Array<[string, string, string, Date | null]> = [];
    let completedContexts = 0;
    let sandboxDestroyCalls = 0;
    const { handlers, removedTaskIds, removedPaths } = createDeleteHarness(pool, {
      stageContext: async (cwdPath, slug, taskId, initializedAt) => {
        stagedContexts.push([cwdPath, slug, taskId, initializedAt]);
        return {
          complete: async () => {
            completedContexts++;
          },
          restore: async () => undefined,
        };
      },
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
    expect(stagedContexts).toEqual([
      [resolveProjectWorkspacePath(PROJECT_ID), "persisted-chat-a", CHAT_A, new Date("2026-01-01T00:00:00.000Z")],
    ]);
    expect(completedContexts).toBe(1);
    expect(removedPaths.map((path) => path.split("/").at(-1))).toEqual([`${CHAT_A}.jpg`]);
    expect(pool.projectFiles.has("chat-a-shared-deliverable")).toBe(true);
    expect(pool.projectFiles.has("chat-a-private-platform-row")).toBe(true);
    expect(pool.projectFiles.has("chat-b-file")).toBe(true);
    expect(pool.projectFiles.has("shared-import")).toBe(true);
    expect(pool.taskIds).toEqual(new Set([CHAT_B]));
    expect(pool.sessionTaskIds).toEqual(new Map([[SESSION_B, CHAT_B]]));
    expect(pool.messageTaskIds).toEqual(new Map([["message-b", CHAT_B]]));
    expect(pool.chatContextTaskIds).toEqual(new Set([CHAT_B]));
    expect(sandboxDestroyCalls).toBe(0);
    const cleanupAuthorityQuery = pool.queries.find((query) =>
      query.includes("context.initialized_at AS chat_context_initialized_at"),
    );
    expect(cleanupAuthorityQuery).toContain("ORDER BY created_at DESC");
    expect(cleanupAuthorityQuery).toContain("context.initialized_at AS chat_context_initialized_at");
  });

  test("locks the task before capturing cleanup authority and deleting its DB rows atomically", async () => {
    const pool = new DeletePool();
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      stageContext: async () => {
        pool.transactionEvents.push("STAGE_CONTEXT");
        return {
          complete: async () => {
            pool.transactionEvents.push("COMPLETE_CONTEXT");
          },
          restore: async () => {
            pool.transactionEvents.push("RESTORE_CONTEXT");
          },
        };
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
    expect(pool.transactionEvents).toEqual([
      "BEGIN",
      "LOCK_PREVIEW",
      "LOCK_TASK",
      "CAPTURE_AUTHORITY",
      "CAPTURE_RUNS",
      "CAPTURE_IMPORTS",
      "CAPTURE_SESSIONS",
      "STAGE_CONTEXT",
      "DELETE_TASK",
      "COMMIT",
      "RELEASE",
      "COMPLETE_CONTEXT",
    ]);
    const previewLockIndex = pool.queries.findIndex((query) => query.includes("pg_advisory_xact_lock"));
    const taskLockIndex = pool.queries.findIndex((query) => query.includes("SELECT id, project_id"));
    const projectContextLockIndex = pool.queries.findIndex(
      (query) => query.includes("ORDER BY slug, task_id") && query.includes("FOR UPDATE"),
    );
    const initializedAuthorityIndex = pool.queries.findIndex((query) =>
      query.includes("context.initialized_at AS chat_context_initialized_at"),
    );
    expect(previewLockIndex).toBeLessThan(taskLockIndex);
    expect(taskLockIndex).toBeLessThan(projectContextLockIndex);
    expect(projectContextLockIndex).toBeLessThan(initializedAuthorityIndex);
  });

  test("awaits task drain and app-runtime teardown before the DB cascade", async () => {
    const pool = new DeletePool();
    let signalDrainStarted = () => {};
    const drainStarted = new Promise<void>((resolve) => {
      signalDrainStarted = resolve;
    });
    let releaseDrain = () => {};
    const drainReleased = new Promise<void>((resolve) => {
      releaseDrain = resolve;
    });
    const drainCalls: Array<[string, readonly string[]]> = [];
    let committed = false;
    const lifecycleEvents: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      beginTaskDrain: (taskId, sessionIds) => {
        drainCalls.push([taskId, sessionIds]);
        signalDrainStarted();
        return {
          drained: drainReleased,
          commit() {
            committed = true;
            lifecycleEvents.push("COMMIT_DRAIN");
          },
          release() {
            lifecycleEvents.push("RELEASE_DRAIN");
          },
        };
      },
      stopTaskAppRuntime: async () => {
        lifecycleEvents.push("STOP_RUNTIME");
        expect(pool.transactionEvents).toEqual([
          "BEGIN",
          "LOCK_PREVIEW",
          "LOCK_TASK",
          "CAPTURE_AUTHORITY",
          "CAPTURE_RUNS",
          "CAPTURE_IMPORTS",
          "CAPTURE_SESSIONS",
        ]);
        return {
          async commit() {
            expect(pool.transactionEvents.at(-2)).toBe("COMMIT");
            expect(pool.transactionEvents.at(-1)).toBe("RELEASE");
            lifecycleEvents.push("COMMIT_RUNTIME");
          },
          async release() {
            lifecycleEvents.push("RELEASE_RUNTIME");
          },
        };
      },
    });

    const deletion = handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );
    await drainStarted;
    expect(pool.transactionEvents).toEqual([]);
    releaseDrain();

    expect((await deletion).status).toBe(204);
    expect(drainCalls).toEqual([[CHAT_A, [SESSION_A]]]);
    expect(lifecycleEvents).toEqual(["STOP_RUNTIME", "COMMIT_RUNTIME", "COMMIT_DRAIN"]);
    expect(committed).toBe(true);
    expect(pool.transactionEvents[0]).toBe("BEGIN");
  });

  test("fails closed before the delete transaction when lifecycle dependencies are absent", async () => {
    const pool = new DeletePool();
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      omitLifecycleDeps: true,
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("task deletion requires task drain, remote stop and app-runtime cleanup dependencies");

    expect(pool.transactionEvents).toEqual([]);
    expect(removedTaskIds).toEqual([]);
  });

  test("releases task admission and preserves DB rows when runtime teardown fails", async () => {
    const pool = new DeletePool();
    const lifecycleEvents: string[] = [];
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      beginTaskDrain: () => ({
        drained: Promise.resolve(),
        commit() {
          lifecycleEvents.push("COMMIT_DRAIN");
        },
        release() {
          lifecycleEvents.push("RELEASE_DRAIN");
        },
      }),
      stopTaskAppRuntime: async () => {
        throw new Error("controlled runtime stop failure");
      },
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("controlled runtime stop failure");

    expect(lifecycleEvents).toEqual(["RELEASE_DRAIN"]);
    expect(pool.transactionEvents).toEqual([
      "BEGIN",
      "LOCK_PREVIEW",
      "LOCK_TASK",
      "CAPTURE_AUTHORITY",
      "CAPTURE_RUNS",
      "CAPTURE_IMPORTS",
      "CAPTURE_SESSIONS",
      "ROLLBACK",
      "RELEASE",
    ]);
    expect(removedTaskIds).toEqual([]);
  });

  test("releases task admission and preserves retry authority when the DB delete rolls back", async () => {
    const pool = new DeletePool();
    pool.failDelete = true;
    const lifecycleEvents: string[] = [];
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      beginTaskDrain: () => ({
        drained: Promise.resolve(),
        commit() {
          lifecycleEvents.push("COMMIT_DRAIN");
        },
        release() {
          lifecycleEvents.push("RELEASE_DRAIN");
        },
      }),
      stopTaskAppRuntime: async () => ({
        async commit() {
          lifecycleEvents.push("COMMIT_RUNTIME");
        },
        async release() {
          lifecycleEvents.push("RELEASE_RUNTIME");
        },
      }),
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("controlled task delete failure");

    expect(lifecycleEvents).toEqual(["RELEASE_RUNTIME", "RELEASE_DRAIN"]);
    expect(pool.transactionEvents).toEqual([
      "BEGIN",
      "LOCK_PREVIEW",
      "LOCK_TASK",
      "CAPTURE_AUTHORITY",
      "CAPTURE_RUNS",
      "CAPTURE_IMPORTS",
      "CAPTURE_SESSIONS",
      "DELETE_TASK",
      "ROLLBACK",
      "RELEASE",
    ]);
    expect(removedTaskIds).toEqual([]);
  });

  test("keeps the committed deletion successful when only operation-lock release fails afterward", async () => {
    const pool = new DeletePool();
    const lifecycleEvents: string[] = [];
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      beginTaskDrain: () => ({
        drained: Promise.resolve(),
        commit() {
          lifecycleEvents.push("COMMIT_DRAIN");
        },
        release() {
          lifecycleEvents.push("RELEASE_DRAIN");
        },
      }),
      stopTaskAppRuntime: async () => ({
        async commit() {
          lifecycleEvents.push("COMMIT_RUNTIME");
          throw new Error("controlled advisory unlock failure");
        },
        async release() {
          lifecycleEvents.push("RELEASE_RUNTIME");
        },
      }),
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(lifecycleEvents).toEqual(["COMMIT_RUNTIME", "COMMIT_DRAIN"]);
    expect(removedTaskIds).toEqual([CHAT_A]);
  });

  test("captures a context allocation that commits while task deletion waits for the task-row lock", async () => {
    const pool = new DeletePool({ slug: null });
    let signalLockAttempted = () => {};
    const lockAttempted = new Promise<void>((resolve) => {
      signalLockAttempted = resolve;
    });
    let releaseTaskLock = () => {};
    const taskLockReleased = new Promise<void>((resolve) => {
      releaseTaskLock = resolve;
    });
    pool.beforeTaskLock = async () => {
      signalLockAttempted();
      await taskLockReleased;
    };
    const stagedContexts: Array<[string, string]> = [];
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async (cwdPath, slug) => {
        stagedContexts.push([cwdPath, slug]);
        return {
          complete: async () => undefined,
          restore: async () => undefined,
        };
      },
    });

    const deletion = handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );
    await lockAttempted;
    pool.cleanupRow.chat_context_project_id = PROJECT_ID;
    pool.cleanupRow.chat_context_slug = "allocated-before-delete-lock";
    releaseTaskLock();

    expect((await deletion).status).toBe(204);
    expect(stagedContexts).toEqual([[resolveProjectWorkspacePath(PROJECT_ID), "allocated-before-delete-lock"]]);
    expect(pool.transactionEvents.indexOf("LOCK_TASK")).toBeLessThan(
      pool.transactionEvents.indexOf("CAPTURE_AUTHORITY"),
    );
  });

  test("rolls back a read-only transaction when another deleter wins the row-lock race", async () => {
    const pool = new DeletePool();
    let stageCalls = 0;
    pool.beforeTaskLock = async () => {
      pool.taskIds.delete(CHAT_A);
    };
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async () => {
        stageCalls++;
        return null;
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(stageCalls).toBe(0);
    expect(pool.transactionEvents).toEqual(["BEGIN", "LOCK_PREVIEW", "LOCK_TASK", "ROLLBACK", "RELEASE"]);
  });

  test("preserves a shared deliverable created concurrently while the chat context is removed", async () => {
    const pool = new DeletePool();
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      stageContext: async () => ({
        complete: async () => {
          pool.projectFiles.set("concurrent-shared-write", {
            projectId: PROJECT_ID,
            metadata: origin(CHAT_A, "deliverables/concurrent.html"),
          });
        },
        restore: async () => undefined,
      }),
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
    expect(pool.projectFiles.has("concurrent-shared-write")).toBe(true);
  });

  test("keeps the task and all cascaded rows live when context staging fails", async () => {
    const pool = new DeletePool();
    const { handlers, removedTaskIds, removedPaths } = createDeleteHarness(pool, {
      stageContext: async () => {
        throw new Error("parent identity changed");
      },
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("parent identity changed");

    expect(removedTaskIds).toEqual([]);
    expect(pool.taskIds.has(CHAT_A)).toBe(true);
    expect(pool.sessionTaskIds.has(SESSION_A)).toBe(true);
    expect(pool.messageTaskIds.has("message-a")).toBe(true);
    expect(pool.chatContextTaskIds.has(CHAT_A)).toBe(true);
    expect(removedPaths).toEqual([]);
    expect(pool.projectFiles.has("chat-a-shared-deliverable")).toBe(true);
    expect(pool.projectFiles.has("chat-a-private-platform-row")).toBe(true);
    expect(pool.projectFiles.has("chat-b-file")).toBe(true);
    expect(pool.projectFiles.has("shared-import")).toBe(true);
  });

  test("restores the staged context without clearing it when the database delete fails", async () => {
    const pool = new DeletePool();
    pool.failTaskDelete = true;
    const calls: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async () => ({
        complete: async () => {
          calls.push("complete");
        },
        restore: async () => {
          calls.push("restore");
        },
      }),
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("delete failed");

    expect(calls).toEqual(["restore"]);
    expect(pool.taskIds.has(CHAT_A)).toBe(true);
    expect(pool.sessionTaskIds.has(SESSION_A)).toBe(true);
    expect(pool.messageTaskIds.has("message-a")).toBe(true);
    expect(pool.chatContextTaskIds.has(CHAT_A)).toBe(true);
  });

  test("reconciles an unknown commit as live by restoring the untouched context", async () => {
    const pool = new DeletePool();
    pool.failCommitBeforeApply = true;
    const calls: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async () => ({
        complete: async () => {
          calls.push("complete");
        },
        restore: async () => {
          calls.push("restore");
        },
      }),
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("commit outcome unknown before apply");

    expect(calls).toEqual(["restore"]);
    expect(pool.taskIds.has(CHAT_A)).toBe(true);
    expect(pool.sessionTaskIds.has(SESSION_A)).toBe(true);
  });

  test("reconciles an unknown commit as deleted before completing retained cleanup", async () => {
    const pool = new DeletePool();
    pool.failCommitAfterApply = true;
    const calls: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async () => ({
        complete: async () => {
          calls.push("complete");
        },
        restore: async () => {
          calls.push("restore");
        },
      }),
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(calls).toEqual(["complete"]);
    expect(pool.taskIds.has(CHAT_A)).toBe(false);
    expect(pool.sessionTaskIds.has(SESSION_A)).toBe(false);
  });

  test("defers retained cleanup when an unknown commit outcome cannot be reconciled", async () => {
    const pool = new DeletePool();
    pool.failCommitBeforeApply = true;
    pool.failCommitReconciliation = true;
    const calls: string[] = [];
    let stageAttempts = 0;
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async () => {
        stageAttempts++;
        if (stageAttempts > 1) return null;
        return {
          complete: async () => {
            calls.push("complete");
          },
          restore: async () => {
            calls.push("restore");
          },
          defer: async () => {
            calls.push("defer");
          },
        };
      },
      retryContext: async () => {
        calls.push("retry");
        return true;
      },
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("task delete commit outcome could not be reconciled");

    expect(calls).toEqual(["defer"]);
    expect(pool.taskIds.has(CHAT_A)).toBe(true);
    expect(pool.sessionTaskIds.has(SESSION_A)).toBe(true);

    pool.failCommitBeforeApply = false;
    pool.failCommitReconciliation = false;
    const retry = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );
    expect(retry.status).toBe(204);
    expect(calls).toEqual(["defer", "retry"]);
    expect(pool.taskIds.has(CHAT_A)).toBe(false);
  });

  test("returns success after a committed deletion when retained resource cleanup is incomplete", async () => {
    const pool = new DeletePool();
    let completionAttempts = 0;
    const lifecycleEvents: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      beginTaskDrain: () => ({
        drained: Promise.resolve(),
        commit() {
          lifecycleEvents.push("COMMIT_DRAIN");
        },
        release() {
          lifecycleEvents.push("RELEASE_DRAIN");
        },
      }),
      stopTaskAppRuntime: async () => ({
        async commit() {
          lifecycleEvents.push("COMMIT_RUNTIME");
        },
        async release() {
          lifecycleEvents.push("RELEASE_RUNTIME");
        },
      }),
      stageContext: async () => ({
        complete: async () => {
          completionAttempts++;
          throw new Error("retained cleanup interrupted");
        },
        restore: async () => undefined,
      }),
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(pool.taskIds.has(CHAT_A)).toBe(false);
    expect(completionAttempts).toBe(1);
    expect(lifecycleEvents).toEqual(["COMMIT_RUNTIME", "COMMIT_DRAIN"]);
  });

  test("finishes a staged context when the task row disappeared before checkpointing", async () => {
    const pool = new DeletePool();
    pool.taskIds.delete(CHAT_A);
    const retries: string[] = [];
    const deps = resolveTaskDeleteDeps({
      acquireTaskRuntimeLock: async () => ({ async release() {} }),
      retryPersistedChatContextDeletion: async (_root, taskId) => {
        retries.push(taskId);
        return true;
      },
      beginTaskDrain: () => ({ drained: Promise.resolve(), commit() {}, release() {} }),
      publishSessionStop: async () => 1,
      stopTaskAppRuntime: async () => ({ async commit() {}, async release() {} }),
    });

    await deleteTaskResources(pool as never, CHAT_A, { project_id: PROJECT_ID, team_id: "team-1" }, deps);

    expect(retries).toEqual([CHAT_A]);
  });

  test("reports every partial resource failure and retries from captured authority after the task row is gone", async () => {
    const runId = "00000000-0000-4000-8000-0000000000f1";
    const importId = "00000000-0000-4000-8000-0000000000f2";
    const pool = new DeletePool({
      projectId: null,
      contextProjectId: null,
      slug: null,
      cwdPath: `/workspace/${CHAT_A}`,
      sandboxName: chatSandboxName(CHAT_A),
      importIds: [importId],
    });
    pool.runIds = [runId];
    pool.onDeleteTask = (taskId) => {
      pool.taskIds.delete(taskId);
    };
    let fail = true;
    const attempts: string[] = [];
    const deps = resolveTaskDeleteDeps({
      acquireTaskRuntimeLock: async () => ({ async release() {} }),
      retryPersistedChatContextDeletion: async () => false,
      destroyChatSandboxByName: async (name) => {
        attempts.push(name);
        if (fail) throw new Error(`sandbox failed: ${name}`);
      },
      removePath: async (path) => {
        attempts.push(path);
        if (fail) throw new Error(`path failed: ${path}`);
      },
      beginTaskDrain: () => ({ drained: Promise.resolve(), commit() {}, release() {} }),
      publishSessionStop: async () => 1,
      stopTaskAppRuntime: async () => ({ async commit() {}, async release() {} }),
    });

    let cleanupAuthority: TaskResourceCleanupAuthority | null = null;
    try {
      await deleteTaskResources(pool as never, CHAT_A, { project_id: null, team_id: "team-1" }, deps);
      throw new Error("expected partial cleanup failure");
    } catch (error) {
      cleanupAuthority = taskResourceCleanupAuthorityFromError(error);
    }
    expect(cleanupAuthority).not.toBeNull();
    if (!cleanupAuthority) throw new Error("cleanup authority was not reported");
    expect(pool.taskIds.has(CHAT_A)).toBe(false);
    expect(attempts).toHaveLength(7);

    fail = false;
    attempts.length = 0;
    await deleteTaskResources(pool as never, CHAT_A, { project_id: null, team_id: "team-1" }, deps, cleanupAuthority);
    expect(attempts).toHaveLength(7);
  });

  test("removes an allocated project context after ON-to-OFF rollback while bounding task-private cleanup", async () => {
    const pool = new DeletePool({
      cwdPath: `/workspace/${CHAT_A}`,
      sandboxName: chatSandboxName(CHAT_A),
    });
    let sandboxDestroyCalls = 0;
    const stagedContexts: Array<[string, string]> = [];
    const { handlers, removedPaths } = createDeleteHarness(pool, {
      stageContext: async (cwdPath, slug) => {
        stagedContexts.push([cwdPath, slug]);
        return {
          complete: async () => undefined,
          restore: async () => undefined,
        };
      },
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
      runIds: ["run-a"],
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(stagedContexts).toEqual([[resolveProjectWorkspacePath(PROJECT_ID), "persisted-chat-a"]]);
    expect(sandboxDestroyCalls).toBe(1);
    expect(removedPaths.map((path) => path.split("/").at(-1))).toEqual([
      "run-a",
      CHAT_A,
      CHAT_A,
      `${CHAT_A}.json`,
      `${CHAT_A}.jpg`,
    ]);
    expect(pool.projectFiles.has("chat-a-shared-deliverable")).toBe(true);
    expect(pool.projectFiles.has("chat-b-file")).toBe(true);
    expect(pool.chatContextTaskIds).toEqual(new Set([CHAT_B]));
  });

  test("removes an allocated project context even when its newest persisted session cwd is missing", async () => {
    const pool = new DeletePool({ cwdPath: null, sandboxName: "possibly-shared-sandbox" });
    const stagedContexts: Array<[string, string]> = [];
    let sandboxDestroyCalls = 0;
    const { handlers, removedTaskIds, removedPaths } = createDeleteHarness(pool, {
      stageContext: async (cwdPath, slug) => {
        stagedContexts.push([cwdPath, slug]);
        return {
          complete: async () => undefined,
          restore: async () => undefined,
        };
      },
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
    expect(stagedContexts).toEqual([[resolveProjectWorkspacePath(PROJECT_ID), "persisted-chat-a"]]);
    expect(sandboxDestroyCalls).toBe(0);
    expect(removedPaths.map((path) => path.split("/").at(-1))).toEqual([`${CHAT_A}.jpg`]);
  });

  test("passes a durable null initialized_at to deletion staging so filesystem preplants cannot be adopted", async () => {
    const pool = new DeletePool({ contextInitializedAt: null });
    let observedInitializedAt: Date | null | undefined;
    const { handlers } = createDeleteHarness(pool, {
      stageContext: async (_cwdPath, _slug, _taskId, initializedAt) => {
        observedInitializedAt = initializedAt;
        return null;
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(observedInitializedAt).toBeNull();
  });

  test("allows DB-only deletion when a project task has no allocated context or persisted session cwd", async () => {
    const pool = new DeletePool({ cwdPath: null, slug: null });
    const { handlers, removedTaskIds } = createDeleteHarness(pool);

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
  });

  test("keeps projectless legacy cleanup when no persisted session cwd exists", async () => {
    const pool = new DeletePool({
      projectId: null,
      contextProjectId: null,
      cwdPath: null,
      slug: null,
      sandboxName: chatSandboxName(CHAT_A),
    });
    let sandboxDestroyCalls = 0;
    const { handlers, removedPaths } = createDeleteHarness(pool, {
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
      runIds: ["legacy-run"],
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(sandboxDestroyCalls).toBe(1);
    expect(removedPaths.map((path) => path.split("/").at(-1))).toEqual([
      "legacy-run",
      CHAT_A,
      CHAT_A,
      `${CHAT_A}.json`,
      `${CHAT_A}.jpg`,
    ]);
    // The legacy task's Drive record sits beside its tree, outside it.
    expect(removedPaths).toContain(resolveProjectDriveRecordPath(join(dirname(removedPaths[1] as string), CHAT_A)));
  });

  test("preserves a non-matching stored sandbox name even for task-mode cleanup", async () => {
    const pool = new DeletePool({
      projectId: null,
      contextProjectId: null,
      cwdPath: null,
      slug: null,
      sandboxName: chatSandboxName(CHAT_B),
    });
    const destroyedSandboxes: string[] = [];
    const { handlers } = createDeleteHarness(pool, {
      destroySandbox: async (sandboxName) => {
        destroyedSandboxes.push(sandboxName);
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(destroyedSandboxes).toEqual([]);
  });

  test("removes an allocated project context but skips legacy cleanup for an unrelated newest cwd", async () => {
    const pool = new DeletePool({ cwdPath: "/workspace/projects/a-different-project" });
    const stagedContexts: Array<[string, string]> = [];
    let sandboxDestroyCalls = 0;
    const { handlers, removedTaskIds, removedPaths } = createDeleteHarness(pool, {
      stageContext: async (cwdPath, slug) => {
        stagedContexts.push([cwdPath, slug]);
        return {
          complete: async () => undefined,
          restore: async () => undefined,
        };
      },
      destroySandbox: async () => {
        sandboxDestroyCalls++;
      },
    });

    const response = await handlers.handleDeleteTask(
      new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }),
      CHAT_A,
      auth(),
    );

    expect(response.status).toBe(204);
    expect(removedTaskIds).toEqual([CHAT_A]);
    expect(stagedContexts).toEqual([[resolveProjectWorkspacePath(PROJECT_ID), "persisted-chat-a"]]);
    expect(sandboxDestroyCalls).toBe(0);
    expect(removedPaths.map((path) => path.split("/").at(-1))).toEqual([`${CHAT_A}.jpg`]);
  });

  test("fails closed when allocated context and task project identities disagree", async () => {
    const pool = new DeletePool({ contextProjectId: CHAT_B });
    let stageCalls = 0;
    const { handlers, removedTaskIds } = createDeleteHarness(pool, {
      stageContext: async () => {
        stageCalls++;
        return null;
      },
    });

    await expect(
      handlers.handleDeleteTask(new Request(`http://localhost/tasks/${CHAT_A}`, { method: "DELETE" }), CHAT_A, auth()),
    ).rejects.toThrow("chat context project does not match task project");

    expect(stageCalls).toBe(0);
    expect(removedTaskIds).toEqual([]);
    expect(pool.taskIds.has(CHAT_A)).toBe(true);
    expect(pool.chatContextTaskIds.has(CHAT_A)).toBe(true);
  });
});

const temporaryRoots: string[] = [];

async function makeWorkspace(): Promise<string> {
  const artifactsRoot = await mkdtemp(join(tmpdir(), "somic-chat-delete-"));
  temporaryRoots.push(artifactsRoot);
  const root = join(artifactsRoot, "projects", PROJECT_ID);
  await mkdir(root, { recursive: true });
  await publishTestChatContext(root, "chat-a", CHAT_A);
  await publishTestChatContext(root, "chat-b", CHAT_B);
  return root;
}

async function publishTestChatContext(cwdPath: string, slug: string, taskId: string): Promise<void> {
  const contextRoot = resolveChatContextRoot(cwdPath, slug);
  const parent = await openSafeExternalContextParent(cwdPath, PROJECT_ID);
  const stagingRoot = await mkdtemp(join(dirname(contextRoot), `.chat-context-init-${taskId}-`));
  const stagingHandle = await open(stagingRoot, DIRECTORY_OPEN_FLAGS);
  try {
    prepareChatContextPublication({
      parentFd: parent.parentFd,
      taskId,
      projectId: PROJECT_ID,
      slug,
      stagingName: basename(stagingRoot),
      stagingFd: stagingHandle.fd,
    });
    await publishPreparedChatContext({ parentFd: parent.parentFd, taskId, projectId: PROJECT_ID, slug });
  } finally {
    await stagingHandle.close();
    closeSync(parent.parentFd);
    closeSync(parent.storeFd);
    await parent.artifactsHandle.close();
  }
}

async function testReceiptPresent(cwdPath: string, slug: string): Promise<boolean> {
  const parent = await openExistingExternalContextParent(cwdPath, PROJECT_ID);
  if (!parent) return false;
  try {
    return hasChatContextPublicationReceipt(parent.parentFd, slug);
  } finally {
    closeSync(parent.parentFd);
    closeSync(parent.storeFd);
    await parent.artifactsHandle.close();
  }
}

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("staged persisted chat-context deletion", () => {
  test("stages without clearing bytes, restores a live task, and leaves no retry authority", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    await writeFile(join(chatA, "state.txt"), "chat a bytes");

    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    expect(staged).not.toBeNull();
    await expect(lstat(chatA)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(cleanupRoot, CHAT_A, "state.txt"), "utf8")).toBe("chat a bytes");

    await staged?.restore();
    expect(await readFile(join(chatA, "state.txt"), "utf8")).toBe("chat a bytes");
    expect(await testReceiptPresent(root, "chat-a")).toBe(true);
    const restoredFd = await openInitializedChatContextFd(root, chatA);
    closeSync(restoredFd);
    expect(await retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).toBe(false);
  });

  test("a second external delete restores a deferred tombstone to live state before restaging it", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    await writeFile(join(chatA, "state.txt"), "chat a bytes");

    const first = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    await first?.defer?.();
    const second = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);

    expect(second).not.toBeNull();
    await expect(lstat(chatA)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(cleanupRoot, CHAT_A, "state.txt"), "utf8")).toBe("chat a bytes");
    await second?.restore();
  });

  test("rejects a forged signed deletion marker without restoring or clearing the tombstone", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    await writeFile(join(chatA, "state.txt"), "chat a bytes");

    const first = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    await first?.defer?.();
    const markerPath = join(cleanupRoot, `${CHAT_A}.json`);
    const forged = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    forged.hmacSha256 = "0".repeat(64);
    await writeFile(markerPath, JSON.stringify(forged));

    await expect(retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).rejects.toThrow(
      "chat context cleanup marker authentication failed",
    );
    await expect(stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot)).rejects.toThrow(
      "chat context cleanup marker authentication failed",
    );
    await expect(lstat(chatA)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(cleanupRoot, CHAT_A, "state.txt"), "utf8")).toBe("chat a bytes");
  });

  test.serial("rejects a missing signing key before mutating an initialized context", async () => {
    if (process.env[MISSING_KEY_SUBPROCESS_ENV] !== "1") {
      const root = await makeWorkspace();
      const chatA = resolveChatContextRoot(root, "chat-a");
      await writeFile(join(chatA, "state.txt"), "chat a bytes");
      await runCurrentTestWithoutSecretKey(
        "rejects a missing signing key before mutating an initialized context",
        MISSING_KEY_SUBPROCESS_ENV,
        { [MISSING_KEY_WORKSPACE_ENV]: root },
      );
      expect(await readFile(join(chatA, "state.txt"), "utf8")).toBe("chat a bytes");
      await expect(lstat(join(root, ".deletions"))).rejects.toMatchObject({ code: "ENOENT" });
      return;
    }
    const root = process.env[MISSING_KEY_WORKSPACE_ENV];
    if (!root) throw new Error("missing-key subprocess workspace is not configured");
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    await expect(stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot)).rejects.toThrow(
      "SOMIC_SECRET_ENC_KEY is not configured",
    );

    expect(await readFile(join(chatA, "state.txt"), "utf8")).toBe("chat a bytes");
    await expect(lstat(cleanupRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("completes only the retained inode and leaves an identity-bound empty tombstone for retries", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    const chatB = resolveChatContextRoot(root, "chat-b");
    const parkedA = join(dirname(dirname(root)), "parked-a");
    await writeFile(join(chatA, "a.txt"), "chat a bytes");
    await writeFile(join(chatB, "b.txt"), "chat b bytes");

    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot, {
      beforeComplete: async () => {
        await rename(join(cleanupRoot, CHAT_A), parkedA);
        await rename(chatB, join(cleanupRoot, CHAT_A));
      },
    });
    await staged?.complete();
    expect(await testReceiptPresent(root, "chat-a")).toBe(false);

    await expect(readFile(join(parkedA, "a.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(join(cleanupRoot, CHAT_A, "b.txt"), "utf8")).toBe("chat b bytes");
    await expect(retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).rejects.toThrow(
      "chat context cleanup identity changed",
    );
  });

  test("a crash after committed byte cleanup keeps the external receipt retryable and removes it on retry", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    await writeFile(join(chatA, "state.txt"), "chat a bytes");
    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot, {
      afterByteCleanup: async () => {
        throw new Error("simulated crash before receipt removal");
      },
    });

    await expect(staged?.complete()).rejects.toThrow("simulated crash before receipt removal");
    expect(await testReceiptPresent(root, "chat-a")).toBe(true);
    expect(await retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).toBe(true);
    expect(await testReceiptPresent(root, "chat-a")).toBe(false);
  });

  test("re-authenticates the exact external receipt after async cleanup before removing it", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    const receiptPath = join(dirname(chatA), ".somic-context-chat-a.json");
    await writeFile(join(chatA, "state.txt"), "chat a bytes");
    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot, {
      afterByteCleanup: async () => {
        const forged = JSON.parse(await readFile(receiptPath, "utf8")) as Record<string, unknown>;
        forged.hmacSha256 = "0".repeat(64);
        await writeFile(receiptPath, JSON.stringify(forged));
      },
    });

    await expect(staged?.complete()).rejects.toThrow("chat context publication receipt authentication failed");
    expect(await Bun.file(receiptPath).exists()).toBe(true);
    expect(await Bun.file(join(cleanupRoot, `${CHAT_A}.json`)).exists()).toBe(true);
  });

  test("stages and restores an initialized legacy-only context without creating an external receipt", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "somic-chat-delete-legacy-"));
    temporaryRoots.push(artifactsRoot);
    const root = join(artifactsRoot, "projects", PROJECT_ID);
    const legacyRoot = join(root, ".context", "chat-a");
    const cleanupRoot = join(artifactsRoot, ".deletions");
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(legacyRoot, "state.txt"), "legacy bytes");

    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    expect(await readFile(join(cleanupRoot, CHAT_A, "state.txt"), "utf8")).toBe("legacy bytes");
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    await staged?.restore();

    expect(await readFile(join(legacyRoot, "state.txt"), "utf8")).toBe("legacy bytes");
    expect(await testReceiptPresent(root, "chat-a")).toBe(false);
  });

  test("a second legacy delete restores a deferred tombstone to live state before restaging it", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "somic-chat-delete-legacy-second-"));
    temporaryRoots.push(artifactsRoot);
    const root = join(artifactsRoot, "projects", PROJECT_ID);
    const legacyRoot = join(root, ".context", "chat-a");
    const cleanupRoot = join(artifactsRoot, ".deletions");
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(legacyRoot, "state.txt"), "legacy bytes");

    const first = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    await first?.defer?.();
    const second = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);

    expect(second).not.toBeNull();
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(cleanupRoot, CHAT_A, "state.txt"), "utf8")).toBe("legacy bytes");
    await second?.restore();
  });

  test("an unknown legacy-only delete outcome is completed from its durable tombstone", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "somic-chat-delete-legacy-unknown-"));
    temporaryRoots.push(artifactsRoot);
    const root = join(artifactsRoot, "projects", PROJECT_ID);
    const legacyRoot = join(root, ".context", "chat-a");
    const cleanupRoot = join(artifactsRoot, ".deletions");
    await mkdir(legacyRoot, { recursive: true });
    await writeFile(join(legacyRoot, "state.txt"), "legacy bytes");

    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    await staged?.defer?.();
    expect(await retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).toBe(true);

    await expect(readFile(join(cleanupRoot, CHAT_A, "state.txt"), "utf8")).rejects.toThrow();
    await expect(lstat(legacyRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("deletes the external root and leaves a same-named project .context folder alone", async () => {
    const root = await makeWorkspace();
    const externalFile = join(resolveChatContextRoot(root, "chat-a"), "external.txt");
    const projectFile = join(root, ".context", "chat-a", "notes.md");
    await writeFile(externalFile, "external");
    await mkdir(dirname(projectFile), { recursive: true });
    await writeFile(projectFile, "project data");

    const staged = await stagePersistedChatContextDeletion(
      root,
      "chat-a",
      CHAT_A,
      new Date(),
      join(root, ".deletions"),
    );
    await staged?.complete();

    await expect(readFile(externalFile, "utf8")).rejects.toThrow();
    expect(await readFile(projectFile, "utf8")).toBe("project data");
  });

  test("two staged legacy siblings keep the shared parent linked when one completes and the other rolls back", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "somic-chat-delete-legacy-siblings-"));
    temporaryRoots.push(artifactsRoot);
    const root = join(artifactsRoot, "projects", PROJECT_ID);
    const legacyA = join(root, ".context", "chat-a");
    const legacyB = join(root, ".context", "chat-b");
    const cleanupRoot = join(artifactsRoot, ".deletions");
    await mkdir(legacyA, { recursive: true });
    await mkdir(legacyB, { recursive: true });
    await writeFile(join(legacyA, "state.txt"), "a");
    await writeFile(join(legacyB, "state.txt"), "b");

    const stagedA = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    const stagedB = await stagePersistedChatContextDeletion(root, "chat-b", CHAT_B, new Date(), cleanupRoot);
    await stagedA?.complete();
    await stagedB?.restore();

    expect(await readFile(join(legacyB, "state.txt"), "utf8")).toBe("b");
    expect((await lstat(join(root, ".context"))).isDirectory()).toBe(true);
  });

  test("rejects an uninitialized external preplant without deleting it", async () => {
    const root = await makeWorkspace();
    const planted = join(resolveChatContextRoot(root, "chat-a"), "state.txt");
    await writeFile(planted, "external preplant");
    await expect(
      stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, null, join(root, ".deletions")),
    ).rejects.toThrow(/uninitialized.*pre-planted/);
    expect(await readFile(planted, "utf8")).toBe("external preplant");
  });

  test("an uninitialized chat leaves a same-named project .context folder alone", async () => {
    const artifactsRoot = await mkdtemp(join(tmpdir(), "somic-chat-delete-uninitialized-legacy-"));
    temporaryRoots.push(artifactsRoot);
    const root = join(artifactsRoot, "projects", PROJECT_ID);
    const projectFile = join(root, ".context", "chat-a", "state.txt");
    await mkdir(dirname(projectFile), { recursive: true });
    await writeFile(projectFile, "project data");
    expect(await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, null, join(root, ".deletions"))).toBeNull();
    expect(await readFile(projectFile, "utf8")).toBe("project data");
  });

  test("keeps failed post-commit cleanup retryable without clearing a sibling", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    const sibling = join(resolveChatContextRoot(root, "chat-b"), "state.txt");
    await writeFile(join(chatA, "a.txt"), "chat a bytes");
    await writeFile(sibling, "sibling bytes");
    let firstAttempt = true;

    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot, {
      beforeComplete: async () => {
        if (firstAttempt) {
          firstAttempt = false;
          throw new Error("cleanup interrupted");
        }
      },
    });
    await expect(staged?.complete()).rejects.toThrow("cleanup interrupted");
    expect(await readFile(join(cleanupRoot, CHAT_A, "a.txt"), "utf8")).toBe("chat a bytes");

    expect(await retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).toBe(true);
    await expect(readFile(join(cleanupRoot, CHAT_A, "a.txt"), "utf8")).rejects.toThrow();
    expect(await readFile(sibling, "utf8")).toBe("sibling bytes");
    expect(await retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).toBe(true);
  });

  test("fails closed on a malformed durable cleanup marker", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    await writeFile(join(resolveChatContextRoot(root, "chat-a"), "state.txt"), "chat a bytes");
    const staged = await stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot);
    await staged?.complete();
    await writeFile(join(cleanupRoot, `${CHAT_A}.json`), JSON.stringify({ version: 1, dev: 1 }));

    await expect(retryPersistedChatContextDeletion(cleanupRoot, CHAT_A)).rejects.toThrow(
      "chat context cleanup marker is invalid",
    );
  });

  test("rejects parent, slug, and pre-move identity swaps without clearing either chat", async () => {
    const root = await makeWorkspace();
    const cleanupRoot = join(root, ".deletions");
    const chatA = resolveChatContextRoot(root, "chat-a");
    const chatB = resolveChatContextRoot(root, "chat-b");
    const parked = join(dirname(chatA), "chat-parked");
    await writeFile(join(chatA, "a.txt"), "chat a bytes");
    await writeFile(join(chatB, "b.txt"), "chat b bytes");

    await expect(
      stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot, {
        beforeMove: async () => {
          await rename(chatA, parked);
          await rename(chatB, chatA);
          await rename(parked, chatB);
        },
      }),
    ).rejects.toThrow("chat context root changed before staging");

    expect(await readFile(join(chatA, "b.txt"), "utf8")).toBe("chat b bytes");
    expect(await readFile(join(chatB, "a.txt"), "utf8")).toBe("chat a bytes");

    const parentRoot = await makeWorkspace();
    const contextParent = dirname(resolveChatContextRoot(parentRoot, "chat-a"));
    const parkedParent = join(dirname(contextParent), `${PROJECT_ID}-parked`);
    const replacementParent = join(dirname(dirname(parentRoot)), "replacement-context");
    await writeFile(join(resolveChatContextRoot(parentRoot, "chat-a"), "a.txt"), "parent chat a bytes");
    await mkdir(join(replacementParent, "chat-a"), { recursive: true });
    await writeFile(join(replacementParent, "chat-a", "replacement.txt"), "replacement bytes");

    await expect(
      stagePersistedChatContextDeletion(parentRoot, "chat-a", CHAT_A, new Date(), join(parentRoot, ".deletions"), {
        beforeMove: async () => {
          await rename(contextParent, parkedParent);
          await symlink(replacementParent, contextParent);
        },
      }),
    ).rejects.toThrow();
    expect(await readFile(join(parkedParent, "chat-a", "a.txt"), "utf8")).toBe("parent chat a bytes");
    expect(await readFile(join(replacementParent, "chat-a", "replacement.txt"), "utf8")).toBe("replacement bytes");
  });

  test("does not create paths for a missing context and rejects unsafe path entries", async () => {
    const container = await mkdtemp(join(tmpdir(), "somic-chat-delete-missing-"));
    temporaryRoots.push(container);
    const cleanupRoot = join(container, ".deletions");
    const missingWorkspace = join(container, "projects", PROJECT_ID);

    expect(
      await stagePersistedChatContextDeletion(missingWorkspace, "chat-a", CHAT_A, new Date(), cleanupRoot),
    ).toBeNull();
    await expect(lstat(missingWorkspace)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(lstat(cleanupRoot)).rejects.toMatchObject({ code: "ENOENT" });

    const root = await makeWorkspace();
    const target = join(root, "outside-context");
    await mkdir(target, { recursive: true });
    await writeFile(join(target, "sentinel.txt"), "preserve");
    const chatA = resolveChatContextRoot(root, "chat-a");
    await rm(chatA, { recursive: true });
    await symlink(target, chatA);

    await expect(stagePersistedChatContextDeletion(root, "chat-a", CHAT_A, new Date(), cleanupRoot)).rejects.toThrow();
    expect(await readFile(join(target, "sentinel.txt"), "utf8")).toBe("preserve");
  });
});

async function runCurrentTestWithoutSecretKey(
  testName: string,
  markerEnv: string,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<void> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key !== "SOMIC_SECRET_ENC_KEY" && value !== undefined) env[key] = value;
  }
  env[markerEnv] = "1";
  Object.assign(env, extraEnv);
  const child = Bun.spawn(
    [process.execPath, "--no-env-file", "test", import.meta.path, "--test-name-pattern", testName],
    {
      cwd: process.cwd(),
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  if (exitCode !== 0) throw new Error(`missing-key subprocess failed:\n${stdout}\n${stderr}`);
}
