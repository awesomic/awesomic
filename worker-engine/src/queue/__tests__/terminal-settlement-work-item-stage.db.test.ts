/**
 * #5115: when an agent turn settles, the chat's board work item leaves `in_progress`
 * in the same commit that settles the task. The live settlement writes `tasks.status`
 * itself, so the follow-up `syncTaskStatus` mirror finds nothing to change and cannot
 * be the one that moves the stage.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { PushTerminalOutcome } from "@/agent/session-finalize.ts";
import { finalizeSessionAndTask } from "@/agent/session-finalize.ts";
import { syncTaskStatusFromSession } from "@/agent/task-status-sync.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createTaskStore } from "@/api/task-db.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { createWorkItemStageObserver } from "@/tasks/work-item-stage.ts";
import { patchWorkItem } from "@/tasks/work-items.ts";
import { createAgentWorkerLifecycle } from "../agent-worker-lifecycle.ts";
import { settleTurnTerminally, type WorkerTerminalSettlementContext } from "../terminal-session-settlement.ts";

const DB_AVAILABLE = await isDbReachable();
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };

/**
 * The worker context exactly as `createAgentWorker` wires it, except that the
 * follow-up task-status mirror can be switched off: with it off, the test proves
 * the settlement transaction alone moves the stage.
 */
function workerContext(pool: PgPool, mirror: boolean): WorkerTerminalSettlementContext {
  const store = createAgentSessionStore(pool);
  return {
    owner: "worker",
    recordActivation: null,
    store,
    ...createAgentWorkerLifecycle({ store, bus: { publish: () => undefined } as never, log: quietLog as never }),
    syncTaskStatus: mirror
      ? ({ taskId, sessionStatus }) => syncTaskStatusFromSession(pool, taskId, sessionStatus)
      : async () => undefined,
    publishEnvelope: () => undefined,
    log: quietLog,
  };
}

function liveTurn(
  ids: { sessionId: string; taskId: string; turnId: string },
  status: "idle" | "error",
  pushOutcome: PushTerminalOutcome | null,
) {
  const failed = status === "error";
  return {
    kind: "live_turn" as const,
    activationUserId: null,
    ...ids,
    status,
    pushOutcome,
    operationalFailure: failed,
    sawPersistedFailureEvent: false,
    failureMessage: failed ? "provider stopped" : null,
    interrupted: false,
    failed,
    needsWork: false,
    budgetStopped: false,
    markTurnOutcomeRecorded: () => undefined,
    markBudgetPauseFinalized: () => undefined,
    requestBudgetDecision: async () => undefined,
  };
}

