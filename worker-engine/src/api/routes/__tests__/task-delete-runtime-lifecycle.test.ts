import { describe, expect, test } from "bun:test";
import { createAgentInterruptRegistry } from "@/agent/interrupts.ts";
import { AGENT_STOP_CHANNEL, attachRemoteStopListener, publishAgentStop } from "@/agent/remote-stop.ts";
import { runTaskDeleteRuntimeLifecycle } from "@/api/routes/task-delete-runtime-lifecycle.ts";
import type { PgPool } from "@/db/pool.ts";

const TASK_ID = "00000000-0000-4000-8000-0000000000a1";
const SESSION_ID = "00000000-0000-4000-8000-0000000000b2";

describe("task delete runtime lifecycle", () => {
  test("holds the task fence through app-runtime teardown and exact sandbox cleanup", async () => {
    const events: string[] = [];

    const result = await runTaskDeleteRuntimeLifecycle({
      pool: {} as PgPool,
      taskId: TASK_ID,
      task: { project_id: null, team_id: "team-1" },
      sessions: [{ id: SESSION_ID, cwdPath: "/workspace/task" }],
      deps: {
        beginTaskDrain: (_taskId, sessionIds) => {
          expect(sessionIds).toEqual([SESSION_ID]);
          events.push("BEGIN_DRAIN");
          return {
            drained: Promise.resolve(),
            commit: () => events.push("COMMIT_DRAIN"),
            release: () => events.push("RELEASE_DRAIN"),
          };
        },
        publishSessionStop: async (sessionId) => {
          events.push(`PUBLISH_STOP:${sessionId}`);
          return 1;
        },
        acquireTaskRuntimeLock: async () => {
          events.push("LOCK_TASK_RUNTIME");
          return { release: async () => void events.push("UNLOCK_TASK_RUNTIME") };
        },
        stopTaskAppRuntime: async ({ sessions }) => {
          expect(sessions).toEqual([{ id: SESSION_ID, cwdPath: "/workspace/task" }]);
          events.push("STOP_APP_RUNTIME");
          return {
            commit: async () => void events.push("COMMIT_APP_RUNTIME"),
            release: async () => void events.push("RELEASE_APP_RUNTIME"),
          };
        },
      },
      deleteTask: async (beforeCascade) => {
        events.push("BEGIN_DB_DELETE");
        await beforeCascade([{ id: SESSION_ID, cwdPath: "/workspace/task" }]);
        events.push("COMMIT_DB_DELETE");
        return { sandboxName: `chat-${TASK_ID}` };
      },
      beforeLifecycleCommit: async () => {
        events.push("DESTROY_EXACT_SANDBOX");
      },
    });

    expect(result).toEqual({ sandboxName: `chat-${TASK_ID}` });
    expect(events).toEqual([
      "BEGIN_DRAIN",
      `PUBLISH_STOP:${SESSION_ID}`,
      "LOCK_TASK_RUNTIME",
      "BEGIN_DB_DELETE",
      "STOP_APP_RUNTIME",
      "COMMIT_DB_DELETE",
      "DESTROY_EXACT_SANDBOX",
      "COMMIT_APP_RUNTIME",
      "COMMIT_DRAIN",
      "UNLOCK_TASK_RUNTIME",
    ]);
  });

  test("releases both admission fences when the database delete rolls back", async () => {
    const events: string[] = [];

    await expect(
      runTaskDeleteRuntimeLifecycle({
        pool: {} as PgPool,
        taskId: TASK_ID,
        task: { project_id: null, team_id: null },
        sessions: [],
        deps: {
          beginTaskDrain: () => ({
            drained: Promise.resolve(),
            commit: () => events.push("COMMIT_DRAIN"),
            release: () => events.push("RELEASE_DRAIN"),
          }),
          publishSessionStop: async () => 1,
          acquireTaskRuntimeLock: async () => ({
            release: async () => void events.push("UNLOCK_TASK_RUNTIME"),
          }),
          stopTaskAppRuntime: async () => ({
            commit: async () => void events.push("COMMIT_APP_RUNTIME"),
            release: async () => void events.push("RELEASE_APP_RUNTIME"),
          }),
        },
        deleteTask: async (beforeCascade) => {
          await beforeCascade([]);
          throw new Error("controlled delete rollback");
        },
        beforeLifecycleCommit: async () => {
          events.push("UNREACHABLE_SANDBOX_DELETE");
        },
      }),
    ).rejects.toThrow("controlled delete rollback");

    expect(events).toEqual(["RELEASE_APP_RUNTIME", "RELEASE_DRAIN", "UNLOCK_TASK_RUNTIME"]);
  });

  test("stops a turn that runs on another worker before waiting for the task fence", async () => {
    // One in-memory pub/sub stands in for the shared Redis between two workers.
    const listeners: Array<(channel: string, message: string) => void> = [];
    const redis = {
      publish: async (channel: string, message: string) => {
        for (const listener of listeners) listener(channel, message);
        return listeners.length;
      },
    };
    const subscriber = {
      on: (_event: "message", listener: (channel: string, message: string) => void) => {
        listeners.push(listener);
        return subscriber;
      },
      subscribe: async (channel: string) => (channel === AGENT_STOP_CHANNEL ? 1 : 0),
    };
    const quietLog = { info: () => undefined, warn: () => undefined };

    // Worker A owns the running turn and holds the task fence until it ends.
    const workerA = createAgentInterruptRegistry();
    await attachRemoteStopListener(subscriber as never, workerA, quietLog, "worker-a");
    const turn = new AbortController();
    const turnEnded = new Promise<void>((resolve) => turn.signal.addEventListener("abort", () => resolve()));
    workerA.registerTaskTurn(TASK_ID, SESSION_ID, turn, turnEnded);

    // Worker B takes the delete request and has no local turn for this task.
    const workerB = createAgentInterruptRegistry();
    const result = await runTaskDeleteRuntimeLifecycle({
      pool: {} as PgPool,
      taskId: TASK_ID,
      task: { project_id: null, team_id: null },
      sessions: [{ id: SESSION_ID, cwdPath: "/workspace/task" }],
      deps: {
        beginTaskDrain: workerB.beginTaskDrain.bind(workerB),
        publishSessionStop: (sessionId) => publishAgentStop(redis, sessionId, "worker-b"),
        acquireTaskRuntimeLock: async () => {
          await turnEnded;
          return { release: async () => undefined };
        },
        stopTaskAppRuntime: async () => ({ commit: async () => undefined, release: async () => undefined }),
      },
      deleteTask: async (beforeCascade) => {
        await beforeCascade([]);
        return "deleted";
      },
      beforeLifecycleCommit: async () => undefined,
    });

    expect(turn.signal.aborted).toBe(true);
    expect(result).toBe("deleted");
  });
});
