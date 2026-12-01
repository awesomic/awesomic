import { describe, expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { getTestPool, isDbReachable } from "../../../__tests__/setup.ts";
import {
  buildSandboxLlmUsageRow,
  createSandboxLlmUsageRecorder,
  createSessionTeamResolver,
  upsertSandboxLlmUsage,
} from "../sandbox-llm-usage-recorder.ts";

const DB_REACHABLE = await isDbReachable();

function createPool() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: mock(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      return { rows: [], rowCount: 1 };
    }),
  } as unknown as PgPool;
  return { pool, calls };
}

const CTX = {
  attemptId: "attempt_11111111-1111-4111-8111-111111111111",
  tokenIdentity: "tokhash-abc",
  sandboxName: "sbx-1",
  sessionId: "44444444-4444-4444-8444-444444444444",
  turnScope: "55555555-5555-4555-8555-555555555555",
  teamId: "33333333-3333-4333-8333-333333333333",
};

const USAGE = {
  model: "claude-fable-5",
  inputTokens: 100,
  outputTokens: 50,
  cacheCreationInputTokens: 10,
  cacheReadInputTokens: 20,
  providerCostUsd: undefined,
};

describe("buildSandboxLlmUsageRow", () => {
  test("prices the row from the local table (never $0) and carries the attempt/token identity", () => {
    const row = buildSandboxLlmUsageRow(CTX, "anthropic", USAGE);
    expect(row.attemptId).toBe(CTX.attemptId);
    expect(row.tokenIdentity).toBe(CTX.tokenIdentity);
    expect(row.provider).toBe("anthropic");
    expect(row.costUsd).toBeGreaterThan(0);
    expect(row.providerCostUsd).toBeNull();
  });

  test("prefers the provider-reported cost when present", () => {
    const row = buildSandboxLlmUsageRow(CTX, "openrouter", { ...USAGE, providerCostUsd: 0.0042 });
    expect(row.providerCostUsd).toBe(0.0042);
  });

  test("prices OpenAI observations through the classic Codex billing source", () => {
    const row = buildSandboxLlmUsageRow(CTX, "openai", {
      ...USAGE,
      model: "gpt-5.5",
      inputTokens: 1_000_000,
      outputTokens: 100_000,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 200_000,
    });
    // gpt-5.5: $5/M uncached input + $0.50/M cached input + $30/M output.
    expect(row.costUsd).toBe(8.1);
    expect(row.provider).toBe("openai");
  });

  test("retains abort-estimate counters with zero billable cost", () => {
    const row = buildSandboxLlmUsageRow(CTX, "anthropic", { ...USAGE, providerCostUsd: 9.99 }, "observability_only");
    expect(row.inputTokens).toBe(USAGE.inputTokens);
    expect(row.outputTokens).toBe(USAGE.outputTokens);
    expect(row.costUsd).toBe(0);
    expect(row.providerCostUsd).toBeNull();
  });
});

describe("createSandboxLlmUsageRecorder", () => {
  test("upserts on attempt_id so a double-observation bills once", async () => {
    const { pool, calls } = createPool();
    const record = createSandboxLlmUsageRecorder(pool);
    record(CTX, "anthropic", USAGE);
    await Bun.sleep(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("INSERT INTO sandbox_llm_usage");
    expect(calls[0]?.sql).toContain("ON CONFLICT (attempt_id) DO UPDATE SET");
    const params = calls[0]?.params as unknown[];
    expect(params[0]).toBe(CTX.attemptId);
    expect(params).toContain(CTX.tokenIdentity);
    expect(params).toContain(CTX.sessionId);
    expect(params).toContain(CTX.turnScope);
    expect(params).toContain(CTX.teamId);
    expect(params).toContain("anthropic");
  });

  test("resolves a null team from the session before insert", async () => {
    const { pool, calls } = createPool();
    const resolveTeamId = mock(async () => "resolved-team");
    const record = createSandboxLlmUsageRecorder(pool, { resolveTeamId });
    record({ ...CTX, teamId: null }, "anthropic", USAGE);
    await Bun.sleep(1);
    expect(resolveTeamId).toHaveBeenCalledWith(CTX.sessionId);
    expect(calls[0]?.params).toContain("resolved-team");
  });

  test("a failing upsert is swallowed (observation must never throw into the proxy)", async () => {
    const pool = {
      query: mock(async () => {
        throw new Error("db down");
      }),
    } as unknown as PgPool;
    const record = createSandboxLlmUsageRecorder(pool);
    expect(() => record(CTX, "openai", USAGE)).not.toThrow();
    await Bun.sleep(1);
  });

  test.skipIf(!DB_REACHABLE)("normalizes a second observation to the final cumulative counters (one row)", async () => {
    const pool = await getTestPool();
    const attemptId = `attempt_${randomUUID()}`;
    const base = { ...CTX, attemptId, sessionId: null, turnScope: null, teamId: null };
    await upsertSandboxLlmUsage(pool, buildSandboxLlmUsageRow(base, "anthropic", { ...USAGE, outputTokens: 10 }));
    await upsertSandboxLlmUsage(pool, buildSandboxLlmUsageRow(base, "anthropic", { ...USAGE, outputTokens: 77 }));
    const { rows } = await pool.query<{ n: string; output_tokens: string }>(
      `SELECT COUNT(*)::text AS n, MAX(output_tokens)::text AS output_tokens
         FROM sandbox_llm_usage WHERE attempt_id = $1`,
      [attemptId],
    );
    expect(rows[0]).toEqual({ n: "1", output_tokens: "77" });
    await pool.query(`DELETE FROM sandbox_llm_usage WHERE attempt_id = $1`, [attemptId]);
  });

  test.skipIf(!DB_REACHABLE)("createSessionTeamResolver returns null for an unknown session", async () => {
    const pool = await getTestPool();
    const resolve = createSessionTeamResolver(pool);
    expect(await resolve(randomUUID())).toBeNull();
  });
});
