import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { AGENT_BOOT_NOTE_KIND_INSTANT_READ } from "@/shared/types/events.ts";
import { persistInstantRead } from "../instant-read.ts";

/**
 * Instant Read now runs beside the turn, so its insert meets lifecycle rows the
 * turn wrote first, and, when it was still being written at prompt time, a
 * slot the turn skipped for it. These run that SQL on real Postgres.
 */
const DB_AVAILABLE = await isDbReachable();
const describeDb = DB_AVAILABLE ? describe : describe.skip;

async function seedSession(pool: PgPool, rows: Array<[number, string, string, Record<string, unknown>]>) {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'ir', $2)`, [teamId, `ir-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `ir-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'ir', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'claude', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  for (const [seq, role, type, content] of rows) {
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, NOW())`,
      [randomUUID(), sessionId, seq, role, type, JSON.stringify(content)],
    );
  }
  return sessionId;
}

const userMessage: [number, string, string, Record<string, unknown>] = [
  1,
  "user",
  "message",
  { type: "message", role: "user", text: "Build a landing page" },
];
const queued: [number, string, string, Record<string, unknown>] = [
  2,
  "system",
  "lifecycle",
  { type: "lifecycle", status: "queued" },
];
const running: [number, string, string, Record<string, unknown>] = [
  3,
  "system",
  "lifecycle",
  { type: "lifecycle", status: "running", runtime_backend: "agent37" },
];

function noteInput(sessionId: string) {
  return {
    id: randomUUID(),
    session_id: sessionId,
    role: "system" as const,
    message_type: "boot_note" as const,
    content: { kind: AGENT_BOOT_NOTE_KIND_INSTANT_READ, text: "Got it.", turn_id: randomUUID() },
    parent_id: null,
    subagent_id: null,
  };
}

describeDb("persistInstantRead beside a running turn (real Postgres)", () => {
  test("lands after the turn's lifecycle rows while the provider has said nothing", async () => {
    const pool = await getTestPool();
    const sessionId = await seedSession(pool, [userMessage, queued, running]);

    const persisted = await persistInstantRead(pool, noteInput(sessionId));

    expect(persisted?.seq).toBe(4);
  });

  test("never lands after provider output in the next slot", async () => {
    const pool = await getTestPool();
    const sessionId = await seedSession(pool, [
      userMessage,
      queued,
      running,
      [4, "assistant", "message", { type: "message", role: "assistant", text: "Here is the plan" }],
    ]);

    expect(await persistInstantRead(pool, noteInput(sessionId))).toBeNull();
  });

  test("takes exactly the slot the turn skipped, above the agent's reply", async () => {
    const pool = await getTestPool();
    const sessionId = await seedSession(pool, [
      userMessage,
      queued,
      running,
      [5, "assistant", "message", { type: "message", role: "assistant", text: "Here is the plan" }],
    ]);

    const persisted = await persistInstantRead(pool, noteInput(sessionId), { kind: "reserved", seq: 4 });

    expect(persisted?.seq).toBe(4);
    const rows = await pool.query<{ seq: number; message_type: string }>(
      `SELECT seq, message_type FROM agent_messages WHERE session_id = $1 ORDER BY seq`,
      [sessionId],
    );
    expect(rows.rows.map((row) => [Number(row.seq), row.message_type])).toEqual([
      [1, "message"],
      [2, "lifecycle"],
      [3, "lifecycle"],
      [4, "boot_note"],
      [5, "message"],
    ]);
    // One note per session, whichever slot a second attempt asks for.
    expect(await persistInstantRead(pool, noteInput(sessionId), { kind: "reserved", seq: 6 })).toBeNull();
  });

  test("a turn stopped before its provider started never gets the note after the stop", async () => {
    const pool = await getTestPool();
    const sessionId = await seedSession(pool, [
      userMessage,
      queued,
      [3, "system", "lifecycle", { type: "lifecycle", status: "interrupted" }],
    ]);

    expect(await persistInstantRead(pool, noteInput(sessionId))).toBeNull();
  });

  test("a skipped note is never written", async () => {
    const pool = await getTestPool();
    const sessionId = await seedSession(pool, [userMessage, queued]);

    expect(await persistInstantRead(pool, noteInput(sessionId), { kind: "skip" })).toBeNull();
    const count = await pool.query(`SELECT count(*)::int AS n FROM agent_messages WHERE session_id = $1`, [sessionId]);
    expect(count.rows[0]?.n).toBe(2);
  });
});

describe("persistInstantRead next-slot race", () => {
  test("a seq lost to a concurrent lifecycle row is retried on the new maximum", async () => {
    const queries: unknown[][] = [];
    const pool = {
      async query(_sql: string, params: unknown[]) {
        queries.push(params);
        // The first insert lost its seq (eligible, ON CONFLICT DO NOTHING); the second lands.
        return {
          rows:
            queries.length === 1
              ? [{ eligible: true, id: null, seq: null, created_at: null }]
              : [{ eligible: true, id: params[0], seq: 5, created_at: new Date() }],
        };
      },
    } as unknown as PgPool;

    const persisted = await persistInstantRead(pool, noteInput(randomUUID()));

    expect(persisted?.seq).toBe(5);
    expect(queries).toHaveLength(2);
  });

  test("a note refused by its guards is not retried", async () => {
    let calls = 0;
    const pool = {
      async query() {
        calls++;
        return { rows: [{ eligible: false, id: null, seq: null, created_at: null }] };
      },
    } as unknown as PgPool;

    expect(await persistInstantRead(pool, noteInput(randomUUID()))).toBeNull();
    expect(calls).toBe(1);
  });

  test("a reserved slot already taken is not retried at another seq", async () => {
    let calls = 0;
    const pool = {
      async query() {
        calls++;
        return { rows: [{ eligible: true, id: null, seq: null, created_at: null }] };
      },
    } as unknown as PgPool;

    expect(await persistInstantRead(pool, noteInput(randomUUID()), { kind: "reserved", seq: 4 })).toBeNull();
    expect(calls).toBe(1);
  });
});
