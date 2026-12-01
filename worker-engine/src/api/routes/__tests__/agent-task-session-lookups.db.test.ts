import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { explainSharedBuffers } from "@/__tests__/explain-shared-buffers.ts";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import { AGENT_MODELS_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createAgentTaskSessionHandler,
  RECENT_MODEL_SQL,
  REQUESTED_EFFORT_SQL,
} from "@/api/routes/agent-task-session.ts";

const DB_AVAILABLE = await isDbReachable();
const LARGE_SESSION_ROWS = 13_079;
const MIDDLE_MODEL_SEQ = 6_540;
const RECENT_MODEL_SEQ = 13_000;

interface FixtureIds {
  teamId: string;
  userId: string;
  projectId: string;
  fallbackTaskId: string;
  fallbackSessionId: string;
  recentTaskId: string;
  recentSessionId: string;
  noNoteTaskId: string;
  noNoteSessionId: string;
}

const ids: FixtureIds = {
  teamId: randomUUID(),
  userId: randomUUID(),
  projectId: randomUUID(),
  fallbackTaskId: randomUUID(),
  fallbackSessionId: randomUUID(),
  recentTaskId: randomUUID(),
  recentSessionId: randomUUID(),
  noNoteTaskId: randomUUID(),
  noNoteSessionId: randomUUID(),
};

function viewerContext(): AuthContext {
  return {
    userId: ids.userId,
    email: `session-lookups-${ids.userId}@test.local`,
    name: "Session lookup viewer",
    userRole: "user",
    sessionToken: "session-lookups-token",
    teamId: ids.teamId,
    teamName: "Session lookup tests",
    teamRole: "member",
  };
}

function sessionRequest(taskId: string): Request {
  return new Request(`http://test/agent/tasks/${taskId}/session`);
}

