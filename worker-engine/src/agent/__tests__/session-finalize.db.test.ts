import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { PgPool } from "@/db/pool.ts";
import { settleTurnTerminally } from "@/queue/terminal-session-settlement.ts";
import type { QueueJob } from "@/queue/types.ts";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { recoverOrphanedAgentSessions } from "../orphan-session-recovery.ts";
import {
  AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
  agentSessionStopGeneration,
  createAgentSessionStore,
} from "../session.ts";
import { claimNonceFromOptions, finalizePushTerminalTransition, finalizeSessionAndTask } from "../session-finalize.ts";
import { syncTaskStatusFromSession } from "../task-status-sync.ts";

const DB_REACHABLE = await isDbReachable();
const MIGRATION_SQL = await Bun.file("src/db/migrations/217-agent-session-push-terminal-transition.sql").text();

async function createFixture(status: "queued" | "running" = "running") {
  const pool = await getTestPool();
  await pool.query(MIGRATION_SQL);
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query("INSERT INTO tasks (id, title, status) VALUES ($1, 'terminal transition db', 'running')", [taskId]);
  await pool.query(
    `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
     VALUES ($1, $2, 'claude', '/tmp/terminal-transition-db', $3)`,
    [sessionId, taskId, status],
  );
  return {
    pool,
    taskId,
    sessionId,
    cleanup: () => pool.query("DELETE FROM tasks WHERE id = $1", [taskId]),
  };
}

/** No queued or running jobs: the watchdog's live-jobs read returns nothing. */
function emptyRedis(): Redis {
  return { eval: async () => [] } as unknown as Redis;
}

function isolatedRecoveryPool(pool: PgPool, sessionId: string): PgPool {
  return {
    ...pool,
    connect: pool.connect.bind(pool),
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("WITH stale_claims") && sql.includes("compaction_claim_token")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT id FROM agent_sessions") && sql.includes("status = 'running'")) {
        return { rows: [{ id: sessionId }], rowCount: 1 };
      }
      if (sql.includes("SELECT id FROM agent_sessions") && sql.includes("status = 'queued'")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("JOIN tasks t") && sql.includes("t.status IN ('failed', 'completed')")) {
        return { rows: [], rowCount: 0 };
      }
      return pool.query(sql, params);
    },
  } as PgPool;
}

