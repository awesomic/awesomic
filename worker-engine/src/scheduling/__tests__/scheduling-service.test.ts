/**
 * DB-backed contract tests for the scheduling store. Skips when no local DB is
 * reachable (the usual local state) and runs in CI. Covers CRUD, the atomic
 * claim+reserve+advance, idempotency, manual fire, and execution lifecycle.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { parseStoredRouteDecision, serializeRouteDecision } from "@/agent/model-capabilities/persistence.ts";
import { resolveRoute } from "@/agent/model-capabilities/resolve-route.ts";
import { revalidateRouteDecision } from "@/agent/model-capabilities/revalidate.ts";
import { acquiredRuntimeRouteFacts, TOOL_CAPABILITY_MCP_SERVER } from "@/agent/route-facts.ts";
import { assertStoredRoutesStillHold } from "@/queue/turn-route-revalidation.ts";
import { ConflictError, ValidationError } from "@/shared/index.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import {
  bindExecutionRouteDecision,
  createSchedulingStore,
  routeDecisionForExecution,
  type SchedulingStore,
  scheduleRouteDecisionInForce,
} from "../scheduling-service.ts";

const DB_AVAILABLE = await isDbReachable();

/**
 * A Terra decision as creation resolves it. GPT-5.6 Terra is what the Weekly
 * LinkedIn audit was saved with before that model retired to GPT-6.1 Terra,
 * the shape whose fire was refused in Production.
 */
function terraDecision(model: "gpt-5.6-terra" | "gpt-6.1-terra") {
  const resolved = resolveRoute({
    provider: "codex",
    model,
    effort: "high",
    facts: {
      providerEnabled: true,
      authAvailable: true,
      runtime: "isolated_sandbox",
      filesystemAuthority: true,
      availableTools: ["workspace_files", "browser_mcp", "studio_docs_mcp", "media_mcp", "quality_mcp", "schedule_mcp"],
    },
  });
  if (resolved.outcome !== "decided") throw new Error(`Expected the ${model} decision to resolve`);
  return resolved;
}

