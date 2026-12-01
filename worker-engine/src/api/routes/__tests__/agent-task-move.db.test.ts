import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { readOpenBriefPlans } from "@/agent/brief-planner/planning-progress.ts";
import type { AgentInterruptRegistry } from "@/agent/interrupts.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import { finalizeSessionAndTask } from "@/agent/session-finalize.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import type { AgentInterruptDeps } from "@/api/routes/agent-interrupt.ts";
import { projectAgentTaskToHomeCard } from "@/marketplace/home-projection.ts";
import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../../__tests__/setup.ts";
import { createAgentTaskMoveHandler, createAgentTaskMoveRouteEntries } from "../agent-task-move.ts";

const DB_AVAILABLE = await isDbReachable();

/** Auth is exercised by the middleware suites; here only the viewer identity matters. */
function ctxFor(userId: string, teamId: string, over: Partial<AuthContext> = {}): AuthContext {
  return {
    userId,
    userRole: "member",
    name: "Move Tester",
    email: null,
    teamId,
    teamRole: "owner",
    avatarUrl: null,
    impersonatedByUserId: null,
    ...over,
  } as AuthContext;
}

interface SeedOptions {
  status?: string;
  source?: "agent" | "human";
  sessionStatus?: string | null;
  teamId?: string;
  ownerId?: string;
}

