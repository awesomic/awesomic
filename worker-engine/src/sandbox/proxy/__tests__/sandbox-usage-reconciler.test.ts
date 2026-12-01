import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  decideExcess,
  SANDBOX_PROXY_EXCESS_MIN_RATIO,
  SANDBOX_PROXY_EXCESS_MIN_USD,
  SANDBOX_PROXY_EXCESS_MODEL,
  SANDBOX_PROXY_MODEL_ENTRY_CAP,
  SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY,
  SANDBOX_USAGE_ATTRIBUTION_MAX_AGE_DAYS,
  SANDBOX_USAGE_RECONCILE_GRACE_MS,
  SANDBOX_USAGE_SWEEP_INTERVAL_MS,
  SANDBOX_USAGE_SWEEP_LOCK_KEY,
  sweepSandboxLlmUsage,
} from "../sandbox-usage-reconciler.ts";

describe("billing contract constants (characterization)", () => {
  test("wire-visible values are pinned and distinct from the rt_ sweep", () => {
    expect(SANDBOX_PROXY_EXCESS_MIN_USD).toBe(0.05);
    expect(SANDBOX_PROXY_EXCESS_MIN_RATIO).toBe(0.1);
    expect(SANDBOX_PROXY_EXCESS_MODEL).toBe("sandbox/proxy-unattributed");
    expect(SANDBOX_USAGE_RECONCILE_GRACE_MS).toBe(5 * 60 * 1000);
    expect(SANDBOX_USAGE_SWEEP_INTERVAL_MS).toBe(10 * 60 * 1000);
    // Distinct advisory-lock key so the sbx_ and rt_ sweeps never serialize each other.
    expect(SANDBOX_USAGE_SWEEP_LOCK_KEY).toBe(874_512_002);
    expect(SANDBOX_USAGE_ATTRIBUTION_MAX_AGE_DAYS).toBe(14);
  });
});

describe("decideExcess", () => {
  test("honest parser-charged turn (observed ≈ reported) does not bill", () => {
    // The whole point of excess-netting: an sbx_ turn already parser-charged into
    // usage_records nets to ~$0 and never double-bills off the broker floor.
    expect(decideExcess(1.0, 0.98).bill).toBe(false);
    expect(decideExcess(1.0, 1.2).bill).toBe(false); // reported above observed (host-side extras)
  });

  test("thin turn (zero-billable parser row → reported 0) bills the full low observed cost", () => {
    const d = decideExcess(0.0042, 0);
    expect(d.bill).toBe(true);
    expect(d.excessUsd).toBe(0.0042);
  });

  test("small absolute drift under the USD floor does not bill even at high ratio", () => {
    expect(decideExcess(0.06, 0.02).bill).toBe(false);
  });

  test("drift within the 10% ratio band does not bill on large turns", () => {
    expect(decideExcess(20.0, 19.0).bill).toBe(false);
    expect(decideExcess(20.0, 17.0).bill).toBe(true); // 15% drift bills
  });
});

interface ScriptedCall {
  sql: string;
  params: unknown[];
}

/** Pool stub whose single client answers queries by SQL substring. */
function createScriptedPool(handlers: Array<{ match: string; rows?: unknown[]; rowCount?: number }>) {
  const calls: ScriptedCall[] = [];
  const client = {
    query: mock(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const handler = handlers.find((h) => sql.includes(h.match));
      return { rows: handler?.rows ?? [], rowCount: handler?.rowCount ?? handler?.rows?.length ?? 0 };
    }),
    release: mock(() => {}),
  };
  const pool = { connect: mock(async () => client) } as unknown as PgPool;
  return { pool, client, calls };
}

const GROUP_ROW = { session_id: "ses-1" };