describe.skipIf(!DB_AVAILABLE)("scheduling-service store", () => {
  let pool: PgPool;
  let store: SchedulingStore;
  let teamId: string;
  let userId: string;
  let projectId: string;
  const createdScheduleIds: string[] = [];

  beforeAll(async () => {
    // Creating a schedule now resolves its route, and a route is refused when
    // Studio holds no credential for the provider. The sanitized runner strips
    // real keys on purpose, so the suite declares the fact it depends on rather
    // than the resolver inventing one. A booted worker always has these: both
    // are `requireEnv` boot requirements in shared/config.ts.
    process.env.ANTHROPIC_API_KEY ??= "test-anthropic-key";
    process.env.OPENROUTER_API_KEY ??= "test-openrouter-key";
    process.env.OPENAI_API_KEY ??= "test-openai-key";
    pool = await getTestPool();
    store = createSchedulingStore(pool);
    const u = await pool.query<{ id: string }>(
      `INSERT INTO users (email, password_hash) VALUES ('sched-' || gen_random_uuid() || '@test.local', 'hash') RETURNING id`,
    );
    userId = u.rows[0]!.id;
    const t = await pool.query<{ id: string }>(
      `INSERT INTO teams (name, slug) VALUES ('sched', 'sched-' || gen_random_uuid()) RETURNING id`,
    );
    teamId = t.rows[0]!.id;
    const p = await pool.query<{ id: string }>(
      `INSERT INTO projects (team_id, name, slug, kind, status, created_by)
       VALUES ($1, 'sched', 'sched-' || gen_random_uuid(), 'standard', 'active', $2) RETURNING id`,
      [teamId, userId],
    );
    projectId = p.rows[0]!.id;
  });

  afterAll(async () => {
    if (createdScheduleIds.length > 0) {
      await pool.query(`DELETE FROM scheduled_runs WHERE id = ANY($1)`, [createdScheduleIds]);
    }
    await pool.query(`DELETE FROM projects WHERE id = $1`, [projectId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
  });

  async function makeSchedule(overrides: Record<string, unknown> = {}) {
    const row = await store.create({
      teamId,
      projectId,
      createdBy: userId,
      title: "digest",
      prompt: "summarize yesterday",
      recurrence: { kind: "daily", hour: 9, minute: 0 },
      timezone: "UTC",
      ...overrides,
    });
    createdScheduleIds.push(row.id);
    return row;
  }

  test("does not attach human talent tasks to agent schedules", async () => {
    const schedule = await makeSchedule();
    const task = await pool.query<{ id: string }>(
      `INSERT INTO tasks (title, team_id, project_id, created_by, source)
       VALUES ('Talent task', $1, $2, $3, 'human') RETURNING id`,
      [teamId, projectId, userId],
    );
    const taskId = task.rows[0]?.id;
    if (!taskId) throw new Error("human task seed failed");
    try {
      await expect(store.attachTask(schedule.id, taskId)).rejects.toBeInstanceOf(ConflictError);
      await expect(store.get(schedule.id)).resolves.toMatchObject({ task_id: null });
    } finally {
      await pool.query("DELETE FROM tasks WHERE id = $1", [taskId]);
    }
  });

  /**
   * #1797 criterion 5: the decision is written when the user authors the
   * selection, and what comes back is byte-identically what was decided.
   */
  test("create persists an immutable route decision that round-trips through the parser", async () => {
    const s = await makeSchedule();
    const decision = parseStoredRouteDecision(s.route_decision);
    expect(decision).not.toBeNull();
    expect(decision).toMatchObject({
      outcome: "decided",
      requested: { provider: "claude", model: s.model, effort: "high" },
      effective: { provider: "claude" },
    });
    // Reading the stored value twice must not drift it, and re-reading what the
    // list projected must equal what create returned.
    const reread = await store.get(s.id);
    expect(parseStoredRouteDecision(reread?.route_decision)).toEqual(decision);
  });

  test("a new user-authored model selection writes a new decision; nothing else does", async () => {
    const s = await makeSchedule();
    const before = parseStoredRouteDecision(s.route_decision);

    const renamed = await store.update(s.id, { title: "renamed" }, userId);
    expect(parseStoredRouteDecision(renamed?.route_decision)).toEqual(before);

    const reselected = await store.update(
      s.id,
      { provider: "codex", model: "gpt-6.1-sol", reasoningEffort: "xhigh" },
      userId,
    );
    const after = parseStoredRouteDecision(reselected?.route_decision);
    expect(after).toMatchObject({ requested: { provider: "codex", model: "gpt-6.1-sol", effort: "xhigh" } });
    expect(after).not.toEqual(before);
  });

  /**
   * The #1875 lesson, applied to the new column. One corrupt decision must cost
   * exactly its own schedule. The list path never parses, so a bad row cannot
   * take out its neighbours — and this test is what keeps that a contract
   * rather than an accident of today's implementation.
   */
  test("a malformed stored decision does not break the list for every other schedule", async () => {
    const healthy = await makeSchedule({ title: "healthy" });
    const corrupt = await makeSchedule({ title: "corrupt" });
    await pool.query(`UPDATE scheduled_runs SET route_decision = $2::jsonb WHERE id = $1`, [
      corrupt.id,
      JSON.stringify({ version: 1, route_id: "truncated" }),
    ]);

    const listed = await store.list({ teamId });
    const ids = listed.map((row) => row.id);
    expect(ids).toContain(healthy.id);
    expect(ids).toContain(corrupt.id);
    // The healthy row is still fully usable...
    expect(parseStoredRouteDecision(listed.find((row) => row.id === healthy.id)?.route_decision)).not.toBeNull();
    // ...and the corrupt one fails only when someone actually tries to run it.
    expect(() => parseStoredRouteDecision(listed.find((row) => row.id === corrupt.id)?.route_decision)).toThrow(
      "invalid persisted route decision",
    );
  });

  test("a legacy row with a NULL decision reads as absent, never as an empty decision", async () => {
    const s = await makeSchedule({ title: "legacy" });
    await pool.query(`UPDATE scheduled_runs SET route_decision = NULL WHERE id = $1`, [s.id]);
    const reread = await store.get(s.id);
    expect(reread?.route_decision).toBeNull();
    expect(parseStoredRouteDecision(reread?.route_decision)).toBeNull();
  });

  test("the worker reads a reserved execution's decision back from the database", async () => {
    const s = await makeSchedule({ title: "for-execution" });
    const fire = await store.recordManualFire(s.id, new Date());
    expect(fire).not.toBeNull();
    const decision = await routeDecisionForExecution(pool, fire!.executionId);
    expect(decision).toEqual(parseStoredRouteDecision(s.route_decision));
    expect(await routeDecisionForExecution(pool, "00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  /**
   * The reserved fire replays the route it was reserved on, even when the user
   * edits the schedule before the queued worker turn starts.
   *
   * Reading the decision back through the schedule made this window a real
   * defect: the session is created for the provider that was current at
   * reservation, so revalidating the edited decision against it either accepts
   * a route the turn is not on or rejects a queued turn that was valid.
   */
  test("an edit after reservation does not change what the reserved fire replays", async () => {
    const s = await makeSchedule({ title: "edited-after-claim", model: "claude-sonnet-5-5" });
    const reserved = parseStoredRouteDecision(s.route_decision);
    expect(reserved).not.toBeNull();

    const fire = await store.recordManualFire(s.id, new Date());
    expect(fire).not.toBeNull();

    // Re-authoring the model is the one legitimate way a schedule's stored
    // decision changes.
    const edited = await store.update(s.id, { provider: "codex", model: "gpt-6.1-sol" }, userId);
    const editedDecision = parseStoredRouteDecision(edited?.route_decision);
    expect(editedDecision).not.toBeNull();
    expect(editedDecision).not.toEqual(reserved);

    const replayed = await routeDecisionForExecution(pool, fire!.executionId);
    expect(replayed).toEqual(reserved);
    expect(replayed).not.toEqual(editedDecision);
  });

  test("a claimed fire snapshots the decision inside the claim transaction", async () => {
    const s = await makeSchedule({ title: "claimed-snapshot" });
    const reserved = parseStoredRouteDecision(s.route_decision);
    await pool.query(`UPDATE scheduled_runs SET next_run_at = $2 WHERE id = $1`, [s.id, new Date(Date.now() - 60_000)]);

    const claimed = await store.claimDueSchedules(new Date(), 50);
    const fire = claimed.find((c) => c.schedule.id === s.id);
    expect(fire).toBeDefined();

    await store.update(s.id, { provider: "codex", model: "gpt-6.1-sol" }, userId);
    // claimDueSchedules must freeze the decision the same way it already
    // freezes requested_provider and requested_model on the execution row.
    expect(await routeDecisionForExecution(pool, fire!.executionId)).toEqual(reserved);
  });

  /**
   * The fire of a schedule on a retired model runs the successor, so the
   * execution must not freeze the retired decision: the worker revalidates
   * against that snapshot, and a decision naming GPT-5.6 Terra refused the
   * GPT-6.1 Terra session as `route_receipt_mismatch` on every fire. The fire
   * binds the successor's decision instead, and the worker checks that one.
   */
  test("a retired schedule's fire is revalidated against its successor's decision", async () => {
    const s = await makeSchedule({ title: "retired-model", provider: "codex", model: "gpt-6.1-terra" });
    await pool.query(
      `UPDATE scheduled_runs SET model = 'gpt-5.6-terra', route_decision = $2::jsonb, next_run_at = $3 WHERE id = $1`,
      [s.id, JSON.stringify(serializeRouteDecision(terraDecision("gpt-5.6-terra"))), new Date(Date.now() - 60_000)],
    );
    const facts = (sandboxAcquired: boolean) =>
      acquiredRuntimeRouteFacts({
        provider: "codex",
        sandboxAcquired,
        filesystemPolicyCarried: true,
        deliveredMcpServers: Object.values(TOOL_CAPABILITY_MCP_SERVER),
        env: { OPENAI_API_KEY: "test-key" },
      });
    const session = { sessionProvider: "codex" as const, effectiveModel: "gpt-6.1-terra" };
    const successor = terraDecision("gpt-6.1-terra");

    const claimed = (await store.claimDueSchedules(new Date(), 50)).find((c) => c.schedule.id === s.id);
    const manual = await store.recordManualFire(s.id, new Date(Date.now() + 1_000));
    for (const executionId of [claimed?.executionId, manual?.executionId]) {
      expect(executionId).toBeDefined();
      expect(await routeDecisionForExecution(pool, executionId!)).toBeNull();

      await bindExecutionRouteDecision(pool, executionId!, successor);
      expect(await routeDecisionForExecution(pool, executionId!)).toEqual(successor);
      const input = { scheduledRunExecutionId: executionId!, messageId: crypto.randomUUID(), session };
      await expect(assertStoredRoutesStillHold(pool, { ...input, facts: facts(true) })).resolves.toBe(
        successor.routeId,
      );
      await expect(assertStoredRoutesStillHold(pool, { ...input, facts: facts(false) })).rejects.toMatchObject({
        reason: "runtime_capability_missing",
      });
      // A bound or frozen decision is never replaced.
      await expect(bindExecutionRouteDecision(pool, executionId!, successor)).rejects.toThrow();
    }
  });

  test("an execution reserved before the snapshot column existed reads as absent", async () => {
    const s = await makeSchedule({ title: "pre-snapshot" });
    const fire = await store.recordManualFire(s.id, new Date());
    await pool.query(`UPDATE scheduled_run_executions SET route_decision = NULL WHERE id = $1`, [fire!.executionId]);
    // NULL means "resolve as before" — the legacy path the worker already has.
    // It must never fall back to the schedule's current decision.
    expect(await routeDecisionForExecution(pool, fire!.executionId)).toBeNull();
  });

  /**
   * #1910 blocker B3: `resolveScheduleRouteDecision` refuses creation outright
   * when `resolveRoute` cannot admit the tuple, instead of persisting a
   * schedule that would fail silently on every future fire. This drives the
   * refusal through the real `resolveRoute` (via a cursor model with the
   * provider flag on but no Studio credential for it, so the capability check
   * itself — not the earlier flag gate covered by the "cursor provider create
   * gate" describe block below — is what refuses), and proves the refusal
   * leaves nothing behind: no schedule row, and therefore no execution row
   * either (executions are only ever created from an existing schedule).
   */
  test("a route resolveRoute cannot admit is refused at creation, persisting neither schedule nor execution", async () => {
    const prevFlag = process.env.CURSOR_PROVIDER_ENABLED;
    const prevKey = process.env.CURSOR_API_KEY;
    process.env.CURSOR_PROVIDER_ENABLED = "true";
    // The sanitized test environment never sets this, but assert it explicitly
    // rather than relying on that ambient absence, so the test proves what it
    // claims regardless of who runs it or in what environment.
    delete process.env.CURSOR_API_KEY;
    const title = `refused-route-${crypto.randomUUID()}`;
    try {
      let caught: unknown;
      try {
        await store.create({
          teamId,
          projectId,
          createdBy: userId,
          title,
          prompt: "should never route",
          model: "cursor/gemini-3.8-flash-high",
          recurrence: { kind: "daily", hour: 9, minute: 0 },
          timezone: "UTC",
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      expect((caught as ValidationError).message).toMatch(/cannot be scheduled right now/);
      // The typed route refusal reason travels on the error, not just a string.
      expect((caught as ValidationError).fields.model).toBe("auth_unavailable");

      const schedules = await pool.query(`SELECT id FROM scheduled_runs WHERE title = $1`, [title]);
      expect(schedules.rows).toHaveLength(0);
      const executions = await pool.query(
        `SELECT e.id FROM scheduled_run_executions e
           JOIN scheduled_runs s ON s.id = e.scheduled_run_id
          WHERE s.title = $1`,
        [title],
      );
      expect(executions.rows).toHaveLength(0);
    } finally {
      if (prevFlag === undefined) delete process.env.CURSOR_PROVIDER_ENABLED;
      else process.env.CURSOR_PROVIDER_ENABLED = prevFlag;
      if (prevKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevKey;
    }
  });

  test("create computes next_run_at and persists recurrence as an object", async () => {
    const s = await makeSchedule();
    expect(s.status).toBe("active");
    expect(s.model).toBe("claude-sonnet-5-5");
    expect(s.reasoning_effort).toBe("high");
    expect(s.recurrence).toEqual({ kind: "daily", hour: 9, minute: 0 });
    expect(s.next_run_at).toBeInstanceOf(Date);
    expect(s.run_count).toBe(0);
  });

  test("create derives provider from explicit model and stores effort", async () => {
    const s = await makeSchedule({ model: "gpt-6.1-sol", reasoningEffort: "xhigh" });
    expect(s.provider).toBe("codex");
    expect(s.model).toBe("gpt-6.1-sol");
    expect(s.reasoning_effort).toBe("xhigh");
  });

  test("create rejects an interval below the minimum", async () => {
    await expect(
      store.create({
        teamId,
        projectId,
        createdBy: userId,
        title: "spam",
        prompt: "x",
        recurrence: { kind: "interval", everyMinutes: 1 },
      }),
    ).rejects.toThrow();
  });

  test("list is team-scoped and filters by status; get/update/pause/resume", async () => {
    const s = await makeSchedule({ title: "list-me" });
    const listed = await store.list({ teamId });
    expect(listed.some((r) => r.id === s.id)).toBe(true);

    const updated = await store.update(
      s.id,
      { title: "renamed", recurrence: { kind: "interval", everyMinutes: 30 } },
      userId,
    );
    expect(updated?.title).toBe("renamed");
    expect(updated?.recurrence).toEqual({ kind: "interval", everyMinutes: 30 });

    const paused = await store.pause(s.id);
    expect(paused?.status).toBe("paused");
    const active = await store.list({ teamId, status: "active" });
    expect(active.some((r) => r.id === s.id)).toBe(false);

    const resumed = await store.resume(s.id);
    expect(resumed?.status).toBe("active");
    expect(resumed?.next_run_at).toBeInstanceOf(Date);
  });

  test("claimDueSchedules claims only due+active rows, reserves one execution, and advances", async () => {
    // Force a due schedule by backdating next_run_at into the past.
    const due = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 } });
    await pool.query(`UPDATE scheduled_runs SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [due.id]);
    const future = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 } });
    await pool.query(`UPDATE scheduled_runs SET next_run_at = NOW() + INTERVAL '1 hour' WHERE id = $1`, [future.id]);

    const claimed = await store.claimDueSchedules(new Date(), 10);
    const ids = claimed.map((c) => c.schedule.id);
    expect(ids).toContain(due.id);
    expect(ids).not.toContain(future.id);

    const after = await store.get(due.id);
    expect(after?.run_count).toBe(1);
    expect(after?.next_run_at?.getTime() ?? 0).toBeGreaterThan(Date.now());

    // Idempotency: the reserved window's execution is unique — a re-claim of the
    // same instant cannot create a duplicate. Re-running the claim now yields no
    // new fire for `due` (next_run_at already advanced to the future).
    const again = await store.claimDueSchedules(new Date(), 10);
    expect(again.map((c) => c.schedule.id)).not.toContain(due.id);
  });

  test("a schedule weeks behind fires once and jumps to its next future slot, not the next missed one", async () => {
    // A daily schedule whose slot was 30 days ago (the scheduler was off): the
    // old advance stepped one missed day per tick, replaying ~30 runs.
    const behind = await makeSchedule({ recurrence: { kind: "cron", expression: "0 9 * * *" } });
    await pool.query(`UPDATE scheduled_runs SET next_run_at = NOW() - INTERVAL '30 days' WHERE id = $1`, [behind.id]);

    const first = await store.claimDueSchedules(new Date(), 50);
    expect(first.filter((c) => c.schedule.id === behind.id)).toHaveLength(1);
    const after = await store.get(behind.id);
    expect(after?.next_run_at?.getTime() ?? 0).toBeGreaterThan(Date.now());
    expect(after?.next_run_at?.getTime() ?? 0).toBeLessThanOrEqual(Date.now() + 24 * 60 * 60 * 1000);

    const second = await store.claimDueSchedules(new Date(), 50);
    expect(second.map((c) => c.schedule.id)).not.toContain(behind.id);
  });

  test("one-shot (max_runs=1) completes after firing", async () => {
    const once = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 }, maxRuns: 1 });
    await pool.query(`UPDATE scheduled_runs SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [once.id]);
    await store.claimDueSchedules(new Date(), 10);
    const after = await store.get(once.id);
    expect(after?.status).toBe("completed");
    expect(after?.next_run_at).toBeNull();
  });

  describe("skipExecutionAndRefund gives back a run a Free member's skipped fire was counted for", () => {
    async function claimNow(id: string) {
      await pool.query(`UPDATE scheduled_runs SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [id]);
      const fires = await store.claimDueSchedules(new Date(), 50);
      const fire = fires.find((f) => f.schedule.id === id);
      expect(fire?.countedRun).toBe(true);
      return fire!;
    }

    test("decrements run_count and never below zero, leaving last_run_at alone", async () => {
      const s = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 } });
      const first = await claimNow(s.id);
      const claimed = await store.get(s.id);
      expect(claimed?.run_count).toBe(1);
      const second = await claimNow(s.id);
      // The second claim is what moves last_run_at and next_run_at, so the
      // refund is measured against the state it has to leave alone.
      const beforeRefunds = await store.get(s.id);
      await store.skipExecutionAndRefund(first.executionId, "no plan", s.id);
      await store.skipExecutionAndRefund(second.executionId, "no plan", s.id);
      const after = await store.get(s.id);
      expect(after?.run_count).toBe(0);
      expect(after?.status).toBe("active");
      expect(after?.last_run_at?.getTime()).toBe(beforeRefunds?.last_run_at?.getTime());
      expect(after?.next_run_at?.getTime()).toBe(beforeRefunds?.next_run_at?.getTime());
    });

    test("reopens a schedule the skipped fire completed by reaching max_runs", async () => {
      const s = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 }, maxRuns: 1 });
      const fire = await claimNow(s.id);
      expect((await store.get(s.id))?.status).toBe("completed");
      await store.skipExecutionAndRefund(fire.executionId, "no plan", s.id);
      const after = await store.get(s.id);
      expect(after?.status).toBe("active");
      expect(after?.run_count).toBe(0);
      expect(after?.next_run_at?.getTime() ?? 0).toBeGreaterThan(Date.now());
    });

    test("a one-off whose only slot has passed stays completed", async () => {
      const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      const s = await makeSchedule({ recurrence: { kind: "once", runAt }, maxRuns: 1 });
      await pool.query(
        `UPDATE scheduled_runs SET recurrence = jsonb_build_object('kind', 'once', 'runAt', (NOW() - INTERVAL '1 minute')::text) WHERE id = $1`,
        [s.id],
      );
      const fire = await claimNow(s.id);
      await store.skipExecutionAndRefund(fire.executionId, "no plan", s.id);
      const after = await store.get(s.id);
      expect(after?.status).toBe("completed");
      expect(after?.next_run_at).toBeNull();
      expect(after?.run_count).toBe(0);
    });

    test("a paused schedule stays paused; only its counter changes", async () => {
      const s = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 } });
      const fire = await claimNow(s.id);
      await store.pause(s.id);
      await store.skipExecutionAndRefund(fire.executionId, "no plan", s.id);
      const after = await store.get(s.id);
      expect(after?.status).toBe("paused");
      expect(after?.run_count).toBe(0);
    });

    test("run-now does not count a run, so it says there is nothing to give back", async () => {
      const s = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 } });
      const fire = await store.recordManualFire(s.id, new Date());
      expect(fire?.countedRun).toBe(false);
      expect((await store.get(s.id))?.run_count).toBe(0);
    });
  });

  test("execution lifecycle: enqueued → completed snapshot, and listExecutions", async () => {
    const s = await makeSchedule({ recurrence: { kind: "interval", everyMinutes: 60 } });
    await pool.query(`UPDATE scheduled_runs SET next_run_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [s.id]);
    const [fire] = await store.claimDueSchedules(new Date(), 10);
    expect(fire).toBeDefined();

    const t = await pool.query<{ id: string }>(
      `INSERT INTO tasks (title, team_id, created_by, project_id) VALUES ('t', $1, $2, $3) RETURNING id`,
      [teamId, userId, projectId],
    );
    const taskId = t.rows[0]!.id;
    const sess = await pool.query<{ id: string }>(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES (gen_random_uuid(), $1, 'claude', '/tmp/x', 'queued') RETURNING id`,
      [taskId],
    );
    const sessionId = sess.rows[0]!.id;
    const msg = await pool.query<{ id: string }>(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES (gen_random_uuid(), $1, 1, 'user', 'message', '{"type":"message","role":"user","text":"hi"}'::jsonb) RETURNING id`,
      [sessionId],
    );

    await store.markExecutionEnqueued(fire!.executionId, {
      taskId,
      messageId: msg.rows[0]!.id,
      agentSessionId: sessionId,
    });
    await store.completeExecution(fire!.executionId, {
      status: "succeeded",
      costUsd: 0.0421,
      inputTokens: 1234,
      outputTokens: 567,
      model: "claude-opus-4-8",
      reasoningEffort: "high",
      effectiveProvider: "cursor",
      effectiveModel: "claude-opus-4-8",
      costAttribution: "globally_reconciled",
    });

    const execs = await store.listExecutions(s.id, { limit: 10 });
    expect(execs).toHaveLength(1);
    expect(execs[0]!.status).toBe("succeeded");
    expect(execs[0]!.cost_usd).toBeCloseTo(0.0421, 4);
    expect(execs[0]!.model).toBe("claude-opus-4-8");
    expect(execs[0]!.requested_provider).toBe("claude");
    expect(execs[0]!.requested_model).toBe("claude-sonnet-5-5");
    expect(execs[0]!.effective_provider).toBe("cursor");
    expect(execs[0]!.effective_model).toBe("claude-opus-4-8");
    expect(execs[0]!.cost_attribution).toBe("globally_reconciled");
    expect(execs[0]!.reasoning_effort).toBe("high");
    expect(execs[0]!.input_tokens).toBe(1234);
    expect(execs[0]!.task_id).toBe(taskId);

    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
  });

  /**
   * #1910 blocker B2: the scheduled-fire revalidation composition that
   * `agent-worker.ts` runs before admitting a provider
   * (`routeDecisionForExecution` → `acquiredRuntimeRouteFacts` →
   * `revalidateRouteDecision`, around the `routeDecisionForExecution` call
   * site), driven end to end through the REAL functions against a REAL
   * reserved execution — no mocked-to-null stand-ins.
   *
   * What this DOES cover: that composition refuses a stored decision when the
   * runtime actually acquired cannot meet what it was admitted for (isolated
   * sandbox not acquired, filesystem policy not carried, a required MCP tool
   * not delivered), and admits it when the acquired runtime does meet it.
   *
   * What this DOES NOT cover: `agent-worker.ts`'s own surrounding control flow
   * — this suite never boots the worker, never enqueues a job, and does not
   * exercise the `if (payload.scheduledRunExecutionId && deps.pool)` branch or
   * the `throw new RouteUnavailableError(...)` call site itself. It exercises
   * `revalidateRouteDecision` and `acquiredRuntimeRouteFacts` directly, with
   * inputs shaped exactly the way that call site builds them, and reads the
   * decision back from the database the same way the worker does (via
   * `routeDecisionForExecution`) rather than constructing one in memory.
   */
  describe("scheduled-fire revalidation composition (real decision + real facts)", () => {
    // A delivered superset of every contract tool can never fail a
    // requirement, so this is the "everything worked" baseline the negative
    // cases each narrow from.
    const ALL_MCP_SERVERS = Object.values(TOOL_CAPABILITY_MCP_SERVER);

    /**
     * Create a real schedule, manually fire it, and read its reserved
     * execution's decision back from the database exactly as
     * `agent-worker.ts` does. `useVercelSandbox` controls only the runtime
     * class asserted at CREATION time (`creationRouteFacts`); it is restored
     * immediately after creation so it cannot leak into other tests or affect
     * anything read afterwards.
     */
    async function reservedDecisionFor(useVercelSandbox: boolean, title: string) {
      const prevSandboxFlag = process.env.USE_VERCEL_SANDBOX;
      process.env.USE_VERCEL_SANDBOX = useVercelSandbox ? "true" : "false";
      let schedule: Awaited<ReturnType<typeof makeSchedule>>;
      try {
        schedule = await makeSchedule({ title });
      } finally {
        if (prevSandboxFlag === undefined) delete process.env.USE_VERCEL_SANDBOX;
        else process.env.USE_VERCEL_SANDBOX = prevSandboxFlag;
      }
      const fire = await store.recordManualFire(schedule.id, new Date());
      expect(fire).not.toBeNull();
      const decision = await routeDecisionForExecution(pool, fire!.executionId);
      expect(decision).not.toBeNull();
      return decision!;
    }

    test("admits when the acquired runtime meets every requirement the stored decision has", async () => {
      const decision = await reservedDecisionFor(false, "revalidate-admitted");
      expect(decision.requirements.runtime).toBe("host");

      const facts = acquiredRuntimeRouteFacts({
        provider: "claude",
        sandboxAcquired: false,
        filesystemPolicyCarried: true,
        deliveredMcpServers: ALL_MCP_SERVERS,
      });
      expect(revalidateRouteDecision(decision, facts)).toEqual({ outcome: "admitted", decision });
    });

    test("refuses when the isolated sandbox the decision requires was not acquired", async () => {
      const decision = await reservedDecisionFor(true, "revalidate-no-sandbox");
      expect(decision.requirements.runtime).toBe("isolated_sandbox");

      const facts = acquiredRuntimeRouteFacts({
        provider: "claude",
        sandboxAcquired: false, // the worker only got a host runtime this time
        filesystemPolicyCarried: true,
        deliveredMcpServers: ALL_MCP_SERVERS,
      });
      const result = revalidateRouteDecision(decision, facts);
      expect(result).toMatchObject({ outcome: "unavailable", reason: "runtime_capability_missing" });
      // No substituted route: an unavailable result never carries an `effective` to run instead.
      expect(result).not.toHaveProperty("effective");
    });

    test("refuses when the acquired turn is not carrying a filesystem policy", async () => {
      const decision = await reservedDecisionFor(false, "revalidate-no-fs-policy");
      expect(decision.requirements.filesystemAuthority).toBe(true);

      const facts = acquiredRuntimeRouteFacts({
        provider: "claude",
        sandboxAcquired: false,
        filesystemPolicyCarried: false, // Studio derived no server-owned policy for this turn
        deliveredMcpServers: ALL_MCP_SERVERS,
      });
      expect(revalidateRouteDecision(decision, facts)).toMatchObject({
        outcome: "unavailable",
        reason: "filesystem_confinement_unavailable",
      });
    });

    test("refuses when a required MCP tool was not delivered to the turn", async () => {
      const decision = await reservedDecisionFor(false, "revalidate-missing-tool");
      expect(decision.requirements.tools.length).toBeGreaterThan(0);

      const requiredButMissing = decision.requirements.tools[0]!;
      const deliveredMcpServers = ALL_MCP_SERVERS.filter(
        (server) => server !== TOOL_CAPABILITY_MCP_SERVER[requiredButMissing],
      );
      const facts = acquiredRuntimeRouteFacts({
        provider: "claude",
        sandboxAcquired: false,
        filesystemPolicyCarried: true,
        deliveredMcpServers,
      });
      expect(revalidateRouteDecision(decision, facts)).toMatchObject({
        outcome: "unavailable",
        reason: "mcp_tool_missing",
      });
    });
  });
});

// No DB needed: the cursor gate throws before any INSERT (a `cursor/` model
// infers provider=cursor even with no explicit provider, so this is the
// create-time half of the flag enforcement — the fire-time half lives in
// startScheduledTurn via assertCursorTurnAllowed).
describe("scheduling-service — cursor provider create gate", () => {
  const prev = process.env.CURSOR_PROVIDER_ENABLED;
  const stubPool = { query: async () => ({ rows: [] }) } as unknown as PgPool;
  afterEach(() => {
    if (prev === undefined) delete process.env.CURSOR_PROVIDER_ENABLED;
    else process.env.CURSOR_PROVIDER_ENABLED = prev;
  });

  test("rejects a model-inferred cursor schedule while the flag is off", async () => {
    delete process.env.CURSOR_PROVIDER_ENABLED;
    const store = createSchedulingStore(stubPool);
    await expect(
      store.create({
        teamId: "team-1",
        createdBy: "user-1",
        title: "x",
        prompt: "y",
        model: "cursor/gemini-3.8-flash-high",
        recurrence: { kind: "daily", hour: 9, minute: 0 },
      }),
    ).rejects.toThrow(/not enabled|not available/i);
  });
});

describe("scheduleRouteDecisionInForce", () => {
  test("a schedule on a retired model runs on no stored decision", () => {
    const route_decision = serializeRouteDecision(terraDecision("gpt-5.6-terra"));
    expect(scheduleRouteDecisionInForce({ model: "gpt-5.6-terra", route_decision })).toBeNull();
    expect(scheduleRouteDecisionInForce({ model: " gpt-5.6-terra ", route_decision })).toBeNull();
  });

  test("a schedule on a current model keeps its stored decision verbatim", () => {
    const route_decision = { opaque: true };
    expect(scheduleRouteDecisionInForce({ model: "gpt-6.1-terra", route_decision })).toBe(route_decision);
    expect(scheduleRouteDecisionInForce({ model: "gpt-6.1-terra", route_decision: null })).toBeNull();
  });
});
