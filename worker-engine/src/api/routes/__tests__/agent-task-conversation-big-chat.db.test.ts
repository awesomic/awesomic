/**
 * The first history page of a very large chat: a synthetic 13,079-row session
 * with the type mix of the largest Production chat (98% tool, thinking and
 * sub-agent rows). Real rows, the real raw loader, the real route.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { explainSharedBuffers } from "@/__tests__/explain-shared-buffers.ts";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import {
  loadTaskConversationRows,
  loadTaskConversationToolResultSeqs,
  orderKeyFromRow,
  TASK_CONVERSATION_ROWS_SQL,
  type TaskConversationOrderKey,
  taskConversationRowsParams,
} from "@/agent/task-conversation-query.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAgentTaskConversationHandler, TASK_CONVERSATION_MAX_SCAN_QUERIES } from "../agent-task-conversation.ts";

const DB_AVAILABLE = await isDbReachable();
const TOTAL_ROWS = 13_079;
const FIRST_PAGE_LIMIT = 50;

/** Repeating 54-row turn: one reply, tool pairs, thinking and sub-agent rows in Production proportions. */
function rowAt(seq: number): { role: string; type: string; content: Record<string, unknown> } {
  const words = (count: number) =>
    Array.from({ length: count }, (_, index) => `word${(seq * 31 + index * 7) % 997}`).join(" ");
  if (seq === 1 || seq % 3_270 === 0) {
    return { role: "user", type: "message", content: { type: "message", role: "user", text: words(40) } };
  }
  const position = seq % 54;
  if (position === 0) {
    return { role: "assistant", type: "message", content: { type: "message", role: "assistant", text: words(110) } };
  }
  if (position === 27 && seq % 108 === 27) {
    return {
      role: "assistant",
      type: "file_write",
      content: { type: "file_write", path: `src/page-${seq}.tsx`, size: 1_024, mimeType: "text/plain" },
    };
  }
  if (position <= 34) {
    const toolUseId = `tool-${seq - (position % 2 === 0 ? 1 : 0)}`;
    return position % 2 === 1
      ? {
          role: "assistant",
          type: "tool_use",
          content: { type: "tool_use", toolName: "Bash", toolUseId, input: { command: words(110) } },
        }
      : { role: "tool", type: "tool_result", content: { type: "tool_result", toolUseId, output: words(230) } };
  }
  if (position <= 46) return { role: "assistant", type: "thinking", content: { type: "thinking", text: words(80) } };
  return {
    role: "assistant",
    type: "sub_agent",
    content: { type: "sub_agent", kind: "completed", agentName: "researcher", subagentId: `sub-${seq}` },
  };
}

// Every seeded chat is removed, and its dead rows vacuumed, after the file: tens of
// thousands of left-over rows slow later suites that scan agent_messages on the same
// database (the account-deletion suite times out on a slow runner).
const seededChats: Array<{ teamId: string; userId: string; taskId: string }> = [];

afterAll(async () => {
  if (!DB_AVAILABLE || seededChats.length === 0) return;
  const pool = await getTestPool();
  await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [seededChats.map((chat) => chat.taskId)]);
  await pool.query(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [seededChats.map((chat) => chat.userId)]);
  await pool.query(`DELETE FROM teams WHERE id = ANY($1::uuid[])`, [seededChats.map((chat) => chat.teamId)]);
  await pool.query("VACUUM ANALYZE agent_messages");
}, 120_000);

