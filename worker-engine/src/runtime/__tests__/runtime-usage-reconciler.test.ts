import { describe, expect, mock, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import {
  decideExcess,
  RUNTIME_PROXY_EXCESS_MIN_RATIO,
  RUNTIME_PROXY_EXCESS_MIN_USD,
  RUNTIME_PROXY_EXCESS_MODEL,
  RUNTIME_USAGE_ATTRIBUTION_MAX_AGE_DAYS,
  RUNTIME_USAGE_RECONCILE_GRACE_MS,
  RUNTIME_USAGE_SWEEP_INTERVAL_MS,
  RUNTIME_USAGE_SWEEP_LOCK_KEY,
  sweepRuntimeLlmUsage,
} from "../runtime-usage-reconciler.ts";

describe("billing contract constants (characterization)", () => {
  test("wire-visible values are pinned", () => {
    expect(RUNTIME_PROXY_EXCESS_MIN_USD).toBe(0.05);
    expect(RUNTIME_PROXY_EXCESS_MIN_RATIO).toBe(0.1);
    expect(RUNTIME_PROXY_EXCESS_MODEL).toBe("runtime/proxy-unattributed");
    expect(RUNTIME_USAGE_RECONCILE_GRACE_MS).toBe(5 * 60 * 1000);
    expect(RUNTIME_USAGE_SWEEP_INTERVAL_MS).toBe(10 * 60 * 1000);
    expect(RUNTIME_USAGE_SWEEP_LOCK_KEY).toBe(874_512_001);
    expect(RUNTIME_USAGE_ATTRIBUTION_MAX_AGE_DAYS).toBe(14);
  });
});

describe("decideExcess", () => {
  test("honest turn (observed ≈ reported) does not bill", () => {
    expect(decideExcess(1.0, 0.98).bill).toBe(false);
    expect(decideExcess(1.0, 1.2).bill).toBe(false); // reported above observed (host-side extras)
  });

  test("small absolute drift under the USD floor does not bill even at high ratio", () => {
    // observed 0.06 vs reported 0.02: 200% over, but excess 0.04 < $0.05 floor.
    expect(decideExcess(0.06, 0.02).bill).toBe(false);
  });

  test("large unattributed spend bills the full excess", () => {
    const d = decideExcess(10.0, 2.0);
    expect(d.bill).toBe(true);
    expect(d.excessUsd).toBe(8.0);
  });

  test("drift within the 10% ratio band does not bill on large turns", () => {
    // 5% drift on a $20 group: excess $1 > $0.05 floor but < 10% of observed.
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

const GROUP_ROW = {
  server_id: "srv-1",
  session_id: "ses-1",
};

const USAGE_NOW_MS = Date.now();
const USAGE_ROWS = [
  {
    id: "u-1",
    effective_cost_usd: "6.00",
    token_created_at: new Date(USAGE_NOW_MS - 30 * 60 * 1000),
    token_terminal_at: new Date(USAGE_NOW_MS),
    recorded_at: new Date(USAGE_NOW_MS - 15 * 60 * 1000),
  },
  {
    id: "u-2",
    effective_cost_usd: "4.00",
    token_created_at: new Date(USAGE_NOW_MS - 30 * 60 * 1000),
    token_terminal_at: new Date(USAGE_NOW_MS),
    recorded_at: new Date(USAGE_NOW_MS - 10 * 60 * 1000),
  },
];

describe("sweepRuntimeLlmUsage", () => {
  test("returns skipped when the advisory sweep lock is held elsewhere", async () => {
    const { pool, calls } = createScriptedPool([{ match: "pg_try_advisory_lock", rows: [{ locked: false }] }]);
    const result = await sweepRuntimeLlmUsage({ pool });
    expect(result.skipped).toBe(true);
    // No unlock and no group scan when the lock was never acquired.
    expect(calls.some((c) => c.sql.includes("GROUP BY"))).toBe(false);
  });

  test("bills the excess in one transaction: strict INSERT..SELECT attribution + settle marks", async () => {
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.server_id, u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: USAGE_ROWS },
      { match: "FROM usage_records", rows: [{ reported: "2.00" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-1" }], rowCount: 1 },
      { match: "UPDATE runtime_llm_usage", rowCount: 2 },
    ]);

    const result = await sweepRuntimeLlmUsage({ pool });

    expect(result.billedGroups).toBe(1);
    expect(result.billedUsd).toBeCloseTo(8.0, 6);
    const insert = calls.find((c) => c.sql.includes("INSERT INTO usage_records"));
    expect(insert?.sql).toContain("FROM agent_sessions s");
    expect(insert?.params).toContain(RUNTIME_PROXY_EXCESS_MODEL);
    expect(insert?.params).toContain("srv-1");
    const settle = calls.find((c) => c.sql.includes("UPDATE runtime_llm_usage"));
    expect(settle?.params?.[0]).toBe("bill-1");
    expect(settle?.params?.[1]).toEqual(["u-1", "u-2"]);
    // Reported window excludes previously billed excess rows.
    const reported = calls.find((c) => c.sql.includes("FROM usage_records") && c.sql.includes("SUM"));
    expect(reported?.sql).toContain("model <> ");
    // The broker never observes Cursor traffic, so a billed Cursor row must not
    // offset broker-observed usage on the same turn.
    expect(reported?.sql).toContain("model NOT LIKE $7");
    expect(reported?.params?.[6]).toBe("cursor/%");
    // Transactional: BEGIN before the row lock, COMMIT after the settle, no ROLLBACK.
    expect(calls.some((c) => c.sql === "BEGIN")).toBe(true);
    expect(calls.some((c) => c.sql === "COMMIT")).toBe(true);
    expect(calls.some((c) => c.sql === "ROLLBACK")).toBe(false);
    // Lock released at the end.
    expect(calls.some((c) => c.sql.includes("pg_advisory_unlock"))).toBe(true);
  });

  test("within-tolerance groups settle unbilled without touching usage_records", async () => {
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.server_id, u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: USAGE_ROWS },
      { match: "FROM usage_records", rows: [{ reported: "9.80" }] },
      { match: "UPDATE runtime_llm_usage", rowCount: 2 },
    ]);

    const result = await sweepRuntimeLlmUsage({ pool });

    expect(result.billedGroups).toBe(0);
    expect(result.settledRows).toBe(2);
    expect(calls.some((c) => c.sql.includes("INSERT INTO usage_records"))).toBe(false);
    const settle = calls.find((c) => c.sql.includes("UPDATE runtime_llm_usage"));
    expect(settle?.params?.[0]).toBeNull(); // billed_usage_record_id NULL
  });

  test("young attribution miss retries later; stale miss escapes as settled-unbilled", async () => {
    // Age is measured relative to the run time, so both fixtures are derived from
    // `Date.now()` rather than a fixed calendar date — a hardcoded `recorded_at`
    // silently crosses the max-age threshold as real time passes and flips the
    // young case into the stale branch.
    const youngRows = USAGE_ROWS.map((r) => ({
      ...r,
      recorded_at: new Date(Date.now() - 24 * 60 * 60 * 1000),
    }));
    const staleRows = USAGE_ROWS.map((r) => ({
      ...r,
      recorded_at: new Date(Date.now() - (RUNTIME_USAGE_ATTRIBUTION_MAX_AGE_DAYS + 1) * 24 * 60 * 60 * 1000),
    }));
    const young = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.server_id, u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: youngRows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [], rowCount: 0 }, // session deleted
    ]);
    const youngResult = await sweepRuntimeLlmUsage({ pool: young.pool });
    expect(youngResult.billedGroups).toBe(0);
    expect(young.calls.some((c) => c.sql === "ROLLBACK")).toBe(true);
    expect(young.calls.some((c) => c.sql.includes("UPDATE runtime_llm_usage"))).toBe(false);

    const stale = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.server_id, u.session_id", rows: [GROUP_ROW] },
      { match: "FOR UPDATE OF u", rows: staleRows },
      { match: "FROM usage_records", rows: [{ reported: "0" }] },
      { match: "INSERT INTO usage_records", rows: [], rowCount: 0 },
      { match: "UPDATE runtime_llm_usage", rowCount: 2 },
    ]);
    const staleResult = await sweepRuntimeLlmUsage({ pool: stale.pool });
    expect(staleResult.escapedRows).toBe(2);
    const settle = stale.calls.find((c) => c.sql.includes("UPDATE runtime_llm_usage"));
    expect(settle?.params?.[0]).toBeNull();
    expect(stale.calls.filter((c) => c.sql === "COMMIT")).toHaveLength(1);
  });
});

// A collaborator's turn must never be netted against the creator's turn.
describe("turn-scoped attribution", () => {
  test("keeps turn identity through locking, parser netting and the durable debit", async () => {
    const { pool, calls } = createScriptedPool([
      { match: "pg_try_advisory_lock", rows: [{ locked: true }] },
      { match: "GROUP BY u.server_id, u.session_id", rows: [{ ...GROUP_ROW, turn_id: "turn-member" }] },
      { match: "FOR UPDATE OF u", rows: USAGE_ROWS },
      { match: "FROM usage_records", rows: [{ reported: "2.00" }] },
      { match: "INSERT INTO usage_records", rows: [{ id: "bill-member" }] },
    ]);
    const result = await sweepRuntimeLlmUsage({ pool });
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

test("a first broker debit below five cents still spends the member budget", () => {
  expect(decideExcess(0.0042, 0)).toEqual({ observedUsd: 0.0042, reportedUsd: 0, excessUsd: 0.0042, bill: true });
});
