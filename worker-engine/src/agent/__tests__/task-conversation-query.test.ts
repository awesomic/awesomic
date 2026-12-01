import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { brokeredMcpMediaUsageIdempotencyKey } from "@/monitoring/mcp-usage-extractor.ts";
import { getTestPool, isDbReachable, type PgPool } from "../../__tests__/setup.ts";
import {
  decodeTaskConversationCursor,
  encodeTaskConversationCursor,
  loadTaskConversationRows,
  parseTaskConversationIncludeAuthor,
  parseTaskConversationIncludeToolCalls,
  parseTaskConversationLimit,
  TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM,
  TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM,
} from "../task-conversation-query.ts";

const DB_AVAILABLE = await isDbReachable();

describe("task conversation cursor and bounds", () => {
  const taskId = randomUUID();
  const key = {
    sessionCreatedAt: new Date("2026-07-20T10:00:00.000Z"),
    sessionId: randomUUID(),
    messageSeq: "42",
    messageId: randomUUID(),
  };

  test("round-trips an opaque cursor bound to one task", () => {
    const cursor = encodeTaskConversationCursor(taskId, key);
    expect(cursor).not.toContain(taskId);
    expect(decodeTaskConversationCursor(cursor, taskId)).toEqual(key);
    expect(() => decodeTaskConversationCursor(cursor, randomUUID())).toThrow(/same task/i);
  });

  test("rejects malformed and tampered cursor payloads", () => {
    expect(() => decodeTaskConversationCursor("not_base64***", taskId)).toThrow(/cursor/i);
    const cursor = encodeTaskConversationCursor(taskId, key);
    const tampered = `${cursor.slice(0, -1)}${cursor.endsWith("A") ? "B" : "A"}`;
    expect(() => decodeTaskConversationCursor(tampered, taskId)).toThrow(/cursor/i);
  });

  test("uses a 200 default and enforces a hard 500 maximum", () => {
    expect(parseTaskConversationLimit(null)).toBe(200);
    expect(parseTaskConversationLimit("1")).toBe(1);
    expect(parseTaskConversationLimit("500")).toBe(500);
    for (const raw of ["0", "501", "2.5", "nope"]) {
      expect(() => parseTaskConversationLimit(raw)).toThrow(/limit/i);
    }
  });

  test("accepts only one exact include_author=true opt-in", () => {
    expect(TASK_CONVERSATION_INCLUDE_AUTHOR_QUERY_PARAM).toBe("include_author");
    expect(parseTaskConversationIncludeAuthor([])).toBe(false);
    expect(parseTaskConversationIncludeAuthor(["true"])).toBe(true);

    for (const raw of [["false"], ["1"], ["TRUE"], [""], ["true", "true"]]) {
      expect(() => parseTaskConversationIncludeAuthor(raw)).toThrow(/include_author/i);
    }
  });

  test("accepts only one exact include_tool_calls=true opt-in", () => {
    expect(TASK_CONVERSATION_INCLUDE_TOOL_CALLS_QUERY_PARAM).toBe("include_tool_calls");
    expect(parseTaskConversationIncludeToolCalls([])).toBe(false);
    expect(parseTaskConversationIncludeToolCalls(["true"])).toBe(true);

    for (const raw of [["false"], ["1"], [""], ["true", "true"]]) {
      expect(() => parseTaskConversationIncludeToolCalls(raw)).toThrow(/include_tool_calls/i);
    }
  });

  test("executes one bounded query and never asks Postgres for an unbounded history", async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params?: unknown[]) => {
        calls.push({ sql, params });
        return { rows: [] };
      },
    } as unknown as PgPool;

    await loadTaskConversationRows(pool, { taskId, limit: 25 });

    expect(calls).toHaveLength(1);
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("LIMIT");
    expect(calls[0]?.params).toContain(26);
    expect(sql).toContain("s.task_id = $1");
    expect(sql).toContain("s.resume_attempts > 0");
    expect(sql).toContain("'public_receipt', s.public_receipt");
    expect(sql).not.toContain("s.receipt");
    const candidateIndex = sql.indexOf("candidate_messages AS MATERIALIZED");
    const candidateLimitIndex = sql.indexOf("LIMIT $5", candidateIndex);
    const firstLateralIndex = sql.indexOf("LEFT JOIN LATERAL");
    expect(candidateIndex).toBeGreaterThan(-1);
    expect(candidateLimitIndex).toBeGreaterThan(candidateIndex);
    expect(firstLateralIndex).toBeGreaterThan(candidateLimitIndex);
    for (const privateField of [
      "provider_session_id",
      "provider_options",
      "codex_usage_cumulative",
      "requested_model",
      "failure_count",
      "turn_count",
      "billing",
      "spend",
    ]) {
      expect(sql).not.toContain(privateField);
    }
  });
});

