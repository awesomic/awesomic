import type { TaskDrainToken } from "@/agent/interrupts.ts";
import type { TaskAppRuntimeCleanupToken } from "@/api/routes/task-app-runtime-cleanup.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  acquireRuntimeTurnLock,
  type RuntimeTurnLockClient,
  type RuntimeTurnLockLease,
  vercelRuntimeTurnLockId,
} from "@/queue/runtime-turn-lock.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("task-delete-runtime-lifecycle");

interface TaskDeleteSession {
  id: string;
  cwdPath: string;
}

interface TaskDeleteRuntimeLifecycleDeps {
  acquireTaskRuntimeLock: (pool: PgPool, taskId: string) => Promise<RuntimeTurnLockLease>;
  beginTaskDrain?: (taskId: string, sessionIds: readonly string[]) => TaskDrainToken;
  /** Stop a session's turn on whichever worker runs it (the Stop button's cross-worker publish). */
  publishSessionStop?: (sessionId: string) => Promise<unknown>;
  stopTaskAppRuntime?: (input: {
    taskId: string;
    projectId: string | null;
    teamId: string | null;
    sessions: readonly TaskDeleteSession[];
  }) => Promise<TaskAppRuntimeCleanupToken>;
}

export async function acquireTaskDeleteRuntimeLock(pool: PgPool, taskId: string): Promise<RuntimeTurnLockLease> {
  return acquireRuntimeTurnLock({
    connect: async () => (await pool.connect()) as unknown as RuntimeTurnLockClient,
    serverId: vercelRuntimeTurnLockId(taskId),
  });
}

/**
 * Owns task deletion's shared lifecycle-lock order and commit/release protocol.
 * The caller owns database deletion and retained filesystem cleanup.
 */
export async function runTaskDeleteRuntimeLifecycle<T>(input: {
  pool: PgPool;
  taskId: string;
  task: { project_id: string | null; team_id: string | null };
  sessions: readonly TaskDeleteSession[];
  deps: TaskDeleteRuntimeLifecycleDeps;
  deleteTask: (beforeCascade: (sessions: readonly TaskDeleteSession[]) => Promise<void>) => Promise<T | null>;
  beforeLifecycleCommit: (deletion: T) => Promise<void>;
}): Promise<T | null> {
  const { pool, taskId, task, sessions, deps } = input;
  if (!deps.beginTaskDrain || !deps.publishSessionStop || !deps.stopTaskAppRuntime) {
    throw new Error("task deletion requires task drain, remote stop and app-runtime cleanup dependencies");
  }
  const stopTaskAppRuntime = deps.stopTaskAppRuntime;
  const publishSessionStop = deps.publishSessionStop;

  const drain = deps.beginTaskDrain(
    taskId,
    sessions.map((session) => session.id),
  );
  // The drain ends this worker's turns. A turn on another worker holds the task
  // runtime fence taken below until it ends, so stop it too. A lost publish only
  // means the delete waits for that turn to finish on its own.
  await Promise.all(
    sessions.map((session) =>
      publishSessionStop(session.id).catch((error: unknown) => {
        log.warn("failed to publish task-delete stop to other workers", {
          task_id: taskId,
          session_id: session.id,
          error: String(error),
        });
      }),
    ),
  );
  const lifecycle: { appRuntimeDrain: TaskAppRuntimeCleanupToken | null } = { appRuntimeDrain: null };
  let runtimeLock: RuntimeTurnLockLease | null = null;
  let lifecycleCommitted = false;
  try {
    await drain.drained;
    // Keep the shared order with turns/rebinds: task runtime fence first,
    // app-operation lock second. Reversing these lets two workers deadlock.
    runtimeLock = await deps.acquireTaskRuntimeLock(pool, taskId);
    const deletion = await input.deleteTask(async (lockedSessions) => {
      lifecycle.appRuntimeDrain = await stopTaskAppRuntime({
        taskId,
        projectId: task.project_id,
        teamId: task.team_id,
        sessions: lockedSessions,
      });
    });
    if (!deletion) {
      drain.commit();
      return null;
    }

    await input.beforeLifecycleCommit(deletion);
    const appRuntimeCommit = lifecycle.appRuntimeDrain?.commit();
    drain.commit();
    lifecycleCommitted = true;
    await appRuntimeCommit?.catch((error) => {
      log.warn("task deleted but app-runtime operation lock release failed", {
        task_id: taskId,
        error: String(error),
      });
    });
    return deletion;
  } catch (error) {
    if (!lifecycleCommitted) {
      await lifecycle.appRuntimeDrain?.release().catch(() => undefined);
      drain.release();
    }
    throw error;
  } finally {
    await runtimeLock?.release();
  }
}
