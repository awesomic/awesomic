import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import {
  CHAT_CONTEXT_DELETE_QUEUE_ROOT,
  retryPersistedChatContextDeletion,
  type StagedChatContextDeletion,
  stagePersistedChatContextDeletion,
} from "@/agent/chat-context.ts";
import type { TaskDrainToken } from "@/agent/interrupts.ts";
import {
  type ClaimedWorkspaceMode,
  resolveClaimedWorkspaceMode,
  resolveProjectWorkspacePath,
} from "@/agent/workspace.ts";
import type { TaskAppRuntimeCleanupToken } from "@/api/routes/task-app-runtime-cleanup.ts";
import {
  acquireTaskDeleteRuntimeLock,
  runTaskDeleteRuntimeLifecycle,
} from "@/api/routes/task-delete-runtime-lifecycle.ts";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTurnLockLease } from "@/queue/runtime-turn-lock.ts";
import { hostEvictChatSessions } from "@/runtime/host-chat-end.ts";
import { chatSandboxName, destroyChatSandboxByName } from "@/sandbox/lifecycle.ts";
import { resolveProjectDriveRecordPath } from "@/sandbox/project-drive.ts";
import { chatEvictionVmNames } from "@/sandbox/project-vm-name.ts";
import { evictVercelChatSessions } from "@/sandbox/vercel-chat-evict.ts";
import { ARTIFACT_PATHS } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import {
  type TaskResourceCleanupAuthority,
  TaskResourceCleanupIncompleteError,
} from "@/tasks/resource-cleanup-authority.ts";

const log = createLogger("task-delete");
const ARTIFACTS_DIR = resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);

interface TaskDeleteWorkspaceRow {
  project_id: string | null;
  sandbox_name: string | null;
  chat_context_project_id: string | null;
  chat_context_slug: string | null;
  chat_context_initialized_at: Date | null;
  cwd_path: string | null;
}

interface PersistedChatContextCleanup {
  cwdPath: string;
  slug: string;
  initializedAt: Date | null;
}

interface TaskDeleteAuthority {
  workspace: TaskDeleteWorkspaceRow;
  runIds: string[];
  importIds: string[];
}

export interface TaskDeleteDeps {
  stagePersistedChatContextDeletion?: (
    cwdPath: string,
    slug: string,
    taskId: string,
    initializedAt: Date | null,
    cleanupRoot: string,
  ) => Promise<StagedChatContextDeletion | null>;
  retryPersistedChatContextDeletion?: (cleanupRoot: string, taskId: string) => Promise<boolean>;
  destroyChatSandboxByName?: (sandboxName: string) => Promise<void>;
  evictChatSessions?: (input: {
    taskId: string;
    projectId: string | null;
    sandboxName: string;
    sessionIds: readonly string[];
  }) => Promise<unknown>;
  evictHostChatSessions?: (sessionIds: readonly string[]) => Promise<void>;
  removePath?: (path: string) => Promise<void>;
  acquireTaskRuntimeLock?: (pool: PgPool, taskId: string) => Promise<RuntimeTurnLockLease>;
  beginTaskDrain?: (taskId: string, sessionIds: readonly string[]) => TaskDrainToken;
  publishSessionStop?: (sessionId: string) => Promise<unknown>;
  stopTaskAppRuntime?: (input: {
    taskId: string;
    projectId: string | null;
    teamId: string | null;
    sessions: readonly { id: string; cwdPath: string }[];
  }) => Promise<TaskAppRuntimeCleanupToken>;
}

export interface ResolvedTaskDeleteDeps {
  stagePersistedChatContextDeletion: (
    cwdPath: string,
    slug: string,
    taskId: string,
    initializedAt: Date | null,
    cleanupRoot: string,
  ) => Promise<StagedChatContextDeletion | null>;
  retryPersistedChatContextDeletion: (cleanupRoot: string, taskId: string) => Promise<boolean>;
  destroyChatSandboxByName: (sandboxName: string) => Promise<void>;
  evictChatSessions: (input: {
    taskId: string;
    projectId: string | null;
    sandboxName: string;
    sessionIds: readonly string[];
  }) => Promise<unknown>;
  evictHostChatSessions: (sessionIds: readonly string[]) => Promise<void>;
  removePath: (path: string) => Promise<void>;
  acquireTaskRuntimeLock: (pool: PgPool, taskId: string) => Promise<RuntimeTurnLockLease>;
  beginTaskDrain?: (taskId: string, sessionIds: readonly string[]) => TaskDrainToken;
  publishSessionStop?: (sessionId: string) => Promise<unknown>;
  stopTaskAppRuntime?: (input: {
    taskId: string;
    projectId: string | null;
    teamId: string | null;
    sessions: readonly { id: string; cwdPath: string }[];
  }) => Promise<TaskAppRuntimeCleanupToken>;
}