describe.skipIf(!DB_AVAILABLE)("POST /tasks/:id/agent-move (real Postgres)", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  let otherTeamId: string;
  let otherUserId: string;
  /** The last seeded task, so the fake finalizer writes to the row the test is about. */
  let seededTaskId: string;

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    await teardownPool();
  });

  beforeEach(async () => {
    const team = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('move', 'move-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = team.rows[0]!.id;
    const other = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('move-other', 'move-other-' || gen_random_uuid()) RETURNING id`,
    );
    otherTeamId = other.rows[0]!.id;
    const user = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ('move-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = user.rows[0]!.id;
    const otherUser = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ('move-other-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    otherUserId = otherUser.rows[0]!.id;
  });

  async function seed(options: SeedOptions = {}) {
    const { status = "completed", source = "agent", sessionStatus = null } = options;
    const task = await pool.query<{ id: string }>(
      `INSERT INTO tasks (title, status, team_id, created_by, source)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      ["Agent task", status, options.teamId ?? teamId, options.ownerId ?? userId, source],
    );
    const taskId = task.rows[0]!.id;
    seededTaskId = taskId;
    let sessionId: string | null = null;
    if (sessionStatus) {
      const session = await pool.query<{ id: string }>(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_options)
         VALUES (gen_random_uuid(), $1, 'claude', '/tmp/move-test', $2,
                 jsonb_build_object('studio_turn_claim_nonce', 'claim-1')) RETURNING id`,
        [taskId, sessionStatus],
      );
      sessionId = session.rows[0]!.id;
    }
    return { taskId, sessionId };
  }

  /**
   * A store + interrupt registry pair that settles the interrupt through the real finalizer,
   * without a live provider: the session becomes `interrupted` and `tasks.status` follows
   * the session-driven write rule.
   */
  function interruptDeps(
    options: { abort?: boolean; throwOnInterrupt?: boolean; onInterrupt?: (id: string) => Promise<void> } = {},
  ): {
    deps: AgentInterruptDeps;
    interrupted: string[];
    published: unknown[];
  } {
    const interrupted: string[] = [];
    const published: unknown[] = [];
    const session = (id: string, status: string): AgentSession =>
      ({ id, task_id: seededTaskId, status, provider_options: {} }) as unknown as AgentSession;
    const deps: AgentInterruptDeps = {
      store: {
        getById: async (id: string) => session(id, "running"),
        latestSeq: async () => 1,
        appendMessage: async () => {},
        setStatus: async () => {},
        loadMessages: async () => [],
        // The Stop lifecycle records the press before aborting; the hook runs there, inside the
        // window between the route's first read and its locked write, where a new claim can land.
        recordStop: async (id: string) => {
          await options.onInterrupt?.(id);
        },
        finalizeWithTaskAndMessage: async (sessionId: string, settledTaskId: string) => {
          await finalizeSessionAndTask(pool, { sessionId, taskId: settledTaskId, status: "interrupted" });
          interrupted.push("forced");
          return { flipped: true, envelope: { seq: 1 } as never };
        },
      } as unknown as AgentInterruptDeps["store"],
      interrupts: {
        interrupt: (id: string) => {
          if (options.throwOnInterrupt) throw new Error("provider gone");
          interrupted.push(id);
          return options.abort ?? true;
        },
      },
      stopPublisher: { publish: async () => 0 },
      bus: { publish: (envelope: unknown) => published.push(envelope) } as never,
    };
    return { deps, interrupted, published };
  }

  /**
   * The route exactly as `server.ts` wires it: extract the id from the path, then hand the
   * request and context to the handler. Building it here (instead of calling the handler
   * with the id as an argument) is what proves the mounted path parses.
   */
  function post(pool: PgPool, deps: AgentInterruptDeps, taskId: string, body: unknown, ctx: AuthContext) {
    const handler = createAgentTaskMoveHandler({ pool, interrupts: deps });
    const dispatch = withErrorHandler((req: Request) => {
      const parsed = new URL(req.url).pathname.match(/^\/tasks\/([^/]+)\/agent-move$/)?.[1] ?? "";
      return handler(req, parsed, ctx);
    });
    return dispatch(
      new Request(`http://test/tasks/${taskId}/agent-move`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  }

  async function statusOf(taskId: string) {
    const row = await pool.query<{ status: string }>(`SELECT status FROM tasks WHERE id = $1`, [taskId]);
    return row.rows[0]!.status;
  }

  /**
   * The board's own read of one task after a fresh query, so these tests judge the column and
   * the badge the customer sees after a reload.
   */
  async function boardCard(taskId: string) {
    const row = await pool.query<{ status: string; hold_reason: "billing" | null; session_status: string | null }>(
      `SELECT t.status, t.hold_reason, s.status AS session_status
         FROM tasks t
         LEFT JOIN LATERAL (
           SELECT status FROM agent_sessions WHERE task_id = t.id AND status <> 'archived'
            ORDER BY created_at DESC LIMIT 1
         ) s ON true
        WHERE t.id = $1`,
      [taskId],
    );
    const { status, hold_reason, session_status } = row.rows[0]!;
    return projectAgentTaskToHomeCard({
      id: taskId,
      title: "Agent task",
      brief: "",
      status,
      project_id: null,
      project_name: null,
      last_activity_at: new Date(0),
      read_activity_at: null,
      last_message: null,
      last_message_role: null,
      last_message_author_name: null,
      agent_session: session_status ? { status: session_status, provider: "claude" } : null,
      latest_run: null,
      brief_plan: (await readOpenBriefPlans(pool, [taskId])).get(taskId) ?? null,
      hold_reason,
    });
  }

  test.each([
    { column: "on_hold", status: "on_hold" },
    { column: "active", status: "review" },
    { column: "done", status: "completed" },
  ] as const)("moving a settled task to $column writes $status and the board shows it there after a reload", async ({
    column,
    status,
  }) => {
    const from = column === "done" ? "failed" : "completed";
    const { taskId } = await seed({ status: from, sessionStatus: "idle" });
    const { deps, interrupted } = interruptDeps();

    const response = await post(pool, deps, taskId, { column }, ctxFor(userId, teamId));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ column, interrupted: false });
    expect(interrupted).toHaveLength(0);
    expect(await statusOf(taskId)).toBe(status);
    expect((await boardCard(taskId)).column).toBe(column);
  });

  test("Active does not ask the customer to act: the badge still tells the agent finished", async () => {
    const { taskId } = await seed({ status: "completed", sessionStatus: "idle" });
    const { deps } = interruptDeps();

    await post(pool, deps, taskId, { column: "active" }, ctxFor(userId, teamId));
    const card = await boardCard(taskId);
    expect(card.column).toBe("active");
    expect(card.needs_you).toBe(false);
    expect(card.attention_reason).toBeNull();
    expect(card.source_status).toBe("Completed");
  });

  test("a running task moved to On hold stops its turn and stays On hold, not Done", async () => {
    const { taskId, sessionId } = await seed({ status: "running", sessionStatus: "running" });
    const { deps, interrupted } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "on_hold", interrupted: true });
    expect(interrupted).toContain(sessionId!);
    expect(await statusOf(taskId)).toBe("on_hold");

    // The worker settles the aborted turn afterwards. Its write finds no `running` to
    // replace, so the person's column holds.
    await finalizeSessionAndTask(pool, { sessionId: sessionId!, taskId, status: "interrupted" });
    await finalizeSessionAndTask(pool, { sessionId: sessionId!, taskId, status: "idle" });
    expect(await statusOf(taskId)).toBe("on_hold");
    expect((await boardCard(taskId)).column).toBe("on_hold");
  });

  test("a running task moved to Done stops its turn too, so a Done task spends nothing", async () => {
    const { taskId, sessionId } = await seed({ status: "running", sessionStatus: "running" });
    const { deps, interrupted } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "done" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "done", interrupted: true });
    expect(interrupted).toContain(sessionId!);
    expect(await statusOf(taskId)).toBe("completed");
  });

  test("a task the customer stopped stays in Active as Stopped, and dragging it to Done still lands", async () => {
    const { taskId, sessionId } = await seed({ status: "running", sessionStatus: "running" });
    // The Stop button settles the running turn as interrupted.
    await finalizeSessionAndTask(pool, { sessionId: sessionId!, taskId, status: "interrupted" });
    expect(await statusOf(taskId)).toBe("review");
    expect(await boardCard(taskId)).toMatchObject({ column: "active", source_status: "Stopped", needs_you: false });

    const { deps } = interruptDeps();
    const response = await post(pool, deps, taskId, { column: "done" }, ctxFor(userId, teamId));
    expect(response.status).toBe(200);
    expect(await statusOf(taskId)).toBe("completed");
    expect(await boardCard(taskId)).toMatchObject({ column: "done", source_status: "Completed" });
  });

  test("the column lands even when the provider turn cannot be stopped, and its settlement leaves it", async () => {
    // Best effort by design: a lost interrupt costs tokens, a lost move costs the person
    // their decision.
    const { taskId, sessionId } = await seed({ status: "running", sessionStatus: "running" });
    const { deps } = interruptDeps({ throwOnInterrupt: true });

    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(response.status).toBe(200);
    expect(await statusOf(taskId)).toBe("on_hold");

    await finalizeSessionAndTask(pool, { sessionId: sessionId!, taskId, status: "idle" });
    expect(await statusOf(taskId)).toBe("on_hold");
  });

  test("the agent working again takes the card back", async () => {
    const { taskId, sessionId } = await seed({ status: "completed", sessionStatus: "idle" });
    const { deps } = interruptDeps();
    await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(await statusOf(taskId)).toBe("on_hold");

    // A new turn is admitted (a message, a scheduled run, Retry all write `running` first),
    // then it finishes: the agent's own state moves the card again.
    await finalizeSessionAndTask(pool, { sessionId: sessionId!, taskId, status: "running" });
    expect((await boardCard(taskId)).column).toBe("active");
    await finalizeSessionAndTask(pool, { sessionId: sessionId!, taskId, status: "idle" });
    expect((await boardCard(taskId)).column).toBe("done");
  });

  test("a draft the brief planner waits on, moved On hold, is parked there: the person's move wins (AWE-246)", async () => {
    const { taskId } = await seed({ status: "draft" });
    await pool.query(
      `INSERT INTO task_brief_plans (task_id, user_id, team_id, prompt, status) VALUES ($1, $2, $3, 'A site', 'planning')`,
      [taskId, userId, teamId],
    );
    const { deps } = interruptDeps();

    // It shows in Active, so Active is where it already is.
    expect(await boardCard(taskId)).toMatchObject({
      column: "active",
      planning: { state: "waiting", answered: 0, asked: 0 },
    });
    expect(await (await post(pool, deps, taskId, { column: "active" }, ctxFor(userId, teamId))).json()).toEqual({
      column: "active",
      interrupted: false,
    });
    expect(await statusOf(taskId)).toBe("draft");

    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "on_hold", interrupted: false });
    expect(await statusOf(taskId)).toBe("on_hold");
    expect(await boardCard(taskId)).toMatchObject({ column: "on_hold", planning: null });
  });

  test("a planning remix (created completed) shows in Active; On hold sticks, Done is already its status (AWE-246)", async () => {
    const remixContext = JSON.stringify({ remix: { galleryItemId: randomUUID(), templateTitle: "Coffee shop" } });
    const planRemix = async (taskId: string) =>
      pool.query(
        `INSERT INTO task_brief_plans (task_id, user_id, team_id, prompt, status, submission_context)
         VALUES ($1, $2, $3, 'A remix', 'planning', $4::jsonb)`,
        [taskId, userId, teamId, remixContext],
      );
    const { deps } = interruptDeps();

    const parked = (await seed({ status: "completed" })).taskId;
    await planRemix(parked);
    expect(await boardCard(parked)).toMatchObject({ column: "active", planning: { state: "waiting" } });
    const toHold = await post(pool, deps, parked, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(await toHold.json()).toEqual({ column: "on_hold", interrupted: false });
    expect(await boardCard(parked)).toMatchObject({ column: "on_hold", planning: null });

    // `completed` cannot tell "never moved" from "moved to Done": nothing is written, and the
    // answer says where the card really is instead of claiming Done.
    const closed = (await seed({ status: "completed" })).taskId;
    await planRemix(closed);
    const toDone = await post(pool, deps, closed, { column: "done" }, ctxFor(userId, teamId));
    expect(await toDone.json()).toEqual({ column: "active", interrupted: false });
    expect(await statusOf(closed)).toBe("completed");
  });

  test("a held planning task: the board and the move route agree it is On hold (AWE-246)", async () => {
    // A billing hold is always `on_hold` (`chk_tasks_hold_reason`), plan or not.
    const { taskId } = await seed({ status: "on_hold" });
    await pool.query(`UPDATE tasks SET hold_reason = 'billing' WHERE id = $1`, [taskId]);
    await pool.query(
      `INSERT INTO task_brief_plans (task_id, user_id, team_id, prompt, status) VALUES ($1, $2, $3, 'A site', 'planning')`,
      [taskId, userId, teamId],
    );
    const { deps } = interruptDeps();

    expect(await boardCard(taskId)).toMatchObject({ column: "on_hold", planning: null });
    // The route reads the same column: On hold is where it already is, so nothing is written.
    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "on_hold", interrupted: false });
    expect(await statusOf(taskId)).toBe("on_hold");
  });

  test("Active on a running task is already there: nothing is written and nothing stops", async () => {
    const { taskId } = await seed({ status: "running", sessionStatus: "running" });
    const { deps, interrupted } = interruptDeps();

    expect(await (await post(pool, deps, taskId, { column: "active" }, ctxFor(userId, teamId))).json()).toEqual({
      column: "active",
      interrupted: false,
    });
    expect(interrupted).toHaveLength(0);
    // `running` is the engine's in-flight marker; a person never replaces it with `review`.
    expect(await statusOf(taskId)).toBe("running");
  });

  test("a turn that reclaims the same session during the move is stopped too", async () => {
    // Claims reuse the session row with a new nonce, so the session id alone cannot tell the
    // turn the person stopped from one a message started a moment later.
    const { taskId, sessionId } = await seed({ status: "running", sessionStatus: "running" });
    let reclaimed = false;
    const { deps, interrupted } = interruptDeps({
      onInterrupt: async (id) => {
        if (reclaimed) return;
        reclaimed = true;
        await pool.query(
          `UPDATE agent_sessions SET status = 'queued',
                  provider_options = jsonb_build_object('studio_turn_claim_nonce', 'claim-2')
            WHERE id = $1`,
          [id],
        );
        await pool.query(`UPDATE tasks SET status = 'running' WHERE id = $1`, [taskId]);
      },
    });

    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "on_hold", interrupted: true });
    expect(interrupted.filter((id) => id === sessionId)).toHaveLength(2);
    expect(await statusOf(taskId)).toBe("on_hold");
  });

  test("a turn on another worker is force-stopped and the person's column still lands", async () => {
    // The live abort answers false when the turn runs elsewhere, so the Stop lifecycle settles
    // it itself (`interrupted`, which writes `completed` over `running`) before the route's write.
    for (const column of ["on_hold", "done"] as const) {
      const { taskId, sessionId } = await seed({ status: "running", sessionStatus: "running" });
      const { deps, interrupted, published } = interruptDeps({ abort: false });

      const response = await post(pool, deps, taskId, { column }, ctxFor(userId, teamId));
      expect(await response.json()).toEqual({ column, interrupted: true });
      expect(interrupted).toEqual([sessionId!, "forced"]);
      // The chat still hears the Stop marker.
      expect(published.length).toBeGreaterThan(0);
      expect(await statusOf(taskId)).toBe(column === "done" ? "completed" : "on_hold");
      const session = await pool.query<{ status: string }>(`SELECT status FROM agent_sessions WHERE id = $1`, [
        sessionId,
      ]);
      expect(session.rows[0]!.status).toBe("interrupted");
    }
  });

  test("a task still moving a Memory transfer is refused, so Done cannot purge it unread", async () => {
    const { taskId } = await seed({ status: "draft", sessionStatus: "idle" });
    await pool.query(
      `INSERT INTO memory_transfer_actions (user_id, team_id, source_message_key, source_digest, task_id)
       VALUES ($1, $2, gen_random_uuid(), repeat('a', 64), $3)`,
      [userId, teamId, taskId],
    );
    const { deps, interrupted } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "done" }, ctxFor(userId, teamId));
    expect(response.status).toBe(409);
    expect(interrupted).toHaveLength(0);
    expect(await statusOf(taskId)).toBe("draft");
  });

  test("a task waiting for a plan stays in On hold: Active and Done are refused", async () => {
    const { taskId } = await seed({ status: "on_hold", sessionStatus: "idle" });
    await pool.query(`UPDATE tasks SET hold_reason = 'billing' WHERE id = $1`, [taskId]);
    const { deps, interrupted } = interruptDeps();

    for (const column of ["active", "done"]) {
      const response = await post(pool, deps, taskId, { column }, ctxFor(userId, teamId));
      expect(response.status).toBe(409);
    }
    const stay = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(stay.status).toBe(200);
    expect(interrupted).toHaveLength(0);
    expect(await statusOf(taskId)).toBe("on_hold");
  });

  test("a pending Memory transfer still lets the task move to Active, which stops nothing", async () => {
    const { taskId } = await seed({ status: "draft", sessionStatus: "idle" });
    await pool.query(
      `INSERT INTO memory_transfer_actions (user_id, team_id, source_message_key, source_digest, task_id)
       VALUES ($1, $2, gen_random_uuid(), repeat('a', 64), $3)`,
      [userId, teamId, taskId],
    );
    const { deps } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "active" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "active", interrupted: false });
    expect(await statusOf(taskId)).toBe("review");
  });

  test("a Memory transfer whose turn failed never locks the task: Done purges nothing", async () => {
    const { taskId, sessionId } = await seed({ status: "failed", sessionStatus: "error" });
    await pool.query(
      `INSERT INTO memory_transfer_actions (user_id, team_id, source_message_key, source_digest, task_id, session_id)
       VALUES ($1, $2, gen_random_uuid(), repeat('a', 64), $3, $4)`,
      [userId, teamId, taskId, sessionId],
    );
    const { deps } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "done" }, ctxFor(userId, teamId));
    expect(response.status).toBe(200);
    expect(await statusOf(taskId)).toBe("completed");
  });

  test("Active keeps a turn claimed during the move running, the marker its claim relies on", async () => {
    const { taskId } = await seed({ status: "on_hold" });
    // A message claims a turn between the route's first read and its locked write.
    let claimed = false;
    // Only the locked write checks out a client, so the claim lands right before it.
    const racingPool = {
      query: pool.query.bind(pool),
      connect: async () => {
        if (!claimed) {
          claimed = true;
          await pool.query(`UPDATE tasks SET status = 'running' WHERE id = $1`, [taskId]);
        }
        return pool.connect();
      },
    } as unknown as PgPool;
    const { deps } = interruptDeps();

    const response = await post(racingPool, deps, taskId, { column: "active" }, ctxFor(userId, teamId));
    expect(await response.json()).toEqual({ column: "active", interrupted: false });
    expect(await statusOf(taskId)).toBe("running");
  });

  test("the route is mounted as one exact authenticated POST that moves the task in its path", async () => {
    const { taskId } = await seed({ status: "completed" });
    const { deps } = interruptDeps();
    const ctx = ctxFor(userId, teamId);
    const entries = createAgentTaskMoveRouteEntries({
      pool,
      agentSessionStore: deps.store as unknown as AgentSessionStore,
      agentInterruptRegistry: deps.interrupts as unknown as AgentInterruptRegistry,
      redis: deps.stopPublisher,
      withAuth: (handler) => (req) => handler(req, ctx),
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      id: "tasks.agent-move",
      method: "POST",
      path: "/tasks/:taskId(uuid)/agent-move",
      access: "auth",
    });

    const pathname = `/tasks/${taskId}/agent-move`;
    const response = await entries[0]!.handler(
      new Request(`http://test${pathname}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ column: "on_hold" }),
      }),
      { params: { taskId }, pathname },
    );
    expect(response.status).toBe(200);
    expect(await statusOf(taskId)).toBe("on_hold");
  });

  test("the route is not mounted where turns cannot be stopped", () => {
    const withAuth = () => async () => new Response(null);
    expect(createAgentTaskMoveRouteEntries({ pool, redis: { publish: async () => 0 }, withAuth })).toEqual([]);
  });

  test("staff acting as the customer can move the customer's task", async () => {
    const { taskId } = await seed({ status: "completed", sessionStatus: "idle" });
    const { deps } = interruptDeps();

    const response = await post(
      pool,
      deps,
      taskId,
      { column: "on_hold" },
      ctxFor(userId, teamId, { impersonatedByUserId: otherUserId }),
    );
    expect(response.status).toBe(200);
    expect(await statusOf(taskId)).toBe("on_hold");
  });

  test("a task in another team cannot be moved", async () => {
    const { taskId } = await seed({ status: "completed", teamId });
    const { deps } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(otherUserId, otherTeamId));
    expect(response.status).toBe(403);
    expect(await statusOf(taskId)).toBe("completed");
  });

  test("a talent task is refused: its moves belong to the Marketplace", async () => {
    const { taskId } = await seed({ status: "completed", source: "human" });
    const { deps } = interruptDeps();

    const response = await post(pool, deps, taskId, { column: "on_hold" }, ctxFor(userId, teamId));
    expect(response.status).toBe(400);
    expect(await statusOf(taskId)).toBe("completed");
  });

  test.each([
    { column: "archived" },
    { column: "Done" },
    { column: "running" },
    { column: null },
    {},
  ])("a column this build does not know is refused: %o", async (body) => {
    const { taskId } = await seed();
    const { deps } = interruptDeps();
    const response = await post(pool, deps, taskId, body, ctxFor(userId, teamId));
    expect(response.status).toBe(400);
    expect(await statusOf(taskId)).toBe("completed");
  });

  test("an unknown task answers 404 and writes nothing", async () => {
    const { deps } = interruptDeps();
    const response = await post(pool, deps, randomUUID(), { column: "on_hold" }, ctxFor(userId, teamId));
    expect(response.status).toBe(404);
  });

  test("a non-uuid task id is refused before any query", async () => {
    const { deps } = interruptDeps();
    const response = await post(pool, deps, "not-a-uuid", { column: "on_hold" }, ctxFor(userId, teamId));
    expect(response.status).toBe(400);
  });
});