describe.skipIf(!DB_REACHABLE)("push terminal transition real-Postgres CAS", () => {
  test("normal-vs-orphan races the actual recovery adapter and schedules exactly one callback", async () => {
    const f = await createFixture();
    try {
      let callbacks = 0;
      const [normal, orphan] = await Promise.all([
        finalizePushTerminalTransition(f.pool, {
          sessionId: f.sessionId,
          taskId: f.taskId,
          outcome: "failed",
        }).then((transition) => {
          if (transition.flipped) callbacks += 1;
          return transition;
        }),
        recoverOrphanedAgentSessions({
          pool: isolatedRecoveryPool(f.pool, f.sessionId),
          redis: emptyRedis(),
          logger: { info: () => undefined, error: () => undefined },
          onPushTerminalTransition: async () => {
            callbacks += 1;
          },
        }),
      ]);
      expect(Number(normal.flipped) + orphan.marked_error).toBe(1);
      expect(callbacks).toBe(1);
      expect(
        (
          await f.pool.query<{ status: string; seq: string }>(
            `SELECT status, push_terminal_transition_seq::text AS seq
               FROM agent_sessions WHERE id = $1`,
            [f.sessionId],
          )
        ).rows,
      ).toEqual([{ status: "error", seq: "1" }]);
      expect(
        (await f.pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [f.taskId])).rows,
      ).toEqual([{ status: "failed" }]);
    } finally {
      await f.cleanup();
    }
  });

  test("normal-vs-dead-letter races the actual adapter and schedules exactly one callback", async () => {
    const f = await createFixture();
    try {
      let callbacks = 0;
      const store = createAgentSessionStore(f.pool);
      const settlementContext = {
        owner: "worker" as const,
        recordActivation: null,
        store,
        onPushTerminalTransition: async () => {
          callbacks += 1;
        },
        log: { warn: () => undefined, error: () => undefined },
      };
      const [normal] = await Promise.all([
        finalizePushTerminalTransition(f.pool, {
          sessionId: f.sessionId,
          taskId: f.taskId,
          outcome: "failed",
        }).then((transition) => {
          if (transition.flipped) callbacks += 1;
          return transition;
        }),
        settleTurnTerminally(settlementContext, {
          kind: "final_delivery",
          job: { payload: { sessionId: f.sessionId, taskId: f.taskId } } as unknown as QueueJob,
          settlement: { kind: "delivery_crash", error: new Error("fixture crash") },
        }),
      ]);
      expect(callbacks).toBe(1);
      expect(
        (
          await f.pool.query<{ status: string; seq: string }>(
            `SELECT status, push_terminal_transition_seq::text AS seq
               FROM agent_sessions WHERE id = $1`,
            [f.sessionId],
          )
        ).rows,
      ).toEqual([{ status: "error", seq: "1" }]);
      if (!normal.flipped) {
        expect(
          (await f.pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [f.taskId])).rows,
        ).toEqual([{ status: "failed" }]);
      }
    } finally {
      await f.cleanup();
    }
  });

  test("a later legitimate re-queued turn gets the next stable sequence", async () => {
    const f = await createFixture("queued");
    try {
      const first = await finalizePushTerminalTransition(f.pool, {
        sessionId: f.sessionId,
        taskId: f.taskId,
        outcome: "finished",
      });
      expect(first).toMatchObject({ flipped: true, sequence: 1n, outcome: "finished" });
      await expect(
        finalizePushTerminalTransition(f.pool, {
          sessionId: f.sessionId,
          taskId: f.taskId,
          outcome: "finished",
        }),
      ).resolves.toEqual({ flipped: false });
      await f.pool.query("UPDATE agent_sessions SET status = 'queued' WHERE id = $1", [f.sessionId]);
      await f.pool.query("UPDATE tasks SET status = 'running' WHERE id = $1", [f.taskId]);
      const second = await finalizePushTerminalTransition(f.pool, {
        sessionId: f.sessionId,
        taskId: f.taskId,
        outcome: "needs_input",
      });
      expect(second).toMatchObject({ flipped: true, sequence: 2n, outcome: "needs_input" });
      if (first.flipped && second.flipped) expect(second.transitionKey).not.toBe(first.transitionKey);
    } finally {
      await f.cleanup();
    }
  });
});

describe.skipIf(!DB_REACHABLE)("archiving a session settles the task it was driving", () => {
  async function taskStatus(pool: PgPool, taskId: string): Promise<string | undefined> {
    return (await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId])).rows[0]?.status;
  }

  test("the last session archived leaves no task claiming to be running", async () => {
    // The runaway guard archives the only session a task has. `archived` maps
    // to no task status, so the task kept reporting work in progress with
    // nothing left to progress it.
    const f = await createFixture();
    try {
      await expect(
        finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "archived" }),
      ).resolves.toEqual({ flipped: true });
      expect(await taskStatus(f.pool, f.taskId)).toBe("failed");
    } finally {
      await f.cleanup();
    }
  });

  test("the schema invariant that makes archival terminal for the task holds", async () => {
    // Settling the task on archival is only sound because a task cannot have a
    // second live session waiting to take over. That is enforced by
    // `agent_sessions_one_active_per_task` (migration 083), not by this
    // function — so pin it here. A replacement session must archive its
    // predecessor first, which is exactly what claimAgentSessionForTurn does.
    const f = await createFixture();
    try {
      await expect(
        f.pool.query(
          `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
           VALUES ($1, $2, 'claude', '/tmp/terminal-transition-db', 'queued')`,
          [randomUUID(), f.taskId],
        ),
      ).rejects.toThrow(/agent_sessions_one_active_per_task/);
    } finally {
      await f.cleanup();
    }
  });

  test("a successor claimed after the archive owns the task status again", async () => {
    const f = await createFixture();
    try {
      await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "archived" });
      expect(await taskStatus(f.pool, f.taskId)).toBe("failed");
      // The next user message claims a fresh session and re-marks the task.
      const successor = randomUUID();
      await f.pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $2, 'claude', '/tmp/terminal-transition-db', 'queued')`,
        [successor, f.taskId],
      );
      await finalizeSessionAndTask(f.pool, { sessionId: successor, taskId: f.taskId, status: "running" });
      expect(await taskStatus(f.pool, f.taskId)).toBe("running");
    } finally {
      await f.cleanup();
    }
  });

  test("a repeated archive of the old session cannot clobber the successor's task", async () => {
    // `EXISTS (SELECT 1 FROM sess)` proves this statement wrote the session
    // row, not that it was the write that archived it — so a stale or
    // redelivered archive of an already-archived session would otherwise
    // settle a task the successor is actively driving.
    const f = await createFixture();
    try {
      await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "archived" });
      const successor = randomUUID();
      await f.pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         VALUES ($1, $2, 'claude', '/tmp/terminal-transition-db', 'running')`,
        [successor, f.taskId],
      );
      await f.pool.query("UPDATE tasks SET status = 'running' WHERE id = $1", [f.taskId]);

      await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "archived" });

      expect(await taskStatus(f.pool, f.taskId)).toBe("running");
      expect(
        (await f.pool.query<{ status: string }>("SELECT status FROM agent_sessions WHERE id = $1", [successor])).rows[0]
          ?.status,
      ).toBe("running");
    } finally {
      await f.cleanup();
    }
  });

  test("archiving never reopens a task that already settled", async () => {
    const f = await createFixture();
    try {
      await f.pool.query("UPDATE tasks SET status = 'completed' WHERE id = $1", [f.taskId]);
      await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "archived" });
      expect(await taskStatus(f.pool, f.taskId)).toBe("completed");
    } finally {
      await f.cleanup();
    }
  });
});