interface CompletedTaskDelete {
  authority: TaskDeleteAuthority;
  cleanupMode: ClaimedWorkspaceMode | null;
  stagedContext: StagedChatContextDeletion | null;
}

export function resolveTaskDeleteDeps(overrides: TaskDeleteDeps): ResolvedTaskDeleteDeps {
  return {
    stagePersistedChatContextDeletion: overrides.stagePersistedChatContextDeletion ?? stagePersistedChatContextDeletion,
    retryPersistedChatContextDeletion: overrides.retryPersistedChatContextDeletion ?? retryPersistedChatContextDeletion,
    destroyChatSandboxByName: overrides.destroyChatSandboxByName ?? destroyChatSandboxByName,
    evictChatSessions: overrides.evictChatSessions ?? evictVercelChatSessions,
    evictHostChatSessions: overrides.evictHostChatSessions ?? hostEvictChatSessions,
    removePath: overrides.removePath ?? (async (path) => rm(path, { recursive: true, force: true })),
    acquireTaskRuntimeLock: overrides.acquireTaskRuntimeLock ?? acquireTaskDeleteRuntimeLock,
    beginTaskDrain: overrides.beginTaskDrain,
    publishSessionStop: overrides.publishSessionStop,
    stopTaskAppRuntime: overrides.stopTaskAppRuntime,
  };
}

export async function retryStagedTaskDeletion(deps: ResolvedTaskDeleteDeps, taskId: string): Promise<boolean> {
  return deps.retryPersistedChatContextDeletion(CHAT_CONTEXT_DELETE_QUEUE_ROOT, taskId);
}

/**
 * Serializes authority capture, reversible context staging, and task deletion
 * on the task row. Chat bytes are not cleared until COMMIT is known durable;
 * a pre-commit failure restores the untouched inode before releasing the lock.
 */
