/**
 * Sibling tests for calls-store — Feature 16, Reqs 2.5, 4.4, 4.5.
 *
 * Covers the atomic INSERT-with-count rate limit (R-12, R-14), orchestrator
 * call exclusion from the cap, and team_id resolution.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";

import { getTestPool, isDbReachable, type PgPool, teardownPool } from "../../__tests__/setup.ts";
import { finalizeCall, recordOrchestratorCall, reserveCall, resolveTeamId } from "../calls-store.ts";

const DB_AVAILABLE = await isDbReachable();

async function makeRun(
  pool: PgPool,
  opts: { teamId?: string | null } = {},
): Promise<{ runId: string; taskId: string }> {
  const taskInsert = await pool.query<{ id: string }>(
    `INSERT INTO tasks (id, team_id) VALUES (gen_random_uuid(), $1) RETURNING id`,
    [opts.teamId ?? null],
  );
  const taskId = taskInsert.rows[0]!.id;
  const runInsert = await pool.query<{ id: string }>(
    `INSERT INTO runs (id, task_id, status, idempotency_key, role)
     VALUES (gen_random_uuid(), $1, 'accepted', 'k-' || gen_random_uuid()::text, 'agentic')
     RETURNING id`,
    [taskId],
  );
  return { runId: runInsert.rows[0]!.id, taskId };
}

describe.skipIf(!DB_AVAILABLE)("calls-store — Reqs 2.5, 4.4, 4.5", () => {
  let pool: PgPool;
  const createdTaskIds: string[] = [];
  const createdRunIds: string[] = [];

  beforeAll(async () => {
    pool = await getTestPool();
  });

  afterAll(async () => {
    await teardownPool();
  });

  afterEach(async () => {
    if (createdRunIds.length > 0) {
      await pool.query(`DELETE FROM runs WHERE id = ANY($1::uuid[])`, [createdRunIds]);
      createdRunIds.length = 0;
    }
    if (createdTaskIds.length > 0) {
      await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [createdTaskIds]);
      createdTaskIds.length = 0;
    }
  });

  test("Req 4.5 — first 2 reservations succeed; 3rd returns null + inserts rate_limited row", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    const id1 = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "q1" });
    const id2 = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "q2" });
    const id3 = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "q3" });

    expect(id1).not.toBeNull();
    expect(id2).not.toBeNull();
    expect(id3).toBeNull();

    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM rag_template_calls WHERE run_id = $1 AND role = 'ux_designer' ORDER BY called_at`,
      [runId],
    );
    expect(rows.map((r) => r.status)).toEqual(["ok", "ok", "rate_limited"]);
  });

  test("Req 4.5 — different roles each get their own cap", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "ux1" });
    await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "ux2" });
    const ux3 = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "ux3" });
    expect(ux3).toBeNull();

    // ui_designer should still have full cap.
    const ui1 = await reserveCall(pool, { runId, role: "ui_designer", phase: "ui_design", query: "ui1" });
    const ui2 = await reserveCall(pool, { runId, role: "ui_designer", phase: "ui_design", query: "ui2" });
    expect(ui1).not.toBeNull();
    expect(ui2).not.toBeNull();
  });

  test("Req 4.5 — empty results count toward cap (status='empty')", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    const id1 = await reserveCall(pool, { runId, role: "content_strategy", phase: "content_strategy", query: "q1" });
    expect(id1).not.toBeNull();
    await finalizeCall(pool, id1!, "empty", []);

    const id2 = await reserveCall(pool, { runId, role: "content_strategy", phase: "content_strategy", query: "q2" });
    expect(id2).not.toBeNull();
    await finalizeCall(pool, id2!, "empty", []);

    const id3 = await reserveCall(pool, { runId, role: "content_strategy", phase: "content_strategy", query: "q3" });
    expect(id3).toBeNull();
  });

  test("R-12, R-14 — concurrent reservations: only AGENT_RATE_LIMIT succeed", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    const attempts = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: `concurrent-${i}` }),
      ),
    );
    const succeeded = attempts.filter((id) => id !== null);
    expect(succeeded.length).toBe(2);

    const { rows } = await pool.query<{ status: string }>(
      `SELECT status FROM rag_template_calls WHERE run_id = $1 AND role = 'ux_designer'`,
      [runId],
    );
    const okCount = rows.filter((r) => r.status === "ok").length;
    expect(okCount).toBe(2);
  });

  test("Req 4.5 — orchestrator call bypasses rate limit (recordOrchestratorCall)", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    // Two normal agent calls — saturate the cap.
    const id1 = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "ux1" });
    const id2 = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "ux2" });
    expect(id1).not.toBeNull();
    expect(id2).not.toBeNull();

    // Orchestrator should still succeed.
    const orcId = await recordOrchestratorCall(pool, { runId, phase: "template_match", query: "brief text" });
    expect(orcId).toBeDefined();

    const { rows } = await pool.query<{ count: string }>(
      `SELECT COUNT(*) AS count FROM rag_template_calls WHERE run_id = $1 AND role = 'orchestrator'`,
      [runId],
    );
    expect(rows[0]?.count).toBe("1");
  });

  test("Req 4.5 — reserveCall with role='orchestrator' throws (caller must use recordOrchestratorCall)", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    let threw = false;
    try {
      await reserveCall(pool, { runId, role: "orchestrator", phase: "template_match", query: "q" });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
  });

  test("Req 2.5 — finalizeCall updates status + completed_at + results", async () => {
    const { runId, taskId } = await makeRun(pool);
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    const id = await reserveCall(pool, { runId, role: "ux_designer", phase: "ux_design", query: "q" });
    expect(id).not.toBeNull();

    await finalizeCall(pool, id!, "ok", [{ slug: "crm-dashboard", similarity: 0.91 }]);

    const { rows } = await pool.query<{ status: string; results: unknown; completed_at: Date | null }>(
      `SELECT status, results, completed_at FROM rag_template_calls WHERE id = $1`,
      [id],
    );
    expect(rows[0]?.status).toBe("ok");
    expect(rows[0]?.completed_at).not.toBeNull();
    const results = typeof rows[0]?.results === "string" ? JSON.parse(rows[0].results as string) : rows[0]?.results;
    expect(results).toEqual([{ slug: "crm-dashboard", similarity: 0.91 }]);
  });

  test("Req 4.4 — resolveTeamId joins runs → tasks → team_id", async () => {
    // Find any existing team to use.
    const teamRow = await pool.query<{ id: string }>(`SELECT id FROM teams LIMIT 1`);
    const teamId = teamRow.rows[0]?.id ?? null;

    const { runId, taskId } = await makeRun(pool, { teamId });
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    const resolved = await resolveTeamId(pool, runId);
    expect(resolved).toBe(teamId);
  });

  test("Req 4.4 — resolveTeamId returns null for solo / pre-auth tasks (team_id = NULL)", async () => {
    const { runId, taskId } = await makeRun(pool, { teamId: null });
    createdRunIds.push(runId);
    createdTaskIds.push(taskId);

    const resolved = await resolveTeamId(pool, runId);
    expect(resolved).toBeNull();
  });
});