async function seedLargeSession(
  pool: PgPool,
  input: {
    taskId: string;
    sessionId: string;
    middleModel: string;
    recentModel: string | null;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     SELECT gen_random_uuid(),
            $1,
            series.seq,
            CASE WHEN series.seq = 1 OR series.seq % 2 = 0 THEN 'assistant' ELSE 'tool' END,
            CASE
              WHEN series.seq = 1 OR series.seq % 997 = 0 THEN 'message'
              WHEN series.seq = $6 OR ($9::text IS NOT NULL AND series.seq = $8) THEN 'message'
              WHEN series.seq % 2 = 0 THEN 'tool_use'
              ELSE 'tool_result'
            END,
            CASE
              WHEN series.seq = 1 THEN jsonb_build_object(
                'type', 'message',
                'role', 'assistant',
                'text', 'Created by another chat.',
                'agentPost', jsonb_build_object(
                  'sourceTaskId', $3::text,
                  'sourceTitle', 'Source chat',
                  'sourceMessageId', $4::text,
                  'requestedBy', jsonb_build_object('id', $5::text, 'name', 'Session lookup viewer')
                ),
                'requestedEffort', 'high'
              )
              WHEN series.seq = $6 THEN jsonb_build_object(
                'type', 'message', 'role', 'assistant', 'text', 'Done.', 'model', $7::text
              )
              WHEN $9::text IS NOT NULL AND series.seq = $8 THEN jsonb_build_object(
                'type', 'message', 'role', 'assistant', 'text', 'Done.', 'model', $9::text
              )
              WHEN series.seq % 997 = 0 THEN jsonb_build_object(
                'type', 'message',
                'role', 'assistant',
                'text', encode(gen_random_bytes(1024), 'hex')
              )
              WHEN series.seq % 2 = 0 THEN jsonb_build_object(
                'type', 'tool_use',
                'toolName', 'lookup_fixture',
                'toolUseId', 'tool-' || series.seq,
                'input', jsonb_build_object('seq', series.seq)
              )
              ELSE jsonb_build_object(
                'type', 'tool_result',
                'toolUseId', 'tool-' || (series.seq - 1),
                -- ~4 KB of incompressible text, so tool output is TOASTed as in a real long chat.
                'output', (SELECT string_agg(md5(random()::text || part), '') FROM generate_series(1, 128 + series.seq * 0) AS part),
                'isError', false
              )
            END,
            clock_timestamp()
       FROM generate_series(1, $2::int) AS series(seq)
      ORDER BY series.seq`,
    [
      input.sessionId,
      LARGE_SESSION_ROWS,
      input.taskId,
      randomUUID(),
      ids.userId,
      MIDDLE_MODEL_SEQ,
      input.middleModel,
      RECENT_MODEL_SEQ,
      input.recentModel,
    ],
  );
}

describe.skipIf(!DB_AVAILABLE)("agent task session bounded lookups", () => {
  let pool: PgPool;
  let handler: ReturnType<typeof createAgentTaskSessionHandler>;
  let middleModel: string;
  let recentModel: string;

  beforeAll(async () => {
    pool = await getTestPool();
    const [firstClaudeModel, secondClaudeModel] = AGENT_MODELS_BY_PROVIDER.claude;
    if (!firstClaudeModel || !secondClaudeModel) throw new Error("two Claude fixture models are required");
    middleModel = firstClaudeModel;
    recentModel = secondClaudeModel;

    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Session lookup tests', $2)`, [
      ids.teamId,
      `session-lookups-${ids.teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'Session lookup viewer', $3)`,
      [ids.userId, `session-lookups-${ids.userId}@test.local`, ids.teamId],
    );
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [
      ids.userId,
      ids.teamId,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, created_by, visibility, default_access)
       VALUES ($1, $2, 'Session lookup project', $3, $4, 'team', 'view')`,
      [ids.projectId, ids.teamId, `session-lookups-${ids.projectId}`, ids.userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES
         ($1, 'Fallback lookup', $4, $5, $6),
         ($2, 'Recent lookup', $4, $5, $6),
         ($3, 'No agent post', $4, $5, $6)`,
      [ids.fallbackTaskId, ids.recentTaskId, ids.noNoteTaskId, ids.teamId, ids.userId, ids.projectId],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES
         ($1, $2, 'claude', $7, 'idle'),
         ($3, $4, 'claude', $8, 'idle'),
         ($5, $6, 'claude', $9, 'idle')`,
      [
        ids.fallbackSessionId,
        ids.fallbackTaskId,
        ids.recentSessionId,
        ids.recentTaskId,
        ids.noNoteSessionId,
        ids.noNoteTaskId,
        `/tmp/${ids.fallbackTaskId}`,
        `/tmp/${ids.recentTaskId}`,
        `/tmp/${ids.noNoteTaskId}`,
      ],
    );
    // Production holds many short sessions and its statistics do not know one big
    // chat, so the planner expects a few rows for it and favours
    // a bitmap scan plus sort over an ordered index walk. Analyze before the big
    // sessions exist to get those statistics, and vacuum after (as autovacuum keeps
    // settled rows all-visible) so the bounded lookups are measured under them.
    await pool.query(
      `WITH sessions AS (
         INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
         SELECT gen_random_uuid(), $1, 'claude', '/tmp/skew-' || n, 'archived' FROM generate_series(1, 3000) n
         RETURNING id
       )
       INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       SELECT gen_random_uuid(), sessions.id, seq, 'assistant', 'message', '{"text":"hi"}'::jsonb
         FROM sessions CROSS JOIN generate_series(0, 2) seq`,
      [ids.noNoteTaskId],
    );
    await pool.query("ANALYZE agent_messages");
    await seedLargeSession(pool, {
      taskId: ids.fallbackTaskId,
      sessionId: ids.fallbackSessionId,
      middleModel,
      recentModel: null,
    });
    await seedLargeSession(pool, {
      taskId: ids.recentTaskId,
      sessionId: ids.recentSessionId,
      middleModel,
      recentModel,
    });
    await pool.query(
      `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content)
       VALUES ($1, $2, 1, 'assistant', 'message', $3::jsonb)`,
      [
        randomUUID(),
        ids.noNoteSessionId,
        JSON.stringify({ type: "message", role: "assistant", text: "Ordinary assistant reply." }),
      ],
    );
    await pool.query("VACUUM agent_messages");
    handler = createAgentTaskSessionHandler(pool, createAgentSessionStore(pool));
  }, 120_000);

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [
      [ids.fallbackTaskId, ids.recentTaskId, ids.noNoteTaskId],
    ]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.projectId]);
    await pool.query(`DELETE FROM memberships WHERE user_id = $1 AND team_id = $2`, [ids.userId, ids.teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.teamId]);
    // Vacuum the deleted big sessions so later suites on this database do not scan them.
    await pool.query("VACUUM ANALYZE agent_messages");
  }, 120_000);

  test("keeps the first-note effort and falls back to the exact model lookup beyond the recent tail", async () => {
    const response = await handler(sessionRequest(ids.fallbackTaskId), viewerContext());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ requested_effort: "high", model: middleModel });
  });

  test("uses the newest matching model from the last 200 rows", async () => {
    const response = await handler(sessionRequest(ids.recentTaskId), viewerContext());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ requested_effort: "high", model: recentModel });
  });

  test("returns no requested effort when the session has no agent-post note", async () => {
    const response = await handler(sessionRequest(ids.noNoteTaskId), viewerContext());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ requested_effort: null });
  });

  test("keeps the bounded lookups below 50 shared buffers on a 13k-row session", async () => {
    const effortBuffers = await explainSharedBuffers(pool, REQUESTED_EFFORT_SQL, [ids.recentSessionId]);
    const modelBuffers = await explainSharedBuffers(pool, RECENT_MODEL_SQL, [
      ids.recentSessionId,
      [...AGENT_MODELS_BY_PROVIDER.claude],
    ]);

    // The pre-change queries, measured on the same session for the before/after evidence.
    const previousEffortBuffers = await explainSharedBuffers(
      pool,
      `SELECT content->>'requestedEffort' AS effort
         FROM agent_messages
        WHERE session_id = $1 AND role = 'assistant' AND content ? 'agentPost' AND content ? 'requestedEffort'
        ORDER BY seq DESC
        LIMIT 1`,
      [ids.recentSessionId],
    );
    const previousModelBuffers = await explainSharedBuffers(
      pool,
      `SELECT content->>'model' AS model
         FROM agent_messages
        WHERE session_id = $1 AND content ? 'model' AND content->>'model' = ANY($2::text[])
        ORDER BY seq DESC
        LIMIT 1`,
      [ids.fallbackSessionId, [...AGENT_MODELS_BY_PROVIDER.claude]],
    );
    console.log("agent-task-session lookup buffers", {
      requestedEffort: { before: previousEffortBuffers, after: effortBuffers },
      model: { before: previousModelBuffers, after: modelBuffers },
    });
    expect(effortBuffers).toBeLessThan(50);
    expect(modelBuffers).toBeLessThan(50);
  });
});
