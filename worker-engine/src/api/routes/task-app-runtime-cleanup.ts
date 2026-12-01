import type { AgentDevServerManager, AgentDevServerTaskDrainToken } from "@/agent/dev-server.ts";
import type { RuntimeServerStore } from "@/runtime/runtime-server-store.ts";
import type { RuntimeTokenStore } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_RUNNER_TOKEN_TTL_MS, RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND } from "@/runtime/runtime-wire.ts";
import { RunnerRpcClient, type RunnerRpcTransport } from "@/sandbox/digitalocean/runner-rpc.ts";

export interface TaskAppRuntimeCleanupInput {
  taskId: string;
  projectId: string | null;
  teamId: string | null;
  sessions: readonly { id: string; cwdPath: string }[];
}

export interface TaskAppRuntimeCleanupDeps {
  manager: Pick<AgentDevServerManager, "beginTaskSessionDrain">;
  runtimeServersEnabled?: boolean;
  runtimeServerStore?: Pick<
    RuntimeServerStore,
    "getActiveProjectAttachmentWithServer" | "withDevServerOperationLock" | "releaseDevServerLease"
  >;
  runtimeTokenStore?: Pick<RuntimeTokenStore, "issue" | "revoke">;
  runtimeRunnerTransport?: RunnerRpcTransport;
}

export interface TaskAppRuntimeCleanupToken {
  commit(): Promise<void>;
  release(): Promise<void>;
}

/**
 * Stops task-owned app processes before task rows cascade. Project VM/server
 * ownership is intentionally untouched because sibling chats share it. The
 * returned token retains the project app-operation lock until the caller knows
 * whether the task transaction committed, so a pre-authorized late start must
 * re-resolve task authority after that outcome.
 */
export async function stopTaskAppRuntime(
  input: TaskAppRuntimeCleanupInput,
  deps: TaskAppRuntimeCleanupDeps,
): Promise<TaskAppRuntimeCleanupToken> {
  const localDrain = deps.manager.beginTaskSessionDrain(input.sessions);
  try {
    await localDrain.drained;
    const runtimeServerStore = deps.runtimeServerStore;
    if (!input.projectId || !input.teamId) return localOnlyCleanupToken(localDrain);
    const projectId = input.projectId;
    if (!runtimeServerStore) {
      if (deps.runtimeServersEnabled) {
        throw new Error("task app-runtime cleanup requires the runtime server store");
      }
      return localOnlyCleanupToken(localDrain);
    }

    const lockHold = Promise.withResolvers<void>();
    const cleanupReady = Promise.withResolvers<void>();
    let readySettled = false;
    const locked = runtimeServerStore
      .withDevServerOperationLock(projectId, async () => {
        try {
          await stopRemoteTaskApp(input, projectId, deps, runtimeServerStore);
          readySettled = true;
          cleanupReady.resolve();
          await lockHold.promise;
        } catch (error) {
          if (!readySettled) {
            readySettled = true;
            cleanupReady.reject(error);
          }
          throw error;
        }
      })
      .then((result) => {
        if (result.outcome === "busy" && !readySettled) {
          readySettled = true;
          cleanupReady.reject(new Error("task app-runtime cleanup is busy; retry task deletion"));
        }
      })
      .catch((error) => {
        if (!readySettled) {
          readySettled = true;
          cleanupReady.reject(error);
        }
        throw error;
      });
    locked.catch(() => undefined);
    await cleanupReady.promise;

    let disposition: "active" | "committed" | "released" = "active";
    return {
      async commit() {
        if (disposition !== "active") return locked;
        localDrain.commit();
        disposition = "committed";
        lockHold.resolve();
        return locked;
      },
      async release() {
        if (disposition !== "active") return locked;
        localDrain.release();
        disposition = "released";
        lockHold.resolve();
        return locked;
      },
    };
  } catch (error) {
    localDrain.release();
    throw error;
  }
}

function localOnlyCleanupToken(localDrain: AgentDevServerTaskDrainToken): TaskAppRuntimeCleanupToken {
  return {
    async commit() {
      localDrain.commit();
    },
    async release() {
      localDrain.release();
    },
  };
}

async function stopRemoteTaskApp(
  input: TaskAppRuntimeCleanupInput,
  projectId: string,
  deps: TaskAppRuntimeCleanupDeps,
  runtimeServerStore: NonNullable<TaskAppRuntimeCleanupDeps["runtimeServerStore"]>,
): Promise<void> {
  const active = await runtimeServerStore.getActiveProjectAttachmentWithServer(projectId);
  if (!active) return;
  if (
    active.attachment.project_id !== projectId ||
    active.server.project_id !== projectId ||
    active.server.team_id !== input.teamId
  ) {
    throw new Error("task app-runtime cleanup found an out-of-scope project attachment");
  }
  if (active.attachment.leased_by !== input.taskId) return;

  const processId = active.attachment.dev_server_process_id;
  if (processId) {
    if (!active.server.runner_url || !deps.runtimeTokenStore || !deps.runtimeRunnerTransport) {
      throw new Error("task app-runtime cleanup requires runner token and transport dependencies");
    }
    const issued = await deps.runtimeTokenStore.issue({
      audience: RUNTIME_TOKEN_AUDIENCE_RUNNER_COMMAND,
      teamId: active.server.team_id,
      serverId: active.server.id,
      projectId: active.server.project_id,
      ttlMs: RUNTIME_RUNNER_TOKEN_TTL_MS,
    });
    try {
      const runner = new RunnerRpcClient({
        runnerUrl: active.server.runner_url,
        token: issued.token,
        transport: deps.runtimeRunnerTransport,
      });
      await runner.kill(processId, "SIGTERM");
    } catch (error) {
      throw new Error("could not stop the task-owned remote app process", { cause: error });
    } finally {
      await deps.runtimeTokenStore.revoke(issued.id).catch(() => undefined);
    }
  }

  const released = await runtimeServerStore.releaseDevServerLease({
    serverId: active.server.id,
    teamId: active.server.team_id,
    projectId: active.server.project_id,
    taskId: input.taskId,
  });
  if (!released) throw new Error("task-owned app runtime lease changed before cleanup completed");
}
