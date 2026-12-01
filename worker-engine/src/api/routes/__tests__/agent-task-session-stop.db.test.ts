import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { claimAgentSessionForTurn, createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { AgentSessionStatus } from "@/shared/types/events.ts";
import { createAgentTaskSessionHandler } from "../agent-task-session.ts";

/**
 * A Stop aborts the turn at once, but the worker writes `interrupted` only after it has
 * saved the stopped turn's files. In between the session still reads `running`, so a
 * reload used to show the agent working. The chat-open read now says the turn already
 * took a Stop, and only until a later turn starts.
 */

const DB_REACHABLE = await isDbReachable();

describe.skipIf(!DB_REACHABLE)("stop_requested on the chat-open session read", () => {
  let pool: PgPool;
  let taskId: string;
  let ctx: AuthContext;

  async function readSession(): Promise<{ status: AgentSessionStatus | null; stop_requested: boolean }> {
    const handler = createAgentTaskSessionHandler(pool, createAgentSessionStore(pool));
    const res = await handler(new Request(`http://test/agent/tasks/${taskId}/session`), ctx);
    expect(res.status).toBe(200);
    return (await res.json()) as { status: AgentSessionStatus | null; stop_requested: boolean };
  }

  async function createSession(status: AgentSessionStatus, providerOptions: Record<string, unknown>): Promise<string> {
    const id = randomUUID();
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, provider_options)
         VALUES ($1, $2, 'claude', $3, $4, $5::jsonb)`,
      [id, taskId, `/tmp/stop-requested-${id}`, status, JSON.stringify(providerOptions)],
    );
    return id;
  }

  async function appendLifecycle(sessionId: string, seq: number, status: AgentSessionStatus): Promise<void> {
    await createAgentSessionStore(pool).appendMessage({
      id: randomUUID(),
      session_id: sessionId,
      seq,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
  }

  beforeAll(async () => {
    pool = await getTestPool();
    const teamId = randomUUID();
    const userId = randomUUID();
    taskId = randomUUID();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'stop-requested', $2)`, [
      teamId,
      `stop-requested-${teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'stop-requested', $3)`,
      [userId, `stop-requested-${userId}@test.local`, teamId],
    );
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'stop-requested', $2, $3)`, [
      taskId,
      teamId,
      userId,
    ]);
    ctx = {
      userId,
      email: "stop-requested@example.test",
      name: "stop-requested",
      userRole: "user",
      sessionToken: "token",
      teamId,
      teamName: "stop-requested",
      teamRole: "member",
    };
  });

  beforeEach(async () => {
    await pool.query(`DELETE FROM agent_sessions WHERE task_id = $1`, [taskId]);
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM agent_sessions WHERE task_id = $1`, [taskId]);
    await pool.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
  });

  test("a running turn reads stopping from the press until a later turn starts", async () => {
    const sessionId = await createSession("running", { studio_turn_claim_nonce: randomUUID() });
    await appendLifecycle(sessionId, 1, "queued");
    await appendLifecycle(sessionId, 2, "running");
    expect(await readSession()).toMatchObject({ status: "running", stop_requested: false });

    await createAgentSessionStore(pool).recordStop?.(sessionId);
    expect(await readSession()).toMatchObject({ status: "running", stop_requested: true });

    // A question answer resumes the same claim; its fresh `running` lifecycle ends the press.
    await appendLifecycle(sessionId, 3, "running");
    expect(await readSession()).toMatchObject({ status: "running", stop_requested: false });
  });

  test("a turn that starts after the press ends it once the chat's seqs reach two digits", async () => {
    // Seq is BIGINT: "10" must count as later than "2". Read as text, "2" sorted first, so a
    // message sent right after Stop kept reading `stopping` for its whole turn (#4196).
    const sessionId = await createSession("running", { studio_turn_claim_nonce: randomUUID() });
    await appendLifecycle(sessionId, 1, "queued");
    await appendLifecycle(sessionId, 2, "running");
    await createAgentSessionStore(pool).recordStop?.(sessionId);
    expect(await readSession()).toMatchObject({ status: "running", stop_requested: true });

    await appendLifecycle(sessionId, 10, "queued");
    expect(await readSession()).toMatchObject({ status: "running", stop_requested: false });
  });

  test("a new turn claimed after a stopped one never reads stopping, even before its lifecycle lands", async () => {
    const cwdPath = `/tmp/stop-requested-claim-${randomUUID()}`;
    const first = await claimAgentSessionForTurn(pool, { taskId, provider: "claude", cwdPath, turnId: randomUUID() });
    const sessionId = first.session.id;
    await appendLifecycle(sessionId, 1, "queued");
    await appendLifecycle(sessionId, 2, "running");
    await pool.query(`UPDATE agent_sessions SET status = 'running' WHERE id = $1`, [sessionId]);
    await createAgentSessionStore(pool).recordStop?.(sessionId);
    expect(await readSession()).toMatchObject({ status: "running", stop_requested: true });
    await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);

    // The next message claims the session (`queued`) before the route appends its lifecycle.
    const next = await claimAgentSessionForTurn(pool, { taskId, provider: "claude", cwdPath, turnId: randomUUID() });
    expect(next.session.id).toBe(sessionId);
    expect(await readSession()).toMatchObject({ status: "queued", stop_requested: false });
  });

  test("a settled session never reads stopping", async () => {
    const sessionId = await createSession("running", {});
    await appendLifecycle(sessionId, 1, "running");
    await createAgentSessionStore(pool).recordStop?.(sessionId);
    await pool.query(`UPDATE agent_sessions SET status = 'interrupted' WHERE id = $1`, [sessionId]);
    expect(await readSession()).toMatchObject({ status: "interrupted", stop_requested: false });
  });

  test("a press on a session with no claim and no messages still counts and records seq 0", async () => {
    const sessionId = await createSession("idle", {});
    await createAgentSessionStore(pool).recordStop?.(sessionId);
    const row = await pool.query<{ provider_options: Record<string, unknown> }>(
      `SELECT provider_options FROM agent_sessions WHERE id = $1`,
      [sessionId],
    );
    expect(row.rows[0]?.provider_options).toMatchObject({ studio_stop_generation: 1, studio_stop_seq: 0 });
    expect(await readSession()).toMatchObject({ status: "idle", stop_requested: false });
  });
});