const USAGE_NOW_MS = Date.now();
const USAGE_ROWS = [
  {
    id: "u-1",
    provider: "anthropic",
    model: "claude-fable-5",
    input_tokens: "10",
    output_tokens: "20",
    cache_creation_input_tokens: "0",
    cache_read_input_tokens: "0",
    effective_cost_usd: "6.00",
    recorded_at: new Date(USAGE_NOW_MS - 15 * 60 * 1000),
  },
  {
    id: "u-2",
    provider: "openai",
    model: "gpt-5",
    input_tokens: "30",
    output_tokens: "40",
    cache_creation_input_tokens: "0",
    cache_read_input_tokens: "0",
    effective_cost_usd: "4.00",
    recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
  },
];

describe("sweepSandboxLlmUsage", () => {
  test("returns skipped when the advisory sweep lock is held elsewhere", async () => {
    const { pool, calls } = createScriptedPool([{ match: "pg_try_advisory_lock", rows: [{ locked: false }] }]);
    const result = await sweepSandboxLlmUsage({ pool });
    expect(result.skipped).toBe(true);
    // No unlock and no group scan when the lock was never acquired.
    expect(calls.some((c) => c.sql.includes("GROUP BY"))).toBe(false);
  });

  test("bills the excess in one transaction: strict INSERT..SELECT attribution + settle marks", async () => {
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: USAGE_ROWS },
      { match: "FROM usage_records", rows: [{ reported: "2.00" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-1" }], rowCount: 1 },
      { match: "UPDATE sandbox_llm_usage", rowCount: 2 },
    ]);

    const result = await sweepSandboxLlmUsage({ pool });

    expect(result.billedGroups).toBe(1);
    expect(result.billedUsd).toBeCloseTo(8.0, 6);
    const insert = calls.find((c) => c.sql.includes("INSERT INTO usage_records"));
    expect(insert?.sql).toContain("FROM agent_sessions s");
    expect(insert?.params).toContain(SANDBOX_PROXY_EXCESS_MODEL);
    expect(insert?.params).toContain("ses-1");
    const raw = JSON.parse(String(insert?.params?.[3]));
    expect(raw.broker_model_observations_v1.entries.map((entry: { model: string }) => entry.model)).toEqual([
      "claude-fable-5",
      "gpt-5",
    ]);
    expect(
      raw.broker_model_observations_v1.entries.every((entry: Record<string, unknown>) => !("billed_usd" in entry)),
    ).toBe(true);
    const settle = calls.find((c) => c.sql.includes("UPDATE sandbox_llm_usage"));
    expect(settle?.sql).toContain("reconciled_at = NOW()");
    expect(settle?.params?.[0]).toBe("bill-1");
    expect(settle?.params?.[1]).toEqual(["u-1", "u-2"]);
    // Reported window is scoped to sandbox/host LLM parser rows and excludes prior excess.
    const reported = calls.find((c) => c.sql.includes("FROM usage_records") && c.sql.includes("SUM"));
    expect(reported?.sql).toContain("runtime_server_id IS NULL");
    expect(reported?.sql).toContain("model <> ");
    // Personal provider cost must not mask missing Studio-funded spend.
    expect(reported?.sql).toContain("SUM(studio_billable_cost_usd)");
    expect(reported?.sql).not.toContain("SUM(cost_usd)");
    // Regression: the reported sum must count only LLM `token` rows. media
    // (image_gen/video_gen) and sandbox_compute rows share runtime_server_id IS
    // NULL, so without this filter they inflate "already-reported", understate
    // the excess and under-bill the LLM turn (the rt_ mirror avoids this via its
    // runtime_server_id = <droplet> scope, which drops those null-id rows).
    expect(reported?.sql).toContain("type = 'token'");
    // The broker never observes Cursor traffic, so a billed Cursor row must not
    // offset broker-observed Anthropic/OpenAI usage on the same turn.
    expect(reported?.sql).toContain("model NOT LIKE $6");
    expect(reported?.params?.[5]).toBe("cursor/%");
    // Transactional: BEGIN before the row lock, COMMIT after the settle, no ROLLBACK.
    expect(calls.some((c) => c.sql === "BEGIN")).toBe(true);
    expect(calls.some((c) => c.sql === "COMMIT")).toBe(true);
    expect(calls.some((c) => c.sql === "ROLLBACK")).toBe(false);
    expect(calls.some((c) => c.sql.includes("pg_advisory_unlock"))).toBe(true);
  });

  test("writes deterministic capped broker attribution without changing billing inputs", async () => {
    const rows = Array.from({ length: SANDBOX_PROXY_MODEL_ENTRY_CAP + 1 }, (_, i) => ({
      id: `u-${i}`,
      provider: "provider",
      model: i === SANDBOX_PROXY_MODEL_ENTRY_CAP ? "top-overflow" : `model-${String(i).padStart(2, "0")}`,
      input_tokens: "10",
      output_tokens: "20",
      cache_creation_input_tokens: "1",
      cache_read_input_tokens: "2",
      effective_cost_usd: i === SANDBOX_PROXY_MODEL_ENTRY_CAP ? "99" : "1",
      recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
    }));
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-cap" }], rowCount: 1 },
      { match: "UPDATE sandbox_llm_usage", rowCount: rows.length },
    ]);
    const result = await sweepSandboxLlmUsage({ pool });
    expect(result.billedUsd).toBe(115);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO usage_records"));
    const raw = JSON.parse(String(insert?.params?.[3])) as Record<string, any>;
    const observations = raw[SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY];
    expect(observations.entries).toHaveLength(SANDBOX_PROXY_MODEL_ENTRY_CAP);
    expect(observations.overflow).toEqual({ rows: 1, observed_usd: 1 });
    expect(observations.top_observed_model).toBe("top-overflow");
    expect(observations.entries.map((entry: any) => entry.model)).toEqual(
      observations.entries
        .map((entry: any) => entry.model)
        .slice()
        .sort(),
    );
    expect(insert?.params?.[2]).toBe(115);
  });

  test("conserves locked row count and gross observed cost", async () => {
    const rows = [
      {
        id: "a",
        provider: "p",
        model: "m1",
        input_tokens: "1",
        output_tokens: "2",
        cache_creation_input_tokens: "0",
        cache_read_input_tokens: "0",
        effective_cost_usd: "0.10",
        recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
      },
      {
        id: "b",
        provider: "p",
        model: "m2",
        input_tokens: "3",
        output_tokens: "4",
        cache_creation_input_tokens: "0",
        cache_read_input_tokens: "0",
        effective_cost_usd: "0.20",
        recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
      },
    ];
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-conserve" }], rowCount: 1 },
      { match: "UPDATE sandbox_llm_usage", rowCount: 2 },
    ]);
    await sweepSandboxLlmUsage({ pool });
    const insert = calls.find((call) => call.sql.includes("INSERT INTO usage_records"));
    const observations = JSON.parse(String(insert?.params?.[3]))[SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY];
    expect(observations.entries.reduce((sum: number, entry: any) => sum + entry.rows, 0)).toBe(2);
    expect(
      Math.round(observations.entries.reduce((sum: number, entry: any) => sum + entry.observed_usd, 0) * 1_000_000) /
        1_000_000,
    ).toBe(0.3);
  });

  test("honest turn (observed ≈ reported) settles unbilled without touching usage_records", async () => {
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: USAGE_ROWS },
      { match: "FROM usage_records", rows: [{ reported: "9.80" }] },
      { match: "UPDATE sandbox_llm_usage", rowCount: 2 },
    ]);

    const result = await sweepSandboxLlmUsage({ pool });

    expect(result.billedGroups).toBe(0);
    expect(result.settledRows).toBe(2);
    expect(calls.some((c) => c.sql.includes("INSERT INTO usage_records"))).toBe(false);
    const settle = calls.find((c) => c.sql.includes("UPDATE sandbox_llm_usage"));
    expect(settle?.params?.[0]).toBeNull(); // billed_usage_record_id NULL
  });

  test("bills a low-cost thin observation in full and settles it against that bill", async () => {
    const lowCostRows = [
      {
        id: "u-thin-low-cost",
        effective_cost_usd: "0.0042",
        recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
      },
    ];
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: lowCostRows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-thin-low-cost" }], rowCount: 1 },
      { match: "UPDATE sandbox_llm_usage", rowCount: 1 },
    ]);

    const result = await sweepSandboxLlmUsage({ pool });

    expect(result.billedGroups).toBe(1);
    expect(result.billedUsd).toBe(0.0042);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO usage_records"));
    expect(insert?.params?.[2]).toBe(0.0042);
    const settle = calls.find((call) => call.sql.includes("UPDATE sandbox_llm_usage"));
    expect(settle?.params?.[0]).toBe("bill-thin-low-cost");
    expect(settle?.params?.[1]).toEqual(["u-thin-low-cost"]);
  });

  test("nets a parser row recorded before its asynchronous broker observation", async () => {
    const brokerRecordedAt = new Date(USAGE_NOW_MS - 10 * 60 * 1000);
    const parserRecordedAt = new Date(brokerRecordedAt.getTime() - 30_000);
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      {
        match: "FOR UPDATE OF u",
        rows: [{ id: "u-late-broker", effective_cost_usd: "1.00", recorded_at: brokerRecordedAt }],
      },
      { match: "FROM usage_records", rows: [{ reported: "1.00" }] },
      { match: "UPDATE sandbox_llm_usage", rowCount: 1 },
    ]);

    const result = await sweepSandboxLlmUsage({ pool });

    const reported = calls.find((call) => call.sql.includes("FROM usage_records") && call.sql.includes("SUM"));
    expect((reported?.params[1] as Date).getTime()).toBeLessThanOrEqual(parserRecordedAt.getTime());
    expect((reported?.params[2] as Date).getTime()).toBeGreaterThan(brokerRecordedAt.getTime());
    expect(result.billedGroups).toBe(0);
    expect(result.settledRows).toBe(1);
    expect(calls.some((call) => call.sql.includes("INSERT INTO usage_records"))).toBe(false);
  });

  test("ignores an observability-only abort estimate with zero billable cost", async () => {
    const estimateRows = [
      {
        id: "u-estimate",
        effective_cost_usd: "0",
        recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
      },
    ];
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: estimateRows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "UPDATE sandbox_llm_usage", rowCount: 1 },
    ]);

    const result = await sweepSandboxLlmUsage({ pool });

    expect(result.billedGroups).toBe(0);
    expect(result.billedUsd).toBe(0);
    expect(result.settledRows).toBe(1);
    expect(calls.some((c) => c.sql.includes("INSERT INTO usage_records"))).toBe(false);
    const settle = calls.find((c) => c.sql.includes("UPDATE sandbox_llm_usage"));
    expect(settle?.params?.[0]).toBeNull();
  });

  test("a re-run finds nothing: settled rows are excluded by the reconciled_at IS NULL scan", async () => {
    // Idempotency at the unit level: the eligible-group + row-lock scans both
    // filter `reconciled_at IS NULL`, so once the first sweep stamped the rows a
    // second sweep sees an empty backlog and bills nothing again (the partial
    // idx_sandbox_llm_usage_unreconciled index backs this in prod).
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [] },
    ]);
    const result = await sweepSandboxLlmUsage({ pool });
    expect(result.groups).toBe(0);
    expect(result.billedGroups).toBe(0);
    const eligible = calls.find((c) => c.sql.includes("GROUP BY u.session_id"));
    expect(eligible?.sql).toContain("reconciled_at IS NULL");
    const anyLock = calls.find((c) => c.sql.includes("FOR UPDATE OF u"));
    expect(anyLock).toBeUndefined();
  });

  test("young attribution miss retries later; stale miss escapes as settled-unbilled", async () => {
    const youngRows = USAGE_ROWS.map((r) => ({ ...r, recorded_at: new Date(Date.now() - 24 * 60 * 60 * 1000) }));
    const staleRows = USAGE_ROWS.map((r) => ({
      ...r,
      recorded_at: new Date(Date.now() - (SANDBOX_USAGE_ATTRIBUTION_MAX_AGE_DAYS + 1) * 24 * 60 * 60 * 1000),
    }));
    const young = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: youngRows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [], rowCount: 0 }, // session deleted
    ]);
    const youngResult = await sweepSandboxLlmUsage({ pool: young.pool });
    expect(youngResult.billedGroups).toBe(0);
    expect(young.calls.some((c) => c.sql === "ROLLBACK")).toBe(true);
    expect(young.calls.some((c) => c.sql.includes("UPDATE sandbox_llm_usage"))).toBe(false);

    const stale = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: staleRows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [], rowCount: 0 },
      { match: "UPDATE sandbox_llm_usage", rowCount: 2 },
    ]);
    const staleResult = await sweepSandboxLlmUsage({ pool: stale.pool });
    expect(staleResult.escapedRows).toBe(2);
    const settle = stale.calls.find((c) => c.sql.includes("UPDATE sandbox_llm_usage"));
    expect(settle?.params?.[0]).toBeNull();
    expect(stale.calls.filter((c) => c.sql === "COMMIT")).toHaveLength(1);
  });

  test("conservation violation fails open: billing proceeds, enrichment is omitted", async () => {
    // Sub-round6 costs: each per-entry accumulation rounds to 0, while the
    // group total rounds to 0.000001 — an engineered conservation mismatch.
    const rows = Array.from({ length: 3 }, (_, i) => ({
      id: `u-${i}`,
      provider: "anthropic",
      model: "claude-haiku-4-5",
      input_tokens: "1",
      output_tokens: "1",
      cache_creation_input_tokens: "0",
      cache_read_input_tokens: "0",
      effective_cost_usd: "0.0000004",
      recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
    }));
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-failopen" }], rowCount: 1 },
      { match: "UPDATE sandbox_llm_usage", rowCount: rows.length },
    ]);
    const result = await sweepSandboxLlmUsage({ pool });
    // Billing is untouched by the audit-view failure…
    expect(result.billedGroups).toBe(1);
    const insert = calls.find((call) => call.sql.includes("INSERT INTO usage_records"));
    expect(insert).toBeDefined();
    // …and the enrichment key is absent instead of thrown.
    const raw = JSON.parse(String(insert?.params?.[3])) as Record<string, unknown>;
    expect(SANDBOX_PROXY_MODEL_OBSERVATIONS_KEY in raw).toBe(false);
    const settle = calls.find((call) => call.sql.includes("UPDATE sandbox_llm_usage"));
    expect(settle?.params?.[1]).toEqual(rows.map((row) => row.id));
  });
});