describe.skipIf(!DB_REACHABLE)("a turn start is fenced on the turn the worker picked up", () => {
  async function statusOf(pool: PgPool, taskId: string) {
    return (await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId])).rows[0]?.status;
  }

  /** The session as a worker picks its turn up: what the start is fenced on. */
  async function pickUp(pool: PgPool, sessionId: string) {
    const session = await createAgentSessionStore(pool).getById(sessionId);
    if (!session) throw new Error("session missing");
    return {
      claimNonce: claimNonceFromOptions(session.provider_options),
      stopGeneration: agentSessionStopGeneration(session),
    };
  }

  async function claim(pool: PgPool, sessionId: string, nonce: string) {
    await pool.query(
      `UPDATE agent_sessions SET status = 'queued',
              provider_options = COALESCE(provider_options, '{}'::jsonb) || jsonb_build_object($2::text, $3::text)
        WHERE id = $1`,
      [sessionId, AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION, nonce],
    );
  }

  test("a Stop recorded after the worker picked its turn up is not revived into running", async () => {
    // A Stop counts itself before aborting anything; the worker's late start must not write
    // running over the task status the stopped turn left.
    const f = await createFixture("queued");
    try {
      await claim(f.pool, f.sessionId, "claim-1");
      const fence = await pickUp(f.pool, f.sessionId);
      await createAgentSessionStore(f.pool).recordStop?.(f.sessionId);
      await f.pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [f.taskId]);

      const started = await finalizeSessionAndTask(f.pool, {
        sessionId: f.sessionId,
        taskId: f.taskId,
        status: "running",
        startFence: fence,
      });
      expect(started.flipped).toBe(false);
      expect(await statusOf(f.pool, f.taskId)).toBe("review");
    } finally {
      await f.cleanup();
    }
  });

  test("a start fenced on a turn the Stop already settled, or a newer claim, writes nothing", async () => {
    const f = await createFixture("queued");
    try {
      await claim(f.pool, f.sessionId, "claim-1");
      const fence = await pickUp(f.pool, f.sessionId);
      // A Stop always counts itself before it settles the turn.
      await createAgentSessionStore(f.pool).recordStop?.(f.sessionId);
      await f.pool.query("UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1", [f.sessionId]);
      expect(
        (
          await finalizeSessionAndTask(f.pool, {
            sessionId: f.sessionId,
            taskId: f.taskId,
            status: "running",
            startFence: fence,
          })
        ).flipped,
      ).toBe(false);

      await claim(f.pool, f.sessionId, "claim-2");
      expect(
        (
          await finalizeSessionAndTask(f.pool, {
            sessionId: f.sessionId,
            taskId: f.taskId,
            status: "running",
            startFence: fence,
          })
        ).flipped,
      ).toBe(false);
    } finally {
      await f.cleanup();
    }
  });

  test("a question resume moving the session to running after pickup still starts", async () => {
    const f = await createFixture("queued");
    try {
      await claim(f.pool, f.sessionId, "claim-1");
      await f.pool.query("UPDATE agent_sessions SET status = 'awaiting_user' WHERE id = $1", [f.sessionId]);
      const fence = await pickUp(f.pool, f.sessionId);
      await f.pool.query("UPDATE agent_sessions SET status = 'running' WHERE id = $1", [f.sessionId]);
      const started = await finalizeSessionAndTask(f.pool, {
        sessionId: f.sessionId,
        taskId: f.taskId,
        status: "running",
        startFence: fence,
      });
      expect(started.flipped).toBe(true);
    } finally {
      await f.cleanup();
    }
  });

  test("an untouched claim starts and writes running", async () => {
    const f = await createFixture("queued");
    try {
      await claim(f.pool, f.sessionId, "claim-1");
      await f.pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [f.taskId]);
      const fence = await pickUp(f.pool, f.sessionId);
      const started = await finalizeSessionAndTask(f.pool, {
        sessionId: f.sessionId,
        taskId: f.taskId,
        status: "running",
        startFence: fence,
      });
      expect(started.flipped).toBe(true);
      expect(await statusOf(f.pool, f.taskId)).toBe("running");
    } finally {
      await f.cleanup();
    }
  });
});

