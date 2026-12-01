import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import { createUsageStore } from "../usage-store.ts";

function createPoolReturning(rows: Array<Record<string, unknown>>) {
  const queries: string[] = [];
  const paramsList: unknown[][] = [];
  const pool = {
    query: mock(async (sql: string, params: unknown[] = []) => {
      queries.push(sql);
      paramsList.push(params);
      return { rows };
    }),
  } as unknown as PgPool;
  return { pool, queries, paramsList };
}

function createPoolWithHandlers(
  handlers: Array<{ match: (sql: string) => boolean; rows: Array<Record<string, unknown>> }>,
) {
  const queries: string[] = [];
  const pool = {
    query: mock(async (sql: string) => {
      queries.push(sql);
      const handler = handlers.find((h) => h.match(sql));
      return { rows: handler?.rows ?? [] };
    }),
  } as unknown as PgPool;
  return { pool, queries };
}

describe("usage-store v2 session aggregation", () => {
  test("keeps Studio and subscription token counters separate without changing credit spend", async () => {
    const studioTokens = {
      input_tokens: 40,
      output_tokens: 10,
      cache_read_input_tokens: 70,
      cache_creation_input_tokens: 5,
    };
    const subscriptionTokens = {
      input_tokens: 60,
      output_tokens: 20,
      cache_read_input_tokens: 90,
      cache_creation_input_tokens: 8,
    };
    const { pool, queries } = createPoolReturning([
      {
        user_id: "user-1",
        email: "member@example.test",
        name: null,
        total_input_tokens: "100",
        total_output_tokens: "30",
        total_cost_usd: "1.5",
        total_records: "4",
        run_count: "2",
        token_cost_usd: "1.25",
        image_gen_cost_usd: "0.25",
        video_gen_cost_usd: "0",
        connector_usage_cost_usd: "0",
        other_cost_usd: "0",
        image_gen_count: "1",
        video_gen_count: "0",
        studio_tokens: studioTokens,
        subscription_tokens: subscriptionTokens,
      },
    ]);
    const store = createUsageStore(pool, { costBasis: "studio_billable" });
    const filters = { teamId: "team-1", userId: "user-1" };
    const summary = await store.getSummary(filters);
    const [user] = await store.getByUser(filters);
    for (const result of [summary, user]) {
      expect(result).toMatchObject({
        studio_tokens: studioTokens,
        subscription_tokens: subscriptionTokens,
        total_cost_usd: 1.5,
        token_cost_usd: 1.25,
      });
    }
    for (const sql of queries) {
      expect(sql).toContain("ur.type = 'token' AND ur.funding_source = 'studio'");
      expect(sql).toContain("ur.type = 'token' AND ur.funding_source = 'personal_subscription'");
      expect(sql).toContain("SUM(ur.cache_read_input_tokens)");
      expect(sql).toContain("SUM(ur.cache_creation_input_tokens)");
      expect(sql).toContain("SUM(ur.studio_billable_cost_usd)");
      expect(sql).toContain("ur.team_id = $1");
      expect(sql).toContain("ur.user_id = $2");
    }
  });

  test("reads zero token counters when a row carries no token-source columns", async () => {
    const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const { pool } = createPoolReturning([
      {
        user_id: "user-1",
        email: "member@example.test",
        name: null,
        total_input_tokens: "10",
        total_output_tokens: "20",
        total_cost_usd: "1.5",
        total_records: "2",
        run_count: "1",
        token_cost_usd: "1.5",
        image_gen_cost_usd: "0",
        video_gen_cost_usd: "0",
        connector_usage_cost_usd: "0",
        other_cost_usd: "0",
        image_gen_count: "0",
        video_gen_count: "0",
        studio_tokens: null,
      },
    ]);
    const store = createUsageStore(pool, { costBasis: "studio_billable" });
    const summary = await store.getSummary({ teamId: "team-1" });
    const [user] = await store.getByUser({ teamId: "team-1" });

    for (const result of [summary, user]) {
      expect(result).toMatchObject({ studio_tokens: zero, subscription_tokens: zero, total_cost_usd: 1.5 });
    }
    expect(summary.studio_tokens).not.toBe(user?.studio_tokens);
  });

  test("summary run_count counts both legacy runs and v2 sessions", async () => {
    const { pool, queries } = createPoolReturning([
      {
        total_input_tokens: "10",
        total_output_tokens: "20",
        total_cost_usd: "1.5",
        total_records: "2",
        token_cost_usd: "1.25",
        image_gen_cost_usd: "0.25",
        video_gen_cost_usd: "0",
        connector_usage_cost_usd: "0",
        other_cost_usd: "0.1",
        image_gen_count: "1",
        video_gen_count: "0",
        run_count: "2",
      },
    ]);

    const summary = await createUsageStore(pool).getSummary({});

    expect(summary.run_count).toBe(2);
    expect(summary.other_cost_usd).toBe(0.1);
    expect(queries[0]).toContain("ur.type NOT IN ('token', 'image_gen', 'video_gen', 'connector_usage')");
    expect(queries[0]).toContain("COUNT(DISTINCT COALESCE(ur.run_id::text, ur.session_id::text)) AS run_count");
  });

  test("studio-billable basis excludes personal-provider cost from credit spend", async () => {
    const { pool, queries } = createPoolReturning([
      {
        total_input_tokens: "10",
        total_output_tokens: "20",
        total_cost_usd: "1.5",
        total_records: "2",
        token_cost_usd: "1.25",
        image_gen_cost_usd: "0.25",
        video_gen_cost_usd: "0",
        connector_usage_cost_usd: "0",
        other_cost_usd: "0",
        image_gen_count: "1",
        video_gen_count: "0",
        run_count: "2",
      },
    ]);

    const summary = await createUsageStore(pool, { costBasis: "studio_billable" }).getSummary({ teamId: "team-1" });

    expect(summary.total_cost_usd).toBe(1.5);
    expect(queries[0]).toContain("SUM(ur.studio_billable_cost_usd)");
    expect(queries.some((sql) => sql.includes("FROM cursor_usage_events"))).toBe(false);
  });

  test("user rollup run_count counts v2 session-only usage records", async () => {
    const { pool, queries } = createPoolReturning([
      {
        user_id: "user-1",
        email: "user@example.com",
        name: null,
        total_input_tokens: "10",
        total_output_tokens: "20",
        total_cost_usd: "1.5",
        total_records: "2",
        run_count: "1",
        token_cost_usd: "1.5",
        image_gen_cost_usd: "0",
        video_gen_cost_usd: "0",
        connector_usage_cost_usd: "0",
        other_cost_usd: "0.2",
      },
    ]);

    const users = await createUsageStore(pool).getByUser({});

    expect(users[0]?.run_count).toBe(1);
    expect(users[0]?.other_cost_usd).toBe(0.2);
    expect(queries[0]).toContain("COUNT(DISTINCT COALESCE(ur.run_id::text, ur.session_id::text)) AS run_count");
  });

  test("user rollup can scope to one user without loading every team member", async () => {
    const { pool, queries, paramsList } = createPoolReturning([]);

    await createUsageStore(pool).getByUser({ teamId: "team-1", userId: "user-1" });

    expect(queries[0]).toContain("ur.team_id = $1");
    expect(queries[0]).toContain("ur.user_id = $2");
    expect(paramsList[0]).toEqual(["team-1", "user-1"]);
  });

  test("task rollup resolves tasks through agent_sessions when run_id is null", async () => {
    const { pool, queries } = createPoolReturning([
      {
        task_id: "task-1",
        task_title: "V2 generation",
        total_input_tokens: "10",
        total_output_tokens: "20",
        total_cost_usd: "1.5",
        total_records: "2",
        run_count: "1",
      },
    ]);

    const tasks = await createUsageStore(pool).getByTask({});

    expect(tasks).toEqual([
      {
        task_id: "task-1",
        task_title: "V2 generation",
        total_input_tokens: 10,
        total_output_tokens: 20,
        total_cost_usd: 1.5,
        total_records: 2,
        run_count: 1,
      },
    ]);
    expect(queries[0]).toContain("LEFT JOIN agent_sessions s ON ur.session_id = s.id");
    expect(queries[0]).toContain("JOIN tasks t ON t.id = COALESCE(r.task_id, s.task_id)");
    expect(queries[0]).toContain("COUNT(DISTINCT COALESCE(ur.run_id::text, ur.session_id::text)) AS run_count");
    expect(queries[0]).not.toContain("LIMIT 100");
  });

  test("role rollup keeps usage rows with no role instead of dropping them", async () => {
    const { pool, queries } = createPoolReturning([
      {
        role: "unassigned",
        total_input_tokens: "10",
        total_output_tokens: "20",
        total_cost_usd: "1.5",
        total_records: "2",
        run_count: "1",
      },
    ]);

    const roles = await createUsageStore(pool).getByRole({});

    expect(roles[0]?.role).toBe("unassigned");
    expect(roles[0]?.total_cost_usd).toBe(1.5);
    expect(queries[0]).toContain("COALESCE(ur.role, 'unassigned') AS role");
    expect(queries[0]).not.toContain("ur.role IS NOT NULL");
  });

  test("by-model names the models hidden behind a broker excess row", async () => {
    const { pool } = createPoolWithHandlers([
      {
        match: (sql) => sql.includes("FROM usage_records") && sql.includes("GROUP BY ur.model"),
        rows: [
          {
            model: "claude-opus-5",
            type: "token",
            total_input_tokens: "10",
            total_output_tokens: "5",
            total_cost_usd: "1.00",
            total_records: "1",
          },
        ],
      },
      {
        match: (sql) => sql.includes("FROM usage_records") && sql.includes("raw_usage_json"),
        rows: [
          {
            usage_record_id: "rec-1",
            billed_cost_usd: "10.00",
            raw_usage_json: {
              broker_model_observations_v1: {
                top_observed_model: "claude-opus-5",
                overflow: null,
                entries: [
                  {
                    provider: "anthropic",
                    model: "claude-opus-5",
                    rows: 2,
                    observed_usd: 6,
                    input_tokens: 100,
                    output_tokens: 10,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 0,
                  },
                  {
                    provider: "openai",
                    model: "gpt-5.6-terra",
                    rows: 1,
                    observed_usd: 4,
                    input_tokens: 50,
                    output_tokens: 5,
                    cache_creation_input_tokens: 0,
                    cache_read_input_tokens: 0,
                  },
                ],
              },
            },
          },
        ],
      },
    ]);

    const models = await createUsageStore(pool, { costBasis: "studio_billable" }).getByModel({});

    // The nameless bucket is gone and its $10 now carries model names.
    expect(models.some((m) => m.model === "sandbox/proxy-unattributed")).toBe(false);
    expect(models.find((m) => m.model === "gpt-5.6-terra")?.total_cost_usd).toBe(4);
    // $1 direct + $6 opus share folded onto the existing opus row.
    expect(models.find((m) => m.model === "claude-opus-5")?.total_cost_usd).toBe(7);
    const total = models.reduce((t, m) => t + m.total_cost_usd, 0);
    expect(Math.round(total * 100) / 100).toBe(11);
  });

  // Admin usage reads the same breakdown on the provider basis (cost_usd), the
  // team dashboard on studio_billable_cost_usd. The expansion must split the
  // column its caller bills on, or the two surfaces disagree.
  test("by-model splits the caller's cost column, not a fixed one", async () => {
    const seen: string[] = [];
    const pool = {
      query: mock(async (sql: string) => {
        seen.push(sql);
        return { rows: [] };
      }),
    } as unknown as import("@/db/pool.ts").PgPool;

    await createUsageStore(pool, { costBasis: "studio_billable" }).getByModel({});
    const billable = seen.find((q) => q.includes("raw_usage_json"));
    expect(billable).toContain("ur.studio_billable_cost_usd AS billed_cost_usd");

    seen.length = 0;
    await createUsageStore(pool).getByModel({});
    const provider = seen.find((q) => q.includes("raw_usage_json"));
    expect(provider).toContain("ur.cost_usd AS billed_cost_usd");
  });

  test("by-model falls back to sandbox_llm_usage for pre-enrichment excess rows", async () => {
    const { pool, queries } = createPoolWithHandlers([
      { match: (sql) => sql.includes("FROM usage_records") && sql.includes("GROUP BY ur.model"), rows: [] },
      {
        match: (sql) => sql.includes("FROM usage_records") && sql.includes("raw_usage_json"),
        rows: [{ usage_record_id: "rec-old", billed_cost_usd: "8.00", raw_usage_json: null }],
      },
      {
        match: (sql) => sql.includes("FROM sandbox_llm_usage"),
        rows: [
          {
            usage_record_id: "rec-old",
            provider: "anthropic",
            model: "claude-fable-5-1",
            rows: "3",
            observed_usd: "8.00",
            input_tokens: "10",
            output_tokens: "2",
            cache_creation_input_tokens: "0",
            cache_read_input_tokens: "0",
          },
        ],
      },
    ]);

    const models = await createUsageStore(pool, { costBasis: "studio_billable" }).getByModel({});

    expect(queries.some((q) => q.includes("FROM sandbox_llm_usage"))).toBe(true);
    expect(models.find((m) => m.model === "claude-fable-5-1")?.total_cost_usd).toBe(8);
  });

  test("daily rollup reports sandbox and transcription costs as other", async () => {
    const { pool, queries } = createPoolWithHandlers([
      {
        match: (sql) => sql.includes("GROUP BY DATE(ur.recorded_at)") && sql.includes("LIMIT 90"),
        rows: [
          {
            date: "2026-07-21",
            total_cost_usd: "1.25",
            token_cost_usd: "1",
            image_gen_cost_usd: "0",
            video_gen_cost_usd: "0",
            connector_usage_cost_usd: "0",
            other_cost_usd: "0.25",
            total_records: "2",
          },
        ],
      },
      { match: (sql) => sql.includes("GROUP BY DATE(ur.recorded_at), ur.model"), rows: [] },
    ]);

    const daily = await createUsageStore(pool).getDaily({});

    expect(daily[0]?.other_cost_usd).toBe(0.25);
    expect(queries[0]).toContain("ur.type NOT IN ('token', 'image_gen', 'video_gen', 'connector_usage')");
  });

  test("run detail accepts a v2 session id", async () => {
    const sessionId = "33333333-3333-4333-8333-333333333333";
    const { pool, queries } = createPoolWithHandlers([
      {
        match: (sql) => sql.includes("FROM usage_records"),
        rows: [
          {
            id: "usage-1",
            run_id: null,
            session_id: sessionId,
            user_id: "user-1",
            team_id: "team-1",
            type: "image_gen",
            model: "google/gemini-3.1-flash-image",
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
            cost_usd: "0.06726",
            cost_usd_source: "provider",
            reconciled_at: null,
            raw_usage_json: { usage: { cost: 0.06726 } },
            phase: "ui_design",
            role: null,
            recorded_at: "2026-06-01T00:00:00.000Z",
          },
        ],
      },
      {
        match: (sql) => sql.includes("FROM (SELECT $1::uuid AS id) requested"),
        rows: [{ task_id: "task-1", task_title: "V2 task", user_email: "u@example.com" }],
      },
    ]);

    const usage = await createUsageStore(pool).getRunUsage(sessionId);

    expect(usage).toMatchObject({
      run_id: null,
      session_id: sessionId,
      task_id: "task-1",
      task_title: "V2 task",
      user_email: "u@example.com",
      total_cost_usd: 0.06726,
    });
    expect(usage?.records[0]).toMatchObject({ run_id: null, session_id: sessionId });
    expect(queries[0]).toContain("WHERE run_id = $1 OR session_id = $1");
    expect(queries[1]).toContain("LEFT JOIN agent_sessions s ON s.id = requested.id");
  });
});