// A collaborator's turn must never be netted against the creator's turn.
describe("turn-scoped attribution", () => {
  test("keeps turn identity through locking, parser netting and the durable debit", async () => {
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.session_id", rows: [{ ...GROUP_ROW, turn_id: "turn-member" }] },
      { match: "FOR UPDATE OF u", rows: USAGE_ROWS },
      { match: "FROM usage_records", rows: [{ reported: "2.00" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-member" }] },
    ]);
    const result = await sweepSandboxLlmUsage({ pool });
    expect(result.billedUsd).toBe(8);
    const lock = calls.find((call) => call.sql.includes("FOR UPDATE OF u"));
    expect(lock?.params).toContain("turn-member");
    const reported = calls.find((call) => call.sql.includes("FROM usage_records"));
    expect(reported?.params).toContain("turn-member");
    expect(reported?.sql).toContain("raw_usage_json->>'message_id'");
    expect(reported?.sql).toContain("SUM(studio_billable_cost_usd)");
    expect(reported?.sql).toContain("type = 'token'");
    const debit = calls.find((call) => call.sql.includes("INSERT INTO usage_records"));
    expect(debit?.params).toContain("turn-member");
    expect(debit?.sql).toContain("m.session_id = s.id");
    expect(debit?.sql).toContain("m.role = 'user'");
    expect(debit?.sql).toContain("m.content #>> '{author,id}'");
    expect(JSON.parse(String(debit?.params[3])).message_id).toBe("turn-member");
  });
});