async function lockStageAndDeleteTask(
  pool: PgPool,
  taskId: string,
  deps: ResolvedTaskDeleteDeps,
  beforeCascade: (sessions: readonly { id: string; cwdPath: string }[]) => Promise<void>,
): Promise<CompletedTaskDelete | null> {
  const client = await pool.connect();
  let authority: TaskDeleteAuthority | null = null;
  let cleanupMode: ClaimedWorkspaceMode | null = null;
  let stagedContext: StagedChatContextDeletion | null = null;
  let commitError: unknown;
  let transactionOpen = false;
  try {
    await client.query("BEGIN");
    transactionOpen = true;
    // Serialize deletion with any cross-process preview capture. This prevents
    // a failed post-delete preview persist from restoring an orphan JPEG.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('task-preview:' || $1, 0))`, [taskId]);
    const locked = await client.query<{ id: string; project_id: string | null }>(
      `SELECT id, project_id
         FROM tasks
        WHERE id = $1
        FOR UPDATE`,
      [taskId],
    );
    if (!locked.rows[0]) {
      await client.query("ROLLBACK");
      transactionOpen = false;
      return null;
    }
    if (locked.rows[0].project_id) {
      await client.query(
        `SELECT task_id, slug
           FROM task_chat_contexts
          WHERE project_id = $1
          ORDER BY slug, task_id
          FOR UPDATE`,
        [locked.rows[0].project_id],
      );
    }

    const workspaceState = await client.query<TaskDeleteWorkspaceRow>(
      `SELECT t.project_id,
              t.sandbox_name,
              context.project_id AS chat_context_project_id,
              context.slug AS chat_context_slug,
              context.initialized_at AS chat_context_initialized_at,
              session.cwd_path
         FROM tasks t
         LEFT JOIN task_chat_contexts context ON context.task_id = t.id
         LEFT JOIN LATERAL (
           SELECT cwd_path
             FROM agent_sessions
            WHERE task_id = t.id
            ORDER BY created_at DESC, id DESC
            LIMIT 1
         ) session ON true
        WHERE t.id = $1`,
      [taskId],
    );
    const workspace = workspaceState.rows[0];
    if (!workspace) throw new Error("task deletion could not capture cleanup authority");
    const runs = await client.query<{ id: string }>(`SELECT id FROM runs WHERE task_id = $1`, [taskId]);
    const imports = await client.query<{ id: string }>(`SELECT id FROM imports WHERE task_id = $1`, [taskId]);
    const sessions = await client.query<{ id: string; cwd_path: string }>(
      `SELECT id, cwd_path
         FROM agent_sessions
        WHERE task_id = $1
        ORDER BY created_at ASC, id ASC`,
      [taskId],
    );
    await beforeCascade(sessions.rows.map((session) => ({ id: session.id, cwdPath: session.cwd_path })));
    authority = {
      workspace,
      runIds: runs.rows.map((row) => row.id),
      importIds: imports.rows.map((row) => row.id),
    };
    const chatContextCleanup = resolvePersistedChatContextCleanup(workspace);
    cleanupMode = resolveTaskDeleteCleanupMode(taskId, workspace);
    // A project chat's VMs (its old per-chat VM and the project's shared VM,
    // whose name comes from the project and is never stored per chat) are not
    // destroyed with the chat: kill the deleted chat's processes and remove its
    // personal auth there by exact name, before the row goes. A failed eviction
    // rolls the delete back so the user can retry; a deleted chat must never
    // keep running on a shared VM unnoticed.
    const evictionVmNames =
      cleanupMode === "task"
        ? []
        : chatEvictionVmNames({
            taskId,
            projectId: workspace.project_id,
            projectMode: cleanupMode === "project",
            storedSandboxName: workspace.sandbox_name,
          });
    for (const sandboxName of evictionVmNames) {
      await deps.evictChatSessions({
        taskId,
        projectId: workspace.project_id,
        sandboxName,
        sessionIds: sessions.rows.map((session) => session.id),
      });
    }
    // On this machine the chat's processes run as its own Linux users.
    await deps.evictHostChatSessions(sessions.rows.map((session) => session.id));
    if (chatContextCleanup) {
      stagedContext = await deps.stagePersistedChatContextDeletion(
        chatContextCleanup.cwdPath,
        chatContextCleanup.slug,
        taskId,
        chatContextCleanup.initializedAt,
        CHAT_CONTEXT_DELETE_QUEUE_ROOT,
      );
    }

    await client.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
    try {
      await client.query("COMMIT");
      transactionOpen = false;
    } catch (error) {
      commitError = error;
      await client.query("ROLLBACK").catch(() => undefined);
      transactionOpen = false;
    }
  } catch (error) {
    let restoreError: unknown;
    if (stagedContext) {
      try {
        await stagedContext.restore();
      } catch (caught) {
        restoreError = caught;
      }
    }
    if (transactionOpen) await client.query("ROLLBACK").catch(() => undefined);
    if (restoreError) {
      throw new AggregateError([error, restoreError], "task deletion failed and chat context restore failed");
    }
    throw error;
  } finally {
    client.release();
  }

  if (!authority) throw new Error("task deletion completed without captured authority");
  if (commitError) {
    let durableTaskExists: boolean;
    try {
      const durableTask = await pool.query<{ id: string }>(`SELECT id FROM tasks WHERE id = $1`, [taskId]);
      durableTaskExists = durableTask.rows[0] !== undefined;
    } catch (reconcileError) {
      await stagedContext?.defer?.();
      throw new AggregateError([commitError, reconcileError], "task delete commit outcome could not be reconciled");
    }
    if (durableTaskExists) {
      if (stagedContext) await stagedContext.restore();
      throw commitError;
    }
  }
  return { authority, cleanupMode, stagedContext };
}

function resolvePersistedChatContextCleanup(cleanup: TaskDeleteWorkspaceRow): PersistedChatContextCleanup | null {
  const projectId = cleanup.chat_context_project_id;
  const slug = cleanup.chat_context_slug;
  const initializedAt = cleanup.chat_context_initialized_at;
  if (projectId === null && slug === null) {
    if (initializedAt !== null) throw new Error("persisted chat context cleanup authority is incomplete");
    return null;
  }
  if (projectId === null || slug === null) {
    throw new Error("persisted chat context cleanup authority is incomplete");
  }
  if (cleanup.project_id !== projectId) {
    throw new Error("chat context project does not match task project");
  }
  return {
    cwdPath: resolveProjectWorkspacePath(projectId),
    slug,
    initializedAt,
  };
}

function resolveTaskDeleteCleanupMode(taskId: string, cleanup: TaskDeleteWorkspaceRow): ClaimedWorkspaceMode | null {
  if (cleanup.cwd_path) {
    try {
      return resolveClaimedWorkspaceMode(taskId, cleanup.project_id, cleanup.cwd_path);
    } catch (error) {
      log.warn("persisted task cwd is invalid; continuing with DB-only task deletion", {
        task_id: taskId,
        error: String(error),
      });
      return null;
    }
  }
  if (cleanup.project_id === null) {
    return "task";
  }
  log.warn("task has no persisted session cwd; continuing with DB-only task deletion", { task_id: taskId });
  return null;
}