describe("usage-store insert runtime server tagging (migration 144)", () => {
  test("session-arm insert writes runtime_server_id when the turn ran on a droplet", async () => {
    const { pool, queries, paramsList } = createPoolReturning([]);

    await createUsageStore(pool).insert({
      sessionId: "11111111-1111-4111-8111-111111111111",
      type: "token",
      model: "claude-fable-5",
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.01,
      runtimeServerId: "22222222-2222-4222-8222-222222222222",
    });

    expect(queries[0]).toContain("runtime_server_id");
    expect(paramsList[0]?.[12]).toBe("22222222-2222-4222-8222-222222222222");
  });

  test("session-arm insert writes NULL runtime_server_id for non-droplet turns", async () => {
    const { pool, paramsList } = createPoolReturning([]);

    await createUsageStore(pool).insert({
      sessionId: "11111111-1111-4111-8111-111111111111",
      type: "token",
      model: "claude-fable-5",
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.01,
    });

    expect(paramsList[0]?.[12]).toBeNull();
  });

  test("session-arm insert writes personal selection and funding snapshots", async () => {
    const { pool, queries, paramsList } = createPoolReturning([]);

    await createUsageStore(pool).insert({
      sessionId: "11111111-1111-4111-8111-111111111111",
      type: "token",
      model: "gpt-5",
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.01,
      providerAuthSelectionId: "33333333-3333-4333-8333-333333333333",
      authSource: "user_subscription",
      fundingSource: "personal_subscription",
    });

    expect(queries[0]).toContain("provider_auth_selection_id, auth_source, funding_source");
    expect(paramsList[0]?.slice(13, 16)).toEqual([
      "33333333-3333-4333-8333-333333333333",
      "user_subscription",
      "personal_subscription",
    ]);
  });

  test("Studio-funded selection binds the persisted message author at $17 instead of the task creator", async () => {
    const { pool, queries, paramsList } = createPoolReturning([]);
    const persistedMessageAuthor = "44444444-4444-4444-8444-444444444444";

    await createUsageStore(pool).insert({
      sessionId: "11111111-1111-4111-8111-111111111111",
      type: "token",
      model: "claude-sonnet-5",
      inputTokens: 10,
      outputTokens: 20,
      costUsd: 0.01,
      providerAuthSelectionId: "33333333-3333-4333-8333-333333333333",
      authSource: "studio",
      fundingSource: "studio",
      actorUserId: persistedMessageAuthor,
    });

    expect(queries[0]).toContain("COALESCE($17::uuid, t.created_by)");
    expect(paramsList[0]?.slice(13, 17)).toEqual([
      "33333333-3333-4333-8333-333333333333",
      "studio",
      "studio",
      persistedMessageAuthor,
    ]);
  });

  test("generation insert writes one stable idempotency key and ignores replay", async () => {
    const { pool, queries, paramsList } = createPoolReturning([]);

    await createUsageStore(pool).insert({
      sessionId: "11111111-1111-4111-8111-111111111111",
      type: "video_gen",
      model: "bytedance/seedance-2.0-fast",
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0.42,
      costUsdSource: "provider",
      idempotencyKey: "mcp_media:11111111-1111-4111-8111-111111111111:tool-1",
    });

    expect(queries[0]).toContain("idempotency_key");
    expect(queries[0]).toContain("ON CONFLICT (idempotency_key)");
    expect(queries[0]).toContain("type IN ('image_gen', 'video_gen')");
    expect(paramsList[0]).toContain("mcp_media:11111111-1111-4111-8111-111111111111:tool-1");
  });

  test("distinguishes an idempotent replay from a missing session", async () => {
    const queries: string[] = [];
    let call = 0;
    const pool = {
      query: mock(async (sql: string) => {
        queries.push(sql);
        call++;
        if (call === 1) return { rows: [], rowCount: 0 };
        return { rows: [{ exists: true }], rowCount: 1 };
      }),
    } as unknown as PgPool;

    await expect(
      createUsageStore(pool).insert({
        sessionId: "11111111-1111-4111-8111-111111111111",
        type: "video_gen",
        model: "bytedance/seedance-2.0-fast",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.42,
        idempotencyKey: "mcp_media:11111111-1111-4111-8111-111111111111:tool-1",
      }),
    ).resolves.toBeUndefined();
    expect(queries[1]).toContain("FROM usage_records");
    expect(queries[1]).toContain("idempotency_key = $1");
  });

  test("rejects a generation insert when neither the row nor its replay key exists", async () => {
    const pool = {
      query: mock(async () => ({ rows: [], rowCount: 0 })),
    } as unknown as PgPool;

    await expect(
      createUsageStore(pool).insert({
        sessionId: "11111111-1111-4111-8111-111111111111",
        type: "video_gen",
        model: "bytedance/seedance-2.0-fast",
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0.42,
        idempotencyKey: "mcp_media:11111111-1111-4111-8111-111111111111:missing-tool",
      }),
    ).rejects.toThrow("Usage record not inserted");
  });
});