async function seedBigChat(pool: PgPool, totalRows = TOTAL_ROWS): Promise<string> {
  const teamId = randomUUID();
  const userId = randomUUID();
  const taskId = randomUUID();
  seededChats.push({ teamId, userId, taskId });
  const sessionId = randomUUID();
  await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'big chat', $2)`, [teamId, `big-chat-${teamId}`]);
  await pool.query(`INSERT INTO users (id, email, password_hash, name, team_id) VALUES ($1, $2, 'x', 'test', $3)`, [
    userId,
    `big-chat-${userId}@test.local`,
    teamId,
  ]);
  await pool.query(`INSERT INTO tasks (id, title, team_id, created_by) VALUES ($1, 'big chat', $2, $3)`, [
    taskId,
    teamId,
    userId,
  ]);
  await pool.query(`INSERT INTO agent_sessions (id, task_id, provider, cwd_path) VALUES ($1, $2, 'cursor', $3)`, [
    sessionId,
    taskId,
    `/tmp/${taskId}`,
  ]);
  for (let start = 1; start <= totalRows; start += 1_000) {
    const seqs = Array.from({ length: Math.min(1_000, totalRows - start + 1) }, (_, index) => start + index);
    const rows = seqs.map(rowAt);
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
       SELECT gen_random_uuid(), $1, seq, role, message_type, content::jsonb, NOW() + seq * INTERVAL '1 millisecond'
         FROM unnest($2::bigint[], $3::text[], $4::text[], $5::text[]) AS r(seq, role, message_type, content)`,
      [
        sessionId,
        seqs,
        rows.map((row) => row.role),
        rows.map((row) => row.type),
        rows.map((row) => JSON.stringify(row.content)),
      ],
    );
  }
  return taskId;
}