export async function deleteTaskResources(
  pool: PgPool,
  taskId: string,
  task: { project_id: string | null; team_id: string | null },
  deps: ResolvedTaskDeleteDeps,
  retryAuthority?: TaskResourceCleanupAuthority,
): Promise<void> {
  const sessions = await pool.query<{ id: string; cwd_path: string }>(
    `SELECT id, cwd_path
       FROM agent_sessions
      WHERE task_id = $1
      ORDER BY created_at ASC, id ASC`,
    [taskId],
  );
  let cleanupFailure: unknown = null;
  const deletion = await runTaskDeleteRuntimeLifecycle({
    pool,
    taskId,
    task,
    sessions: sessions.rows.map((session) => ({ id: session.id, cwdPath: session.cwd_path })),
    deps,
    deleteTask: (beforeCascade) => lockStageAndDeleteTask(pool, taskId, deps, beforeCascade),
    beforeLifecycleCommit: async (completedDeletion) => {
      const cleanup = completedDeletion.authority.workspace;
      const cleanupMode = completedDeletion.cleanupMode;
      const cleanupAuthority: TaskResourceCleanupAuthority = {
        cleanup_mode: cleanupMode,
        sandbox_name:
          cleanupMode === "task" && cleanup.sandbox_name === chatSandboxName(taskId) ? cleanup.sandbox_name : null,
        run_ids: completedDeletion.authority.runIds,
        import_ids: completedDeletion.authority.importIds,
      };
      if (cleanupMode === "task" && cleanup.sandbox_name && !cleanupAuthority.sandbox_name) {
        log.warn("stored sandbox name does not match task; preserving sandbox on task delete", {
          task_id: taskId,
          sandbox_name: cleanup.sandbox_name,
        });
      }
      try {
        await cleanupTaskExternalResources(deps, taskId, cleanupAuthority, completedDeletion.stagedContext);
      } catch (error) {
        // The task/runtime lifecycle is already committed; surface retained
        // cleanup authority after the shared fences release so the route can
        // retry without rolling back the durable task deletion.
        cleanupFailure = error;
      }
    },
  });
  if (!deletion) {
    // The task row may already be gone after a committed cascade while its
    // staged chat-context tombstone still needs completion. Finish that
    // durable effect before the caller checkpoints task deletion.
    if (retryAuthority) await cleanupTaskExternalResources(deps, taskId, retryAuthority);
    else await retryStagedTaskDeletion(deps, taskId);
    return;
  }

  if (cleanupFailure) throw cleanupFailure;

  const authority = deletion.authority;
  const cleanupMode = deletion.cleanupMode;

  log.info("Task deleted", {
    task_id: taskId,
    runs_cleaned: cleanupMode === "task" ? authority.runIds.length : 0,
  });
}

async function cleanupTaskExternalResources(
  deps: ResolvedTaskDeleteDeps,
  taskId: string,
  authority: TaskResourceCleanupAuthority,
  stagedContext: StagedChatContextDeletion | null = null,
): Promise<void> {
  const failures: unknown[] = [];
  try {
    if (stagedContext) await stagedContext.complete();
    else await retryStagedTaskDeletion(deps, taskId);
  } catch (error) {
    failures.push(error);
  }

  if (authority.cleanup_mode === "task" && authority.sandbox_name) {
    try {
      await deps.destroyChatSandboxByName(authority.sandbox_name);
    } catch (error) {
      failures.push(error);
    }
  }

  const orphanDirs = [
    ...(authority.cleanup_mode === "task"
      ? [
          ...authority.run_ids.map((runId) => resolve(ARTIFACTS_DIR, runId)),
          resolve(ARTIFACTS_DIR, taskId),
          resolve(ARTIFACTS_DIR, "_checkpoints", taskId),
          // The task tree's host Drive record lives beside it, not inside it.
          resolveProjectDriveRecordPath(resolve(ARTIFACTS_DIR, taskId)),
        ]
      : []),
    ...authority.import_ids.map((importId) => resolve(ARTIFACTS_DIR, "_imports", importId)),
  ];
  for (const dir of orphanDirs) {
    try {
      await deps.removePath(dir);
    } catch (error) {
      failures.push(error);
    }
  }

  const taskPreviewPath = resolve(ARTIFACTS_DIR, "task-previews", `${taskId}.jpg`);
  try {
    await deps.removePath(taskPreviewPath);
  } catch (error) {
    failures.push(error);
  }

  if (failures.length > 0) throw new TaskResourceCleanupIncompleteError(failures, authority);
}