describe("usage-store standalone audio transcription usage", () => {
  const params = {
    userId: "11111111-1111-4111-8111-111111111111",
    teamId: "22222222-2222-4222-8222-222222222222",
    idempotencyKey: "same",
  };

  test("finds a completed transcription by authenticated user and key across team changes", async () => {
    const { pool, queries, paramsList } = createPoolReturning([
      {
        cost_usd: "0.0042",
        raw_usage_json: {
          transcript: "Build a launch page",
          duration_seconds: 42,
          cost_usd: 0.0042,
        },
      },
    ]);

    const usage = await createUsageStore(pool).findStandaloneAudioTranscriptionUsage(params);

    expect(usage).toEqual({ transcript: "Build a launch page", durationSeconds: 42, costUsd: 0.0042 });
    expect(queries[0]).toContain("type = 'audio_transcription'");
    expect(queries[0]).toContain("user_id = $1");
    expect(queries[0]).not.toContain("team_id IS NOT DISTINCT FROM");
    expect(queries[0]).toContain("idempotency_key = $2");
    expect(paramsList[0]).toEqual([params.userId, params.idempotencyKey]);
  });

  test("inserts fixed Whisper usage with zero tokens and local-estimate provenance", async () => {
    const { pool, queries, paramsList } = createPoolReturning([
      {
        cost_usd: "0.0042",
        raw_usage_json: {
          transcript: "Build a launch page",
          duration_seconds: 42,
          cost_usd: 0.0042,
        },
      },
    ]);

    const usage = await createUsageStore(pool).insertStandaloneAudioTranscriptionUsage({
      ...params,
      transcript: "Build a launch page",
      durationSeconds: 42,
      costUsd: 0.0042,
    });

    expect(usage).toEqual({ transcript: "Build a launch page", durationSeconds: 42, costUsd: 0.0042 });
    expect(queries[0]).toContain("'audio_transcription', 'whisper-1'");
    expect(queries[0]).toContain("0, 0");
    expect(queries[0]).toContain("'local_estimate'");
    expect(queries[0]).toContain("ON CONFLICT (user_id, idempotency_key)");
    expect(queries[0]).not.toContain("usage_records.team_id IS NOT DISTINCT FROM EXCLUDED.team_id");
    expect(paramsList[0]?.slice(0, 5)).toEqual([
      params.userId,
      params.teamId,
      0.0042,
      JSON.stringify({ transcript: "Build a launch page", duration_seconds: 42, cost_usd: 0.0042 }),
      params.idempotencyKey,
    ]);
  });

  test("rejects malformed replay payloads at the persistence boundary", async () => {
    const { pool } = createPoolReturning([{ cost_usd: "0.0042", raw_usage_json: { transcript: 42 } }]);

    const usage = await createUsageStore(pool).findStandaloneAudioTranscriptionUsage(params);

    expect(usage).toBeNull();
  });
});