describe.skipIf(!DB_AVAILABLE)("big chat first history page", () => {
  test("shows at least 20 readable messages in at most 300 KB gzip", async () => {
    const pool = await getTestPool();
    const taskId = await seedBigChat(pool);
    let queries = 0;
    let rowsScanned = 0;
    const handler = createAgentTaskConversationHandler(pool, {
      authorizeTask: async () => {},
      loadPage: async (loadPool, input) => {
        const page = await loadTaskConversationRows(loadPool, input);
        queries += 1;
        rowsScanned += page.rows.length;
        return page;
      },
    });
    type Page = {
      items: Array<{ id: string; seq: number; type: string }>;
      next_cursor: string | null;
      has_more: boolean;
    };
    const firstUrl = `http://test/agent/tasks/${taskId}/conversation?limit=${FIRST_PAGE_LIMIT}&include_author=true`;

    const started = performance.now();
    const response = await handler(new Request(firstUrl), { userId: randomUUID() } as AuthContext);
    const body = await response.text();
    const routeMs = Math.round(performance.now() - started);
    const page = JSON.parse(body) as Page;
    const messages = page.items.filter((item) => item.type === "message").length;
    const gzipBytes = gzipSync(body).byteLength;
    console.info(
      `[big-chat] rows=${TOTAL_ROWS} items=${page.items.length} messages=${messages} ` +
        `tool_groups=${page.items.filter((item) => item.type === "tool_group").length} ` +
        `bytes=${body.length} gzip_bytes=${gzipBytes} has_more=${page.has_more} route_ms=${routeMs} ` +
        `queries=${queries} rows_scanned=${rowsScanned}`,
    );

    expect(response.status).toBe(200);
    expect(messages).toBeGreaterThanOrEqual(20);
    expect(gzipBytes).toBeLessThanOrEqual(300 * 1_024);
    expect(page.has_more).toBe(true);
    expect(queries).toBeLessThanOrEqual(TASK_CONVERSATION_MAX_SCAN_QUERIES);

    const second = (await (
      await handler(new Request(`${firstUrl}&cursor=${encodeURIComponent(page.next_cursor as string)}`), {
        userId: randomUUID(),
      } as AuthContext)
    ).json()) as Page;
    const ids = [...second.items, ...page.items].map((item) => item.id);
    expect(second.items.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(Math.max(...second.items.map((item) => item.seq))).toBeLessThan(
      Math.min(...page.items.map((item) => item.seq)),
    );
  }, 60_000);
});

describe.skipIf(!DB_AVAILABLE)("history rows that only feed a tool group", () => {
  test("load without their large bodies, while a Studio Plan call keeps its body and result", async () => {
    const pool = await getTestPool();
    const taskId = await seedBigChat(pool, 0);
    const [{ id: sessionId }] = (
      await pool.query<{ id: string }>(`SELECT id FROM agent_sessions WHERE task_id = $1`, [taskId])
    ).rows as [{ id: string }];
    const big = "x".repeat(100_000);
    const planResult = { task_id: "1", subject: "Ship", active_form: "Shipping", status: "completed" };
    const rows = [
      { role: "user", type: "message", content: { type: "message", role: "user", text: "go" } },
      {
        role: "assistant",
        type: "tool_use",
        content: { type: "tool_use", toolName: "Bash", toolUseId: "bash-1", input: { command: big, env: big } },
      },
      { role: "tool", type: "tool_result", content: { type: "tool_result", toolUseId: "bash-1", output: big } },
      { role: "assistant", type: "thinking", content: { type: "thinking", text: big } },
      { role: "assistant", type: "sub_agent", content: { type: "sub_agent", agentName: "researcher", notes: big } },
      {
        role: "assistant",
        type: "tool_use",
        content: {
          type: "tool_use",
          toolName: "mcp__studio_plan__plan_create",
          toolUseId: "plan-1",
          input: { subject: "Ship", active_form: "Shipping" },
        },
      },
      { role: "tool", type: "tool_result", content: { type: "tool_result", toolUseId: "plan-1", output: planResult } },
    ];
    const ids = rows.map(() => randomUUID());
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id)
       SELECT id, $1, seq, role, message_type, content::jsonb, parent_id
         FROM unnest($2::uuid[], $3::bigint[], $4::text[], $5::text[], $6::text[], $7::uuid[])
           AS r(id, seq, role, message_type, content, parent_id)`,
      [
        sessionId,
        ids,
        rows.map((_, index) => index + 1),
        rows.map((row) => row.role),
        rows.map((row) => row.type),
        rows.map((row) => JSON.stringify(row.content)),
        rows.map((row, index) => (row.type === "tool_result" ? ids[index - 1] : null)),
      ],
    );

    const page = await loadTaskConversationRows(pool, { taskId, limit: 50 });
    const bySeq = new Map(page.rows.map((row) => [row.seq, row]));
    for (const seq of [2, 3, 4, 5]) {
      expect(JSON.stringify(bySeq.get(seq)?.content).length).toBeLessThanOrEqual(1_024);
      expect(bySeq.get(seq)?.pairedToolResultContent ?? null).toBeNull();
    }
    expect(bySeq.get(2)?.content).toEqual({ toolName: "Bash", input: { command: "x".repeat(512) } });
    expect(bySeq.get(4)?.content).toEqual({ text: "x".repeat(512) });
    expect(bySeq.get(5)?.content).toEqual({ agentName: "researcher" });
    expect(bySeq.get(6)?.content).toEqual(rows[5]?.content);
    expect(bySeq.get(6)?.pairedToolResultContent).toEqual(rows[6]?.content);

    const handler = createAgentTaskConversationHandler(pool, { authorizeTask: async () => {} });
    const response = await handler(new Request(`http://test/agent/tasks/${taskId}/conversation?limit=50`), {
      userId: randomUUID(),
    } as AuthContext);
    const body = (await response.json()) as { items: Array<Record<string, unknown>> };
    expect(body.items.map((item) => item.type)).toEqual(["message", "tool_group", "plan_card"]);
    expect(body.items[1]).toMatchObject({ call_count: 1, thinking_count: 1, subagent_count: 1, tool_names: ["Bash"] });
    expect(body.items[2]).toMatchObject({ action: "create", plan_item_id: "1", status: "completed" });
  }, 60_000);
});

