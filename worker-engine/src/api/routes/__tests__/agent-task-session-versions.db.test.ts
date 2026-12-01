import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestPool, isDbReachable, type PgPool } from "@/__tests__/setup.ts";
import { createAgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { createAgentTaskSessionHandler } from "@/api/routes/agent-task-session.ts";
import {
  SESSION_COMPACTION_SQL,
  SESSION_RUN_COUNTS_SQL,
  SESSION_USAGE_FALLBACK_SQL,
  SESSION_VERSIONS_SQL,
} from "@/api/routes/agent-task-session-versions.ts";

const DB_AVAILABLE = await isDbReachable();
const LARGE_SESSION_ROWS = 13_000;

interface FixtureIds {
  teamId: string;
  userId: string;
  projectId: string;
  parityTaskId: string;
  paritySessionId: string;
  freshTaskId: string;
  freshSessionId: string;
  sessionlessTaskId: string;
  noMetricsTaskId: string;
  noMetricsSessionId: string;
  largeTaskId: string;
  largeSessionId: string;
  countsTaskId: string;
  countsSessionId: string;
}

const ids: FixtureIds = {
  teamId: randomUUID(),
  userId: randomUUID(),
  projectId: randomUUID(),
  parityTaskId: randomUUID(),
  paritySessionId: randomUUID(),
  freshTaskId: randomUUID(),
  freshSessionId: randomUUID(),
  sessionlessTaskId: randomUUID(),
  noMetricsTaskId: randomUUID(),
  noMetricsSessionId: randomUUID(),
  largeTaskId: randomUUID(),
  largeSessionId: randomUUID(),
  countsTaskId: randomUUID(),
  countsSessionId: randomUUID(),
};

interface TestEnvelope {
  id: string;
  session_id: string;
  seq: number;
  role: "user" | "assistant" | "system" | "tool";
  message_type: string;
  content: Record<string, unknown>;
  parent_id: string | null;
  subagent_id: string | null;
  created_at: string;
}

function viewerContext(): AuthContext {
  return {
    userId: ids.userId,
    email: `session-versions-${ids.userId}@test.local`,
    name: "Session versions viewer",
    userRole: "user",
    sessionToken: "session-versions-token",
    teamId: ids.teamId,
    teamName: "Session versions tests",
    teamRole: "member",
  };
}

function sessionRequest(taskId: string): Request {
  return new Request(`http://test/agent/tasks/${taskId}/session`);
}

function parityEnvelopes(): TestEnvelope[] {
  const envelopes: TestEnvelope[] = [];
  let seq = 0;
  const push = (
    role: TestEnvelope["role"],
    content: Record<string, unknown>,
    subagentId: string | null = null,
  ): void => {
    seq += 1;
    envelopes.push({
      id: randomUUID(),
      session_id: ids.paritySessionId,
      seq,
      role,
      message_type: String(content.type),
      content,
      parent_id: null,
      subagent_id: subagentId,
      created_at: new Date(Date.UTC(2026, 9, 22, 12, 0, seq)).toISOString(),
    });
  };

  for (let version = 1; version <= 37; version += 1) {
    push("user", { type: "message", role: "user", text: `Main request ${version}` });
    if (version === 4) {
      push("assistant", { type: "file_write", path: "site/live-before-delete.html", size: 10, mimeType: "text/html" });
      push("assistant", {
        type: "file_write",
        path: "site/deleted-newer.html",
        size: 10,
        mimeType: "text/html",
        deletedAt: "2026-10-22T12:00:00.000Z",
      });
    } else if (version === 10) {
      push("assistant", { type: "file_write", path: "site/first.html", size: 10, mimeType: "text/html" });
      push("assistant", {
        type: "file_write",
        path: "site/empty-delete.HTML",
        size: 10,
        mimeType: "text/html",
        deletedAt: "",
      });
    } else if (version % 7 === 0) {
      push("assistant", { type: "file_write", path: `site/version-${version}.css`, size: 10, mimeType: "text/css" });
    } else {
      const extension = version % 5 === 0 ? "HTML" : "html";
      push("assistant", {
        type: "file_write",
        path: `site/version-${version}.${extension}`,
        size: 10,
        mimeType: "text/html",
      });
    }
    push("assistant", { type: "message", role: "assistant", text: `Main reply ${version}` });

    if (version === 7 || version === 23) {
      const subagentId = `subagent-${version}`;
      push("user", { type: "message", role: "user", text: `Sub-agent request ${version}` }, subagentId);
      push(
        "assistant",
        { type: "file_write", path: `subagent/version-${version}.css`, size: 10, mimeType: "text/css" },
        subagentId,
      );
      push(
        "assistant",
        { type: "file_write", path: `subagent/version-${version}.HTML`, size: 10, mimeType: "text/html" },
        subagentId,
      );
    }
  }

  push("system", {
    type: "lifecycle",
    status: "idle",
    usage: {
      model: "claude-sonnet-5",
      inputTokens: 1234.4,
      outputTokens: 56.6,
      reasoningTokens: 12,
      cacheReadInputTokens: 789,
    },
  });
  push("system", {
    type: "compact_boundary",
    compactedThroughSeq: 80,
    trigger: "deferred",
    requestId: "deferred-request-1",
    summary: "The first part of the chat was compacted.",
    metrics: { triggerTokens: 180000, triggerSource: "observed", model: "claude-sonnet-5" },
  });
  return envelopes;
}

// Faithful copy of buildVersions/pickArtifactAtRange from the source of truth,
// ui/src/components/task/session-version-picker-helpers.ts; the follow-up PR that switches the UI to these fields must keep both in step.
function buildClientVersions(envelopes: readonly TestEnvelope[]) {
  const ordered = [...envelopes].sort((a, b) => a.seq - b.seq);
  const userMessages: { seq: number; createdAt: string }[] = [];
  for (const env of ordered) {
    if (env.content.type === "message" && env.content.role === "user") {
      userMessages.push({ seq: env.seq, createdAt: env.created_at });
    }
  }
  if (userMessages.length === 0) return [];

  return userMessages.map((msg, i) => {
    const next = userMessages[i + 1];
    const upperSeq = next?.seq ?? Number.POSITIVE_INFINITY;
    return {
      index: i,
      seq: msg.seq,
      createdAt: msg.createdAt,
      resolvedPath: pickClientArtifactAtRange(ordered, msg.seq, upperSeq),
    };
  });
}

function pickClientArtifactAtRange(envelopes: readonly TestEnvelope[], fromSeq: number, toSeq: number): string | null {
  let best: { path: string; seq: number } | null = null;
  for (const env of envelopes) {
    if (env.seq < fromSeq || env.seq >= toSeq) continue;
    if (env.content.type !== "file_write") continue;
    const payload = env.content;
    if (payload.deletedAt) continue;
    const path = payload.path as string;
    if (!path.toLowerCase().endsWith(".html")) continue;
    if (!best || env.seq > best.seq) best = { path, seq: env.seq };
  }
  return best?.path ?? null;
}

/** Every row kind the run-stats counts look at, including the ones they must skip. */
function runCountEnvelopes(): TestEnvelope[] {
  const rows: Array<[TestEnvelope["role"], Record<string, unknown>, string | null]> = [
    ["user", { type: "message", role: "user", text: "Build it" }, null],
    ["system", { type: "lifecycle", status: "running" }, null],
    ["assistant", { type: "thinking", text: "Planning" }, null],
    ["assistant", { type: "tool_use", toolUseId: "t1", toolName: "Read", input: {} }, null],
    ["tool", { type: "tool_result", toolUseId: "t1", output: "ok", isError: false }, null],
    ["assistant", { type: "tool_use", toolUseId: "t2", toolName: "Write", input: {} }, "sub-1"],
    ["assistant", { type: "thinking", text: "Sub-agent thinking" }, "sub-1"],
    ["assistant", { type: "file_write", path: "a.html", size: 1, mimeType: "text/html" }, null],
    ["assistant", { type: "file_write", path: "b.html", size: 1, mimeType: "text/html", deletedAt: null }, null],
    ["assistant", { type: "file_write", path: "c.html", size: 1, mimeType: "text/html", deletedAt: "" }, null],
    [
      "assistant",
      { type: "file_write", path: "d.html", size: 1, mimeType: "text/html", deletedAt: "2026-10-22T12:00:00.000Z" },
      null,
    ],
    ["assistant", { type: "message", role: "assistant", text: "Done" }, null],
    ["user", { type: "message", role: "user", text: "Posted from another chat", projectChatDeliveryDepth: 1 }, null],
    ["user", { type: "message", role: "user", text: "Depth zero", projectChatDeliveryDepth: 0 }, null],
    ["user", { type: "message", role: "user", text: "Depth as text", projectChatDeliveryDepth: "2" }, null],
    ["user", { type: "message", role: "user", text: "Fractional depth", projectChatDeliveryDepth: 1.5 }, null],
    ["assistant", { type: "message", role: "assistant", text: "Sub-agent reply" }, "sub-1"],
    ["system", { type: "lifecycle", status: "idle" }, null],
  ];
  return rows.map(([role, content, subagentId], index) => ({
    id: randomUUID(),
    session_id: ids.countsSessionId,
    seq: index + 1,
    role,
    message_type: String(content.type),
    content,
    parent_id: null,
    subagent_id: subagentId,
    created_at: new Date(Date.UTC(2026, 9, 22, 14, 0, index)).toISOString(),
  }));
}

// Faithful copy of countEnvelopes (with isProjectChatDeliveryInput) from the source of truth,
// ui/src/lib/agent-run-stats.ts and ui/src/lib/project-chats.ts; keep them in step.
function countClientEnvelopes(envelopes: readonly TestEnvelope[]) {
  const counts = { tool_count: 0, message_count: 0, file_count: 0, thinking_count: 0 };
  for (const { content } of envelopes) {
    const depth = content.projectChatDeliveryDepth;
    const deliveryInput = content.role === "user" && typeof depth === "number" && Number.isInteger(depth) && depth > 0;
    if (content.type === "tool_use") counts.tool_count += 1;
    else if (content.type === "message" && !deliveryInput) counts.message_count += 1;
    else if (content.type === "file_write" && (content.deletedAt === null || content.deletedAt === undefined)) {
      counts.file_count += 1;
    } else if (content.type === "thinking") counts.thinking_count += 1;
  }
  return counts;
}

// Faithful copy of findGenerationStart/findGenerationEnd from ui/src/lib/agent-session-timeline.ts.
function clientRunWindow(envelopes: readonly TestEnvelope[]) {
  const lifecycle = (env: TestEnvelope, statuses: readonly string[]) =>
    env.content.type === "lifecycle" && statuses.includes(String(env.content.status));
  const running = envelopes.findLast((env) => lifecycle(env, ["running"]));
  const startedAt = running?.created_at ?? envelopes[0]?.created_at ?? null;
  let endedAt: string | null = null;
  for (const env of envelopes) {
    if (!lifecycle(env, ["idle", "interrupted", "error", "archived"]) || startedAt === null) continue;
    if (Date.parse(env.created_at) >= Date.parse(startedAt)) endedAt = env.created_at;
  }
  return { started_at: startedAt, ended_at: endedAt };
}

async function seedEnvelopes(pool: PgPool, envelopes: readonly TestEnvelope[]): Promise<void> {
  await pool.query(
    `INSERT INTO agent_messages
       (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
     SELECT row.id::uuid, row.session_id::uuid, row.seq, row.role, row.message_type,
            row.content, row.parent_id::uuid, row.subagent_id, row.created_at
       FROM jsonb_to_recordset($1::jsonb) AS row(
         id text, session_id text, seq bigint, role text, message_type text, content jsonb,
         parent_id text, subagent_id text, created_at timestamptz
       )`,
    [JSON.stringify(envelopes)],
  );
}

async function seedLargeSession(pool: PgPool): Promise<void> {
  await pool.query(
    `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, created_at)
     SELECT gen_random_uuid(),
            $1,
            series.seq,
            CASE WHEN series.seq <= 37 THEN 'user' ELSE 'tool' END,
            CASE WHEN series.seq <= 37 THEN 'message' ELSE 'tool_result' END,
            CASE
              WHEN series.seq <= 37 THEN jsonb_build_object(
                'type', 'message', 'role', 'user', 'text', 'Version ' || series.seq
              )
              ELSE jsonb_build_object(
                'type', 'tool_result',
                'toolUseId', 'tool-' || series.seq,
                'output', (SELECT string_agg(md5(random()::text || part), '') FROM generate_series(1, 128 + series.seq * 0) AS part),
                'isError', false
              )
            END,
            clock_timestamp()
       FROM generate_series(1, $2::int) AS series(seq)
      ORDER BY series.seq`,
    [ids.largeSessionId, LARGE_SESSION_ROWS],
  );
}

interface ExplainDocument {
  Plan: Record<string, unknown>;
  "Execution Time"?: number;
}

describe.skipIf(!DB_AVAILABLE)("agent task session versions and context", () => {
  let pool: PgPool;
  let handler: ReturnType<typeof createAgentTaskSessionHandler>;
  let envelopes: TestEnvelope[];

  beforeAll(async () => {
    pool = await getTestPool();
    await pool.query(`INSERT INTO teams (id, name, slug) VALUES ($1, 'Session versions tests', $2)`, [
      ids.teamId,
      `session-versions-${ids.teamId}`,
    ]);
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, team_id)
       VALUES ($1, $2, 'x', 'Session versions viewer', $3)`,
      [ids.userId, `session-versions-${ids.userId}@test.local`, ids.teamId],
    );
    await pool.query(`INSERT INTO memberships (user_id, team_id, role) VALUES ($1, $2, 'member')`, [
      ids.userId,
      ids.teamId,
    ]);
    await pool.query(
      `INSERT INTO projects (id, team_id, name, slug, created_by, visibility, default_access)
       VALUES ($1, $2, 'Session versions project', $3, $4, 'team', 'view')`,
      [ids.projectId, ids.teamId, `session-versions-${ids.projectId}`, ids.userId],
    );
    await pool.query(
      `INSERT INTO tasks (id, title, team_id, created_by, project_id)
       VALUES
         ($1, 'Version parity', $5, $6, $7),
         ($2, 'Fresh session', $5, $6, $7),
         ($3, 'No session', $5, $6, $7),
         ($4, 'Large versions', $5, $6, $7),
         ($8, 'Compaction without metrics', $5, $6, $7),
         ($9, 'Run counts', $5, $6, $7)`,
      [
        ids.parityTaskId,
        ids.freshTaskId,
        ids.sessionlessTaskId,
        ids.largeTaskId,
        ids.teamId,
        ids.userId,
        ids.projectId,
        ids.noMetricsTaskId,
        ids.countsTaskId,
      ],
    );
    await pool.query(
      `INSERT INTO agent_sessions (id, task_id, provider, cwd_path, status)
       VALUES
         ($1, $2, 'claude', $7, 'idle'),
         ($3, $4, 'claude', $8, 'idle'),
         ($5, $6, 'claude', $9, 'idle'),
         ($10, $11, 'claude', $12, 'idle'),
         ($13, $14, 'claude', $15, 'idle')`,
      [
        ids.paritySessionId,
        ids.parityTaskId,
        ids.freshSessionId,
        ids.freshTaskId,
        ids.largeSessionId,
        ids.largeTaskId,
        `/tmp/${ids.parityTaskId}`,
        `/tmp/${ids.freshTaskId}`,
        `/tmp/${ids.largeTaskId}`,
        ids.noMetricsSessionId,
        ids.noMetricsTaskId,
        `/tmp/${ids.noMetricsTaskId}`,
        ids.countsSessionId,
        ids.countsTaskId,
        `/tmp/${ids.countsTaskId}`,
      ],
    );
    envelopes = parityEnvelopes();
    await seedEnvelopes(pool, envelopes);
    await seedLargeSession(pool);
    // Plan the buffer test below on this table as it now is. A job that ran earlier suites on
    // the same database can leave statistics from ~100 rows, which estimate one row for this
    // session and steer the versions lookup onto the session-only index: 37 full passes.
    await pool.query("ANALYZE agent_messages");
    await seedEnvelopes(pool, runCountEnvelopes());
    await seedEnvelopes(pool, [
      {
        id: randomUUID(),
        session_id: ids.noMetricsSessionId,
        seq: 1,
        role: "system",
        message_type: "compact_boundary",
        content: {
          type: "compact_boundary",
          compactedThroughSeq: 1,
          trigger: "manual",
          summary: "Compacted without metrics.",
          metrics: {},
        },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(Date.UTC(2026, 9, 22, 13)).toISOString(),
      },
    ]);
    handler = createAgentTaskSessionHandler(pool, createAgentSessionStore(pool));
  }, 120_000);

  afterAll(async () => {
    await pool.query(`DELETE FROM tasks WHERE id = ANY($1::uuid[])`, [
      [
        ids.parityTaskId,
        ids.freshTaskId,
        ids.sessionlessTaskId,
        ids.largeTaskId,
        ids.noMetricsTaskId,
        ids.countsTaskId,
      ],
    ]);
    await pool.query(`DELETE FROM projects WHERE id = $1`, [ids.projectId]);
    await pool.query(`DELETE FROM memberships WHERE user_id = $1 AND team_id = $2`, [ids.userId, ids.teamId]);
    await pool.query(`DELETE FROM users WHERE id = $1`, [ids.userId]);
    await pool.query(`DELETE FROM teams WHERE id = $1`, [ids.teamId]);
    // Vacuum the deleted big sessions so later suites on this database do not scan them.
    await pool.query("VACUUM ANALYZE agent_messages");
  }, 120_000);

  test("matches the client version algorithm across main and sub-agent rows", async () => {
    const response = await handler(sessionRequest(ids.parityTaskId), viewerContext());
    const body = (await response.json()) as Record<string, unknown>;
    const clientVersions = buildClientVersions(envelopes);
    const versions = body.versions as Array<{ ordinal: number; seq: number; html_path: string | null }>;

    expect(response.status).toBe(200);
    expect(body.version_count).toBe(clientVersions.length);
    expect(body.version_count).toBe(versions.length);
    expect(versions.map((version) => [version.ordinal, version.seq, version.html_path])).toEqual(
      clientVersions.map((version) => [version.index + 1, version.seq, version.resolvedPath]),
    );
    expect(clientVersions).toHaveLength(39);
  });

  test("returns the latest measured usage and compaction receipt", async () => {
    const response = await handler(sessionRequest(ids.parityTaskId), viewerContext());
    const compactBoundary = envelopes.at(-1);
    if (!compactBoundary) throw new Error("compact-boundary fixture is required");

    const body = (await response.json()) as Record<string, unknown>;
    expect(body.context_window).toEqual({
      latest_usage: {
        model: "claude-sonnet-5",
        input_tokens: 1234,
        output_tokens: 57,
        reasoning_tokens: 12,
        cache_read_input_tokens: 789,
      },
      latest_compaction: {
        seq: compactBoundary.seq,
        compacted_through_seq: 80,
        trigger: "deferred",
        request_id: "deferred-request-1",
        summary: "The first part of the chat was compacted.",
        metrics: { trigger_tokens: 180000, trigger_source: "observed", model: "claude-sonnet-5" },
        created_at: compactBoundary.created_at,
      },
      observed_context_tokens: null,
    });
  });

  test("returns the measured context size only when it was recorded after the newest compaction", async () => {
    const compactBoundary = envelopes.at(-1);
    if (!compactBoundary) throw new Error("compact-boundary fixture is required");
    const observedAt = async (offsetMs: number): Promise<unknown> => {
      await pool.query(
        `UPDATE agent_sessions SET last_context_tokens = 95000, last_context_tokens_at = $2::timestamptz WHERE id = $1`,
        [ids.paritySessionId, new Date(Date.parse(compactBoundary.created_at) + offsetMs).toISOString()],
      );
      const body = (await (await handler(sessionRequest(ids.parityTaskId), viewerContext())).json()) as {
        context_window: { observed_context_tokens: unknown };
      };
      return body.context_window.observed_context_tokens;
    };

    try {
      expect(await observedAt(1_000)).toBe(95_000);
      // Measured before the compaction: it describes a transcript that no longer exists.
      expect(await observedAt(-1_000)).toBeNull();
    } finally {
      await pool.query(
        `UPDATE agent_sessions SET last_context_tokens = NULL, last_context_tokens_at = NULL WHERE id = $1`,
        [ids.paritySessionId],
      );
    }
  });

  test("returns null metrics when a compaction receipt has no known metrics", async () => {
    const response = await handler(sessionRequest(ids.noMetricsTaskId), viewerContext());

    expect(await response.json()).toMatchObject({
      context_window: {
        latest_compaction: {
          compacted_through_seq: 1,
          trigger: "manual",
          metrics: null,
        },
      },
    });
  });

  test("counts run stats like the client over every row kind, the parity transcript and a 13k-row session", async () => {
    const countsFixture = runCountEnvelopes();
    const countsBody = (await (await handler(sessionRequest(ids.countsTaskId), viewerContext())).json()) as Record<
      string,
      unknown
    >;
    expect(countsBody.run_counts).toEqual({
      ...countClientEnvelopes(countsFixture),
      ...clientRunWindow(countsFixture),
      through_seq: countsFixture.length,
    });
    expect(countsBody.run_counts).toMatchObject({
      started_at: countsFixture[1]?.created_at,
      ended_at: countsFixture.at(-1)?.created_at,
    });
    // Hand-checked against the fixture so the in-test copy cannot drift silently. Messages: "Build it",
    // "Done", depth 0, depth "2", depth 1.5 and the sub-agent reply; the depth-1 delivery input is skipped.
    expect(countsBody.run_counts).toMatchObject({ tool_count: 2, message_count: 6, file_count: 2, thinking_count: 2 });

    const parityBody = (await (await handler(sessionRequest(ids.parityTaskId), viewerContext())).json()) as Record<
      string,
      unknown
    >;
    expect(parityBody.run_counts).toEqual({
      ...countClientEnvelopes(envelopes),
      ...clientRunWindow(envelopes),
      through_seq: envelopes.length,
    });

    const largeBody = (await (await handler(sessionRequest(ids.largeTaskId), viewerContext())).json()) as Record<
      string,
      unknown
    >;
    expect(largeBody.run_counts).toMatchObject({
      tool_count: 0,
      message_count: 37,
      file_count: 0,
      thinking_count: 0,
      through_seq: LARGE_SESSION_ROWS,
      started_at: expect.any(String),
      ended_at: null,
    });
  });

  test("returns an empty context object for a fresh session and null for a session-less task", async () => {
    const freshResponse = await handler(sessionRequest(ids.freshTaskId), viewerContext());
    expect(await freshResponse.json()).toMatchObject({
      version_count: 0,
      versions: [],
      context_window: { latest_usage: null, latest_compaction: null, observed_context_tokens: null },
      run_counts: {
        tool_count: 0,
        message_count: 0,
        file_count: 0,
        thinking_count: 0,
        through_seq: 0,
        started_at: null,
        ended_at: null,
      },
    });

    const sessionlessResponse = await handler(sessionRequest(ids.sessionlessTaskId), viewerContext());
    expect(await sessionlessResponse.json()).toMatchObject({
      version_count: 0,
      versions: [],
      context_window: null,
      run_counts: null,
    });
  });

  test("keeps session lookup queries under 10,000 shared buffers on a 13k-row toasted session", async () => {
    const explain = async (name: string, sql: string): Promise<number> => {
      const result = await pool.query<{ "QUERY PLAN": ExplainDocument[] }>(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,
        [ids.largeSessionId],
      );
      const document = result.rows[0]?.["QUERY PLAN"]?.[0];
      const plan = document?.Plan;
      if (!plan) throw new Error(`EXPLAIN did not return a root plan for ${name}`);
      const sharedBuffers = Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
      console.log(`agent-task-session ${name} EXPLAIN`, {
        sharedBuffers,
        executionMs: document["Execution Time"],
      });
      return sharedBuffers;
    };

    const versionsBuffers = await explain("versions", SESSION_VERSIONS_SQL);
    const compactionBuffers = await explain("compaction", SESSION_COMPACTION_SQL);
    const usageFallbackBuffers = await explain("usage fallback", SESSION_USAGE_FALLBACK_SQL);
    const runCountsBuffers = await explain("run counts", SESSION_RUN_COUNTS_SQL);

    // One heap pass over row headers; column filters keep TOASTed payloads unread; no index exists for these message types and adding one is out of scope (no migrations).
    expect(versionsBuffers).toBeLessThan(10_000);
    expect(compactionBuffers).toBeLessThan(10_000);
    expect(usageFallbackBuffers).toBeLessThan(10_000);
    expect(runCountsBuffers).toBeLessThan(10_000);
  });
});