describe.skipIf(!DB_REACHABLE)("a person's My Tasks column holds until the agent works again", () => {
  async function statusOf(pool: PgPool, taskId: string) {
    return (await pool.query<{ status: string }>("SELECT status FROM tasks WHERE id = $1", [taskId])).rows[0]?.status;
  }

  for (const placed of ["review", "completed"] as const) {
    test(`settling a stopped turn does not replace ${placed}`, async () => {
      const f = await createFixture();
      try {
        await f.pool.query("UPDATE tasks SET status = $2 WHERE id = $1", [f.taskId, placed]);
        await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "error" });
        expect(await statusOf(f.pool, f.taskId)).toBe(placed);
      } finally {
        await f.cleanup();
      }
    });
  }

  test("the push terminal transition leaves a person's column too", async () => {
    const f = await createFixture();
    try {
      await f.pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [f.taskId]);
      const transition = await finalizePushTerminalTransition(f.pool, {
        sessionId: f.sessionId,
        taskId: f.taskId,
        outcome: "finished",
      });
      // The session still settles; only the task's column is left alone.
      expect(transition.flipped).toBe(true);
      expect(await statusOf(f.pool, f.taskId)).toBe("review");
    } finally {
      await f.cleanup();
    }
  });

  test("the question-answer sync leaves a person's column on a stop and takes it back on a resume", async () => {
    const f = await createFixture();
    try {
      await f.pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [f.taskId]);
      await syncTaskStatusFromSession(f.pool, f.taskId, "interrupted");
      expect(await statusOf(f.pool, f.taskId)).toBe("review");
      await syncTaskStatusFromSession(f.pool, f.taskId, "running");
      expect(await statusOf(f.pool, f.taskId)).toBe("running");
    } finally {
      await f.cleanup();
    }
  });

  test("an unmoved task still settles from running", async () => {
    const f = await createFixture();
    try {
      await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "idle" });
      expect(await statusOf(f.pool, f.taskId)).toBe("completed");
    } finally {
      await f.cleanup();
    }
  });

  test("a turn starting takes the card back from any column", async () => {
    const f = await createFixture();
    try {
      await f.pool.query("UPDATE tasks SET status = 'review' WHERE id = $1", [f.taskId]);
      await finalizeSessionAndTask(f.pool, { sessionId: f.sessionId, taskId: f.taskId, status: "running" });
      expect(await statusOf(f.pool, f.taskId)).toBe("running");
    } finally {
      await f.cleanup();
    }
  });
});