describe.skipIf(!DB_AVAILABLE)("task conversation ordered DB loader", () => {
  let pool: PgPool;
  let teamId: string;
  let userId: string;
  let taskId: string;
  let emptyTaskId: string;
  let bootTaskId: string;
  let receiptTaskId: string;
  let oldSessionA: string;
  let oldSessionB: string;
  let activeSession: string;
  let bootSession: string;
  let receiptSession: string;
  let firstReceiptTurnId: string;
  let secondReceiptTurnId: string;

  beforeAll(async () => {
    pool = await getTestPool();
    teamId = randomUUID();
    userId = randomUUID();
    taskId = randomUUID();
    emptyTaskId = randomUUID();
    bootTaskId = randomUUID();
    receiptTaskId = randomUUID();
    oldSessionA = "00000000-0000-4000-8000-000000000010";
    oldSessionB = "00000000-0000-4000-8000-000000000020";
    activeSession = "00000000-0000-4000-8000-000000000030";
    bootSession = randomUUID();
    receiptSession = randomUUID();
    firstReceiptTurnId = randomUUID();
    secondReceiptTurnId = randomUUID();

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'history', $2)`, [teamId, `history-${teamId}`]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'history', $3)`,
      [userId, `history-${userId}@test.local`, teamId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by) VALUES
       ($1, 'history', $3, $4),
       ($2, 'empty history', $3, $4),
       ($5, 'boot history', $3, $4),
       ($6, 'receipt history', $3, $4)`,
      [taskId, emptyTaskId, teamId, userId, bootTaskId, receiptTaskId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, created_at) VALUES
       ($1, $4, 'claude', '/tmp/a', 'archived', '2026-07-20T10:00:00Z'),
       ($2, $4, 'codex', '/tmp/b', 'archived', '2026-07-20T10:00:00Z'),
       ($3, $4, 'opencode', '/tmp/c', 'idle', '2026-07-20T11:00:00Z'),
       ($5, $6, 'cursor', '/tmp/boot', 'idle', '2026-07-20T12:00:00Z'),
       ($7, $8, 'cursor', '/tmp/receipt', 'idle', '2026-07-20T13:00:00Z')`,
      [oldSessionA, oldSessionB, activeSession, taskId, bootSession, bootTaskId, receiptSession, receiptTaskId],
    );
    for (const [sessionId, prefix] of [
      [oldSessionA, "a"],
      [oldSessionB, "b"],
      [activeSession, "c"],
    ] as const) {
      for (let seq = 1; seq <= 3; seq += 1) {
        await insertMessage(pool, sessionId, seq, `${prefix}${seq}`);
      }
    }
    await pool.query(
      `INSERT INTO agent_messages
         (id, session_id, seq, role, message_type, content, created_at)
       VALUES ($1, $2, 1, 'system', 'boot_note', $3::jsonb, '2026-07-20T12:00:01Z')`,
      [
        randomUUID(),
        bootSession,
        JSON.stringify({ kind: "instant_read", text: "Got it — reading now.", turn_id: randomUUID() }),
      ],
    );
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at) VALUES
       ($1, $3, 1, 'user', 'message', $5::jsonb, '2026-07-20T13:00:01Z'),
       ($2, $3, 2, 'assistant', 'message', $6::jsonb, '2026-07-20T13:00:02Z'),
       ($4, $3, 3, 'user', 'message', $5::jsonb, '2026-07-20T13:00:03Z')`,
      [
        firstReceiptTurnId,
        randomUUID(),
        receiptSession,
        secondReceiptTurnId,
        JSON.stringify({ type: "message", role: "user", text: "Make an image" }),
        JSON.stringify({ type: "message", role: "assistant", text: "Done" }),
      ],
    );
    await pool.query(
      `INSERT INTO usage_records
         (session_id, user_id, team_id, type, model, input_tokens, output_tokens, cost_usd, cost_usd_source, funding_source, idempotency_key)
       VALUES
         ($1, $2, $3, 'image_gen', 'google/gemini-3-pro-image', 0, 0, 0.04, 'provider', 'studio', $4),
         ($1, $2, $3, 'image_gen', 'attacker/native-tool-result', 0, 0, 9.99, 'provider', 'studio', $5)`,
      [
        receiptSession,
        userId,
        teamId,
        brokeredMcpMediaUsageIdempotencyKey(receiptSession, firstReceiptTurnId, "img_host_1"),
        `mcp_media:${receiptSession}:${firstReceiptTurnId}:provider-controlled`,
      ],
    );
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [
      [taskId, emptyTaskId, bootTaskId, receiptTaskId],
    ]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [teamId]);
  });

  test("orders archived and active epochs with colliding per-session seq", async () => {
    const page = await loadTaskConversationRows(pool, { taskId, limit: 20 });
    expect(page.rows.map(messageText)).toEqual(["a1", "a2", "a3", "b1", "b2", "b3", "c1", "c2", "c3"]);
    expect(page.rows.map((row) => row.epochIndex)).toEqual([1, 1, 1, 2, 2, 2, 3, 3, 3]);
    expect(page.hasMore).toBe(false);
  });

  test("returns latest page chronologically and keeps older pagination stable under active inserts", async () => {
    const latest = await loadTaskConversationRows(pool, { taskId, limit: 3 });
    expect(latest.rows.map(messageText)).toEqual(["c1", "c2", "c3"]);
    expect(latest.nextCursor).toBeString();

    await insertMessage(pool, activeSession, 4, "c4");
    const older = await loadTaskConversationRows(pool, {
      taskId,
      limit: 3,
      cursor: decodeTaskConversationCursor(latest.nextCursor as string, taskId),
    });
    expect(older.rows.map(messageText)).toEqual(["b1", "b2", "b3"]);
    expect(older.rows.some((row) => messageText(row) === "c4")).toBe(false);
  });

  test("pages through a session created with sub-millisecond precision", async () => {
    const microTaskId = randomUUID();
    const microSession = randomUUID();
    await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'micro history', $2, $3)`, [
      microTaskId,
      teamId,
      userId,
    ]);
    try {
      await pool.query(
        `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status, created_at)
         VALUES ($1, $2, 'codex', '/tmp/micro', 'idle', '2026-07-21T10:00:00.123456Z')`,
        [microSession, microTaskId],
      );
      for (let seq = 1; seq <= 5; seq += 1) await insertMessage(pool, microSession, seq, `m${seq}`);

      const pages: string[][] = [];
      let cursor: string | null = null;
      do {
        const page = await loadTaskConversationRows(pool, {
          taskId: microTaskId,
          limit: 2,
          ...(cursor ? { cursor: decodeTaskConversationCursor(cursor, microTaskId) } : {}),
        });
        pages.push(page.rows.map(messageText));
        cursor = page.nextCursor;
      } while (cursor && pages.length < 5);

      expect(pages).toEqual([["m4", "m5"], ["m2", "m3"], ["m1"]]);
    } finally {
      await pool.query(`DELETE FROM tasks WHERE id = $1`, [microTaskId]);
    }
  });

  test("returns an empty task without loading unrelated sessions", async () => {
    await expect(loadTaskConversationRows(pool, { taskId: emptyTaskId, limit: 200 })).resolves.toMatchObject({
      rows: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  test("loads the persisted boot-note row without filtering it out of task history", async () => {
    const page = await loadTaskConversationRows(pool, { taskId: bootTaskId, limit: 20 });

    expect(page.rows).toHaveLength(1);
    expect(page.rows[0]).toMatchObject({
      sessionId: bootSession,
      role: "system",
      messageType: "boot_note",
      content: { kind: "instant_read", text: "Got it — reading now." },
    });
  });

  test("attributes an unauthored user message to the task creator and leaves other rows alone", async () => {
    const page = await loadTaskConversationRows(pool, { taskId: receiptTaskId, limit: 20 });
    expect(page.rows.map((candidate) => [candidate.role, candidate.legacyAuthor])).toEqual([
      ["user", { id: userId, name: "history", avatarUrl: null }],
      ["assistant", null],
      ["user", { id: userId, name: "history", avatarUrl: null }],
    ]);
  });

  test("projects a host occurrence only onto its exact accepted turn, never a later session turn", async () => {
    const page = await loadTaskConversationRows(pool, { taskId: receiptTaskId, limit: 20 });
    const first = page.rows.find((candidate) => candidate.id === firstReceiptTurnId);
    const second = page.rows.find((candidate) => candidate.id === secondReceiptTurnId);

    expect(first?.hostObservedImageGen).toEqual({ model: "google/gemini-3-pro-image", funding: "studio" });
    expect(second?.hostObservedImageGen).toBeNull();
  });
});

async function insertMessage(pool: PgPool, sessionId: string, seq: number, text: string): Promise<void> {
  await pool.query(
    `INSERT INTO agent_messages
       (id, session_id, seq, role, message_type, content, created_at)
     VALUES ($1, $2, $3, 'assistant', 'message', $4::jsonb, '2026-07-20T12:00:00Z')`,
    [randomUUID(), sessionId, seq, JSON.stringify({ type: "message", role: "assistant", text })],
  );
}

function messageText(row: { content: unknown }): string {
  return (row.content as { text: string }).text;
}
