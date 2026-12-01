import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable } from "../../__tests__/setup.ts";
import { catchUpChatActivity } from "../../agent/session-finalize.ts";

const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

/**
 * Migration 322's session trigger moves the chat's stored Recents activity on
 * `tasks` while the session row is already locked. It must never wait for a
 * chat row another transaction holds: claim, Stop, settlement and delete lock
 * the chat first and then the session, and a waiting bump would deadlock
 * against them. These tests run real concurrent connections.
 */
describeDb("322 activity bump never waits on a locked chat row", () => {
  const teamId = randomUUID();
  const created: string[] = [];

  afterAll(async () => {
    const pool = await getTestPool();
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [created]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  async function seedChat(): Promise<{ taskId: string; sessionId: string }> {
    const pool = await getTestPool();
    if (created.length === 0) {
      await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'm322 locks', $2)`, [
        teamId,
        `m322-l-${teamId}`,
      ]);
    }
    const taskId = randomUUID();
    const sessionId = randomUUID();
    await pool.query(
      `INSERT INTO tasks (id, team_id, title, updated_at) VALUES ($1, $2, 'locks', '2026-01-01T00:00:00Z')`,
      [taskId, teamId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, updated_at)
       VALUES ($1, $2, 'claude', '/tmp', 'running', '2026-01-01T00:00:00Z')`,
      [sessionId, taskId],
    );
    created.push(taskId);
    return { taskId, sessionId };
  }

  async function stored(taskId: string): Promise<Date> {
    const pool = await getTestPool();
    return (await pool.query<{ at: Date }>(`SELECT last_activity_at AS at FROM tasks WHERE id = $1`, [taskId])).rows[0]!
      .at;
  }

  async function sessionAt(sessionId: string): Promise<Date> {
    const pool = await getTestPool();
    return (
      await pool.query<{ at: Date }>(
        `SELECT date_trunc('milliseconds', GREATEST(updated_at, last_message_at)) AS at FROM agent_sessions WHERE id = $1`,
        [sessionId],
      )
    ).rows[0]!.at;
  }

  test("chat row first, then its session, against a live session write: no deadlock", async () => {
    const ids = await seedChat();
    const pool = await getTestPool();
    const a = await pool.connect();
    const b = await pool.connect();
    try {
      await a.query("BEGIN");
      await a.query("SET LOCAL deadlock_timeout = '100ms'");
      await a.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [ids.taskId]);
      // B is a session write (heartbeat, streamed line, status) while A holds the chat row.
      const writer = b
        .query(`UPDATE agent_sessions SET updated_at = now() WHERE id = $1`, [ids.sessionId])
        .then(() => null)
        .catch((error: { code?: string }) => error.code ?? "error");
      await Bun.sleep(150);
      // A now takes the session, the order claim, Stop and settlement use.
      const own = await a
        .query(`UPDATE agent_sessions SET status = 'idle', updated_at = now() WHERE id = $1`, [ids.sessionId])
        .then(() => null)
        .catch((error: { code?: string }) => error.code ?? "error");
      await a.query(own ? "ROLLBACK" : "COMMIT");
      expect(own).toBeNull();
      expect(await writer).toBeNull();
    } finally {
      a.release();
      b.release();
    }
  });

  test("a bump skipped behind a held chat row is carried by the turn-end catch-up", async () => {
    const ids = await seedChat();
    const pool = await getTestPool();
    const holder = await pool.connect();
    try {
      // Lock only, never rewrite the chat row: the worst case for a skip.
      await holder.query("BEGIN");
      await holder.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [ids.taskId]);
      await pool.query(`UPDATE agent_sessions SET status = 'idle', updated_at = now() WHERE id = $1`, [ids.sessionId]);
      await holder.query("COMMIT");
    } finally {
      holder.release();
    }
    const session = await sessionAt(ids.sessionId);
    expect((await stored(ids.taskId)).getTime()).toBeLessThan(session.getTime());

    await catchUpChatActivity(pool, ids.taskId);
    expect((await stored(ids.taskId)).getTime()).toBe(session.getTime());
  });

  test("a transaction that holds the chat row itself never skips its own session write", async () => {
    const ids = await seedChat();
    const pool = await getTestPool();
    const settlement = await pool.connect();
    try {
      // Worker settlement and Stop: chat row first, then the session's final write.
      await settlement.query("BEGIN");
      await settlement.query(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [ids.taskId]);
      await settlement.query(`UPDATE agent_sessions SET status = 'idle', updated_at = now() WHERE id = $1`, [
        ids.sessionId,
      ]);
      await settlement.query("COMMIT");
    } finally {
      settlement.release();
    }
    expect((await stored(ids.taskId)).getTime()).toBe((await sessionAt(ids.sessionId)).getTime());
  });
});