describe.skipIf(!DB_AVAILABLE)("a tool call's result on a newer page", () => {
  test("is found past a readable row, in the call's own session only", async () => {
    const pool = await getTestPool();
    const taskId = await seedBigChat(pool, 0);
    const [{ id: sessionId }] = (
      await pool.query<{ id: string }>(`SELECT id FROM agent_sessions WHERE task_id = $1`, [taskId])
    ).rows as [{ id: string }];
    const [callId, fileId, resultId] = [randomUUID(), randomUUID(), randomUUID()];
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id)
       VALUES ($1, $4, 1, 'assistant', 'tool_use', '{"type":"tool_use","toolName":"Write","toolUseId":"w1"}', NULL),
              ($2, $4, 2, 'assistant', 'file_write', '{"type":"file_write","path":"a.ts","size":1}', NULL),
              ($3, $4, 3, 'tool', 'tool_result', '{"type":"tool_result","toolUseId":"w1"}', $1)`,
      [callId, fileId, resultId, sessionId],
    );
    const openCall = randomUUID();

    const seqs = await loadTaskConversationToolResultSeqs(pool, [callId, openCall]);
    expect([...seqs]).toEqual([[callId, 3]]);
    expect(await loadTaskConversationToolResultSeqs(pool, [])).toEqual(new Map());
  }, 60_000);
});

async function sessionOrderKey(pool: PgPool, taskId: string, seq: number): Promise<TaskConversationOrderKey> {
  const { rows } = await pool.query<{ id: string; created_at: Date }>(
    `SELECT id, date_trunc('milliseconds', created_at) AS created_at FROM agent_sessions WHERE task_id = $1`,
    [taskId],
  );
  const session = rows[0];
  if (!session) throw new Error("fixture session is missing");
  const message = await pool.query<{ id: string }>(`SELECT id FROM agent_messages WHERE session_id = $1 AND seq = $2`, [
    session.id,
    seq,
  ]);
  return {
    sessionCreatedAt: session.created_at,
    sessionId: session.id,
    messageSeq: String(seq),
    messageId: message.rows[0]?.id ?? "",
  };
}

async function pageBuffers(pool: PgPool, taskId: string, cursor?: TaskConversationOrderKey): Promise<number> {
  return explainSharedBuffers(
    pool,
    TASK_CONVERSATION_ROWS_SQL,
    taskConversationRowsParams({ taskId, limit: 500, cursor }),
  );
}

describe.skipIf(!DB_AVAILABLE)("history page query", () => {
  test("reads the same rows as before across sessions", async () => {
    const pool = await getTestPool();
    const taskId = await seedBigChat(pool, 0);
    const [{ id: firstSessionId }] = (
      await pool.query<{ id: string }>(`SELECT id FROM agent_sessions WHERE task_id = $1`, [taskId])
    ).rows as [{ id: string }];
    // Two later sessions in the same millisecond, a different microsecond: the
    // order key compares at millisecond precision, so they tie on time and split on id.
    const sameMillisecond = [randomUUID(), randomUUID()];
    // One active session per task: the two older ones are archived.
    await pool.query(
      `UPDATE agent_sessions SET created_at = '2026-01-01T00:00:00.000100Z', status = 'archived' WHERE id = $1`,
      [firstSessionId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, created_at, status)
       SELECT id, $1, 'cursor', '/tmp/' || id, at, status
         FROM unnest($2::uuid[], $3::timestamptz[], $4::text[]) AS r(id, at, status)`,
      [taskId, sameMillisecond, ["2026-01-02T00:00:00.000900Z", "2026-01-02T00:00:00.000200Z"], ["archived", "idle"]],
    );
    const sessions = [firstSessionId, ...sameMillisecond];
    const counts = [9, 13, 6];
    for (const [index, sessionId] of sessions.entries()) {
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         SELECT gen_random_uuid(), $1, seq, 'assistant', 'message', jsonb_build_object('text', 'row ' || seq)
           FROM generate_series(0, $2::int - 1) seq`,
        [sessionId, counts[index]],
      );
    }
    const reference = (
      await pool.query<{ id: string }>(
        `SELECT am.id FROM agent_messages am JOIN agent_sessions s ON s.id = am.session_id
          WHERE s.task_id = $1
          ORDER BY date_trunc('milliseconds', s.created_at), s.id, am.seq`,
        [taskId],
      )
    ).rows.map((row) => row.id);
    expect(reference).toHaveLength(28);

    for (const limit of [1, 7, 500]) {
      const walked: string[] = [];
      let cursor: TaskConversationOrderKey | undefined;
      for (let pageIndex = 0; pageIndex < 100; pageIndex += 1) {
        const page = await loadTaskConversationRows(pool, { taskId, limit, cursor });
        walked.unshift(...page.rows.map((row) => row.id));
        if (!page.hasMore) break;
        cursor = orderKeyFromRow(page.rows[0] as NonNullable<(typeof page.rows)[0]>);
      }
      expect(walked).toEqual(reference);
    }
  }, 60_000);

  test("cost does not grow with the chat", async () => {
    const pool = await getTestPool();
    const smallTaskId = await seedBigChat(pool, 2_000);
    const bigTaskId = await seedBigChat(pool, 8_000);
    // Production holds many sessions of a few hundred rows, so the planner expects
    // that many per session and favours a bitmap scan plus sort over an ordered
    // index walk. The page must stay one page under those statistics too.
    const smallSessionsTaskId = await seedBigChat(pool, 0);
    await pool.query(
      `WITH sessions AS (
         INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         SELECT gen_random_uuid(), $1, 'cursor', '/tmp/small-' || n, 'archived' FROM generate_series(1, 150) n
         RETURNING id
       )
       INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       SELECT gen_random_uuid(), sessions.id, seq, 'assistant', 'message', '{"text":"hi"}'::jsonb
         FROM sessions CROSS JOIN generate_series(0, 299) seq`,
      [smallSessionsTaskId],
    );
    // Autovacuum keeps settled rows all-visible in production; the page's lower
    // bound relies on that to read from the index alone.
    await pool.query("VACUUM ANALYZE agent_messages");

    const smallFirst = await pageBuffers(pool, smallTaskId);
    const bigFirst = await pageBuffers(pool, bigTaskId);
    const smallMiddle = await pageBuffers(pool, smallTaskId, await sessionOrderKey(pool, smallTaskId, 1_000));
    const bigMiddle = await pageBuffers(pool, bigTaskId, await sessionOrderKey(pool, bigTaskId, 4_000));
    console.info(`[history-page] buffers first=${smallFirst}/${bigFirst} middle=${smallMiddle}/${bigMiddle}`);

    for (const buffers of [smallFirst, bigFirst, smallMiddle, bigMiddle]) expect(buffers).toBeLessThan(600);
    expect(bigFirst).toBeLessThanOrEqual(smallFirst * 1.3);
    expect(bigMiddle).toBeLessThanOrEqual(smallMiddle * 1.3);
  }, 120_000);

  test("detoasts tool bodies only within the page", async () => {
    const pool = await getTestPool();
    // 4 KB of hex barely compresses, so each body lives out of line in TOAST.
    async function seedToastedToolChat(rows: number): Promise<string> {
      const taskId = await seedBigChat(pool, 0);
      await pool.query(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
         SELECT gen_random_uuid(), s.id, seq, 'assistant', 'tool_use',
                jsonb_build_object('type', 'tool_use', 'toolName', 'Bash', 'input', jsonb_build_object('command',
                  (SELECT string_agg(md5(seq::text || ':' || part::text || random()::text), '')
                     FROM generate_series(1, 128) part)))
           FROM agent_sessions s, generate_series(1, $2::int) seq
          WHERE s.task_id = $1`,
        [taskId, rows],
      );
      return taskId;
    }
    const smallTaskId = await seedToastedToolChat(1_000);
    const bigTaskId = await seedToastedToolChat(4_000);
    await pool.query("ANALYZE agent_messages");

    const small = await pageBuffers(pool, smallTaskId);
    const big = await pageBuffers(pool, bigTaskId);
    console.info(`[history-page] toasted tool rows buffers=${small}/${big}`);
    expect(big).toBeLessThanOrEqual(small * 1.3);
  }, 120_000);
});