describe.skipIf(!DB_AVAILABLE)("live turn settlement moves the work item stage (#5115)", () => {
  let pool: PgPool;
  const team = randomUUID();
  const project = randomUUID();
  const owner = randomUUID();
  const ctx: AuthContext = {
    userId: owner,
    email: `${owner}@test.local`,
    name: "Owner",
    sessionToken: "test",
    userRole: "user",
    teamId: team,
    teamRole: "owner",
    teamName: "Settlement stage",
  };

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query("INSERT INTO teams(id,name,slug) VALUES($1::uuid,'Settlement stage',$1::text)", [team]);
    await pool.query("INSERT INTO users(id,email,name,team_id) VALUES($1,$2,'Owner',$3)", [
      owner,
      `${owner}@test.local`,
      team,
    ]);
    await pool.query("INSERT INTO memberships(team_id,user_id,role) VALUES($1,$2,'owner')", [team, owner]);
    await pool.query(
      "INSERT INTO projects(id,team_id,created_by,name,slug) VALUES($1::uuid,$2,$3,'Project',$1::text)",
      [project, team, owner],
    );
  });

  afterAll(async () => {
    await pool.query("DELETE FROM tasks WHERE team_id=$1", [team]);
    await pool.query("DELETE FROM teams WHERE id=$1", [team]);
    await pool.query("DELETE FROM users WHERE id=$1", [owner]);
  });

  /** A chat tracked as a task whose agent turn is running: stage `in_progress`. */
  async function runningTurn() {
    const task = await createTaskStore(pool).create({
      title: "Logo ideas",
      teamId: team,
      createdBy: owner,
      projectId: project,
    });
    await createTaskStore(pool).updateStatus(task.id, "running");
    const sessionId = randomUUID();
    const turnId = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_options)
       VALUES ($1, $2, 'claude', $3, 'running', $4::jsonb)`,
      [sessionId, task.id, `/tmp/${task.id}`, JSON.stringify({ studio_turn_claim_message_id: turnId })],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 1, 'user', 'message', '{"type":"message","role":"user","text":"hi"}', now())`,
      [turnId, sessionId],
    );
    expect(await stage(task.id)).toBe("in_progress");
    return { taskId: task.id, sessionId, turnId };
  }

  async function stage(taskId: string): Promise<string | undefined> {
    return (await pool.query<{ stage: string }>("SELECT stage FROM work_items WHERE id=$1", [taskId])).rows[0]?.stage;
  }

  async function stageEvents(taskId: string) {
    return (
      await pool.query<{ before: unknown; after: unknown }>(
        "SELECT before, after FROM work_item_events WHERE work_item_id=$1 AND type='stage_changed' ORDER BY created_at, id",
        [taskId],
      )
    ).rows;
  }

  const cases = [
    { name: "a finished turn (push transition)", status: "idle", pushOutcome: "finished", task: "completed" },
    { name: "a finished turn (plain settlement)", status: "idle", pushOutcome: null, task: "completed" },
    { name: "a failed turn", status: "error", pushOutcome: "failed", task: "failed" },
  ] as const;

  for (const c of cases)
    for (const mirror of [false, true])
      test(`${c.name} moves in_progress to needs_review in the settlement commit${mirror ? " (with the mirror)" : ""}`, async () => {
        const ids = await runningTurn();
        const settled = await settleTurnTerminally(workerContext(pool, mirror), liveTurn(ids, c.status, c.pushOutcome));

        expect(settled).toMatchObject({ ownsTerminalSettlement: true });
        expect((await pool.query("SELECT status FROM tasks WHERE id=$1", [ids.taskId])).rows[0].status).toBe(c.task);
        expect(await stage(ids.taskId)).toBe("needs_review");
        expect((await stageEvents(ids.taskId)).at(-1)).toEqual({
          before: { stage: "in_progress" },
          after: { stage: "needs_review" },
        });
      });

  // The pool wrapper owns its own transaction (Stop route, orphan recovery, runaway archive).
  for (const c of [
    { name: "a turn stopped through the pool wrapper", status: "interrupted", task: "review" },
    { name: "an archived session's abandoned turn", status: "archived", task: "failed" },
  ] as const)
    test(`${c.name} moves in_progress to needs_review`, async () => {
      const ids = await runningTurn();
      const settled = await finalizeSessionAndTask(pool, {
        sessionId: ids.sessionId,
        taskId: ids.taskId,
        status: c.status,
      });

      expect(settled).toEqual({ flipped: true });
      expect((await pool.query("SELECT status FROM tasks WHERE id=$1", [ids.taskId])).rows[0].status).toBe(c.task);
      expect(await stage(ids.taskId)).toBe("needs_review");
    });

  test("the settled turn's lifecycle tells open headers and boards to re-read the work item", async () => {
    const ids = await runningTurn();
    await settleTurnTerminally(workerContext(pool, true), liveTurn(ids, "idle", "finished"));
    const notified: Array<{ id: string; stage: string | undefined }> = [];
    const observer = createWorkItemStageObserver(pool, async (id) => {
      notified.push({ id, stage: await stage(id) });
    });

    // The terminal lifecycle is published after the settlement committed; that is the hint.
    await observer({ session_id: ids.sessionId, message_type: "lifecycle" } as AgentEventEnvelope);
    // A repeated lifecycle with nothing changed sends no second hint to every member.
    await observer({ session_id: ids.sessionId, message_type: "lifecycle" } as AgentEventEnvelope);
    // A chat with no board item gets no hint.
    await observer({ session_id: randomUUID(), message_type: "lifecycle" } as AgentEventEnvelope);

    expect(notified).toEqual([{ id: ids.taskId, stage: "needs_review" }]);

    // Overlapping events for one version send one hint; if it fails, the overlapping event resends it.
    await pool.query("UPDATE work_items SET version=version+1 WHERE id=$1", [ids.taskId]);
    let attempts = 0;
    const flaky = createWorkItemStageObserver(pool, async (id) => {
      attempts += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      if (attempts === 1) throw new Error("redis down");
      notified.push({ id, stage: await stage(id) });
    });
    const lifecycle = { session_id: ids.sessionId, message_type: "lifecycle" } as AgentEventEnvelope;
    const overlapping = await Promise.allSettled([flaky(lifecycle), flaky(lifecycle), flaky(lifecycle)]);
    expect(overlapping.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(attempts).toBe(2);
    expect(notified).toHaveLength(2);
    await Promise.all([flaky(lifecycle), flaky(lifecycle)]);
    expect(attempts).toBe(2);
    notified.splice(1);

    // The next turn moves the item again: that change gets its own hint.
    await pool.query("UPDATE work_items SET stage='in_progress', version=version+1 WHERE id=$1", [ids.taskId]);
    await observer({ session_id: ids.sessionId, message_type: "lifecycle" } as AgentEventEnvelope);
    expect(notified).toHaveLength(2);
  });

  test("a stage a person set on the board survives the turn ending", async () => {
    const ids = await runningTurn();
    const { version } = (await pool.query("SELECT version FROM work_items WHERE id=$1", [ids.taskId])).rows[0];
    await patchWorkItem(pool, ctx, ids.taskId, { version, stage: "blocked" });
    const eventsBefore = (await stageEvents(ids.taskId)).length;

    await settleTurnTerminally(workerContext(pool, true), liveTurn(ids, "idle", "finished"));

    expect(await stage(ids.taskId)).toBe("blocked");
    expect(await stageEvents(ids.taskId)).toHaveLength(eventsBefore);
  });
});
