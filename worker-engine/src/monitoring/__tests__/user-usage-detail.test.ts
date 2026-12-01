import { describe, expect, test } from "bun:test";
import {
  assembleBrokerUsageDetails,
  assembleUserUsageDetail,
  buildBrokerUsageRecordsSql,
  buildHistoricalBrokerUsageSql,
  buildUserIdentitySql,
  buildUserUsageRunsSql,
  buildUserUsageTasksSql,
  buildUserUsageTotalsSql,
  type UserIdentityRow,
  type UserUsageRunRow,
  type UserUsageTaskRow,
  type UserUsageTotalsRow,
} from "../user-usage-detail.ts";

const USER = "00000000-0000-4000-8000-000000000001";

function totalsRow(overrides: Partial<UserUsageTotalsRow> = {}): UserUsageTotalsRow {
  return {
    total_input_tokens: "100",
    total_output_tokens: "200",
    total_cost_usd: "10",
    total_records: "5",
    run_count: "3",
    token_cost_usd: "8",
    image_gen_cost_usd: "2",
    video_gen_cost_usd: "0",
    connector_usage_cost_usd: "0",
    other_cost_usd: "0",
    ...overrides,
  };
}

function taskRow(id: string, cost: string, overrides: Partial<UserUsageTaskRow> = {}): UserUsageTaskRow {
  return {
    task_id: id,
    task_title: `Task ${id}`,
    status: "completed",
    total_input_tokens: "10",
    total_output_tokens: "20",
    total_cost_usd: cost,
    total_records: "2",
    run_count: "1",
    token_cost_usd: cost,
    image_gen_cost_usd: "0",
    video_gen_cost_usd: "0",
    connector_usage_cost_usd: "0",
    other_cost_usd: "0",
    last_activity_at: "2026-06-18T00:00:00Z",
    ...overrides,
  };
}

function runRow(taskId: string | null, runId: string | null, cost: string): UserUsageRunRow {
  return {
    task_id: taskId,
    run_id: runId,
    session_id: null,
    total_input_tokens: "5",
    total_output_tokens: "10",
    total_cost_usd: cost,
    total_records: "1",
    recorded_at: "2026-06-18T00:00:00Z",
  };
}

const identity: UserIdentityRow = { id: USER, email: "alice@example.com", name: "Alice" };

describe("buildUserUsage SQL builders", () => {
  test("broker detail is a separate batched path and historical lookup uses the billed-id index", () => {
    const records = buildBrokerUsageRecordsSql(USER, { from: "2026-05-01" });
    expect(records.sql).toContain("LIMIT 501");
    expect(records.sql).toContain("ur.model = $3");
    expect(records.sql).toContain("ur.raw_usage_json");
    expect(records.params).toEqual([USER, "2026-05-01", "sandbox/proxy-unattributed"]);
    const historical = buildHistoricalBrokerUsageSql(["record-1", "record-2"]);
    expect(historical.sql).toContain("billed_usage_record_id = ANY($1::uuid[])");
    expect(historical.sql).toContain("COALESCE(provider_cost_usd, cost_usd)");
    expect(historical.sql).toContain("GROUP BY billed_usage_record_id, provider, model");
  });

  test("scopes every query to ur.user_id = $1 with the user id as the first param", () => {
    for (const build of [buildUserUsageTotalsSql, buildUserUsageTasksSql, buildUserUsageRunsSql]) {
      const { sql, params } = build(USER, {});
      expect(sql).toContain("ur.user_id = $1");
      expect(params).toEqual([USER]);
    }
  });

  test("appends the date window after the user-id predicate, params in order", () => {
    const { sql, params } = buildUserUsageTotalsSql(USER, { from: "2026-05-01", to: "2026-05-31" });
    expect(sql).toContain("ur.user_id = $1 AND ur.recorded_at >= $2");
    expect(sql).toContain("ur.recorded_at < ($3::date + interval '1 day')");
    expect(params).toEqual([USER, "2026-05-01", "2026-05-31"]);
  });

  test("tasks query joins tasks and groups by task, ordered by cost desc", () => {
    const { sql } = buildUserUsageTasksSql(USER, {});
    expect(sql).toContain("JOIN tasks t ON t.id = COALESCE(r.task_id, s.task_id)");
    expect(sql).toContain("GROUP BY t.id, t.title, t.status");
    expect(sql).toContain("ORDER BY total_cost_usd DESC");
  });

  test("runs query groups by task + run/session attachment", () => {
    const { sql } = buildUserUsageRunsSql(USER, {});
    expect(sql).toContain("GROUP BY COALESCE(r.task_id, s.task_id), ur.run_id, ur.session_id");
  });

  test("identity query reads users without a window", () => {
    const { sql, params } = buildUserIdentitySql(USER);
    expect(sql).toContain("FROM users WHERE id = $1");
    expect(params).toEqual([USER]);
  });
});

describe("assembleBrokerUsageDetails", () => {
  test("keeps gross entries, top model, and billed amount separate", () => {
    const details = assembleBrokerUsageDetails(
      [
        {
          usage_record_id: "new-1",
          billed_cost_usd: "3.25",
          raw_usage_json: {
            broker_model_observations_v1: {
              entries: [
                {
                  provider: "anthropic",
                  model: "claude-fable-5",
                  rows: 2,
                  observed_usd: 4,
                  input_tokens: 10,
                  output_tokens: 20,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                },
              ],
              overflow: null,
              top_observed_model: "claude-fable-5",
            },
          },
        },
      ],
      [],
    );
    expect(details[0]).toMatchObject({
      billed_cost_usd: 3.25,
      approximate: false,
      label: "Broker-billed (thin) · top observed: claude-fable-5",
    });
    expect(details[0]?.entries[0]?.observed_usd).toBe(4);
  });

  test("reconstructs historical rows approximately with provider-cost fallback", () => {
    const details = assembleBrokerUsageDetails(
      [{ usage_record_id: "old-1", billed_cost_usd: "8", raw_usage_json: null }],
      [
        {
          usage_record_id: "old-1",
          provider: "openai",
          model: "gpt-5",
          rows: "2",
          observed_usd: "7.5",
          input_tokens: "12",
          output_tokens: "4",
          cache_creation_input_tokens: "1",
          cache_read_input_tokens: "2",
        },
      ],
    );
    expect(details[0]).toMatchObject({ billed_cost_usd: 8, approximate: true, label: "Broker-billed (thin)" });
    expect(details[0]?.entries[0]?.observed_usd).toBe(7.5);
  });

  test("malformed and unknown-version JSON falls back to the opaque label", () => {
    const details = assembleBrokerUsageDetails(
      [
        { usage_record_id: "bad", billed_cost_usd: "1", raw_usage_json: "not-json" },
        { usage_record_id: "unknown", billed_cost_usd: "2", raw_usage_json: { broker_model_observations_v2: {} } },
      ],
      [],
    );
    expect(details.map((detail) => detail.label)).toEqual(["Broker-billed (thin)", "Broker-billed (thin)"]);
    expect(details.every((detail) => detail.entries.length === 0 && detail.approximate === false)).toBe(true);
  });

  test("oversized attribution falls back without exposing untrusted detail", () => {
    const details = assembleBrokerUsageDetails(
      [
        {
          usage_record_id: "oversized",
          billed_cost_usd: "2",
          raw_usage_json: {
            broker_model_observations_v1: {
              entries: Array.from({ length: 17 }, (_, index) => ({
                provider: "p",
                model: `m-${index}`,
                rows: 1,
                observed_usd: 1,
                input_tokens: 0,
                output_tokens: 0,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              })),
              overflow: null,
              top_observed_model: "m-0",
            },
          },
        },
      ],
      [],
    );
    expect(details[0]?.label).toBe("Broker-billed (thin)");
    expect(details[0]?.entries).toEqual([]);
  });
});

describe("assembleUserUsageDetail", () => {
  test("nests runs under their task, sorted by cost desc", () => {
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "9" }),
      [taskRow("t1", "6"), taskRow("t2", "3")],
      [runRow("t1", "rA", "2"), runRow("t1", "rB", "4"), runRow("t2", "rC", "3")],
    );

    expect(detail.user_id).toBe(USER);
    expect(detail.email).toBe("alice@example.com");
    expect(detail.task_count).toBe(2);
    expect(detail.tasks[0]!.task_id).toBe("t1");
    expect(detail.tasks[0]!.runs.map((r) => r.run_id)).toEqual(["rB", "rA"]);
    expect(detail.tasks[1]!.runs.map((r) => r.run_id)).toEqual(["rC"]);
    expect(detail.unattributed_cost_usd).toBe(0);
  });

  test("surfaces spend on deleted/unresolved tasks as unattributed, dropping orphan runs", () => {
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "10" }),
      [taskRow("t1", "6")],
      [runRow("t1", "rA", "6"), runRow(null, "orphan", "4")],
    );

    expect(detail.tasks).toHaveLength(1);
    expect(detail.tasks[0]!.runs.map((r) => r.run_id)).toEqual(["rA"]);
    expect(detail.unattributed_cost_usd).toBeCloseTo(4, 5);
  });

  test("classifies standalone Other spend without reporting it as deleted task spend", () => {
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "10.5", other_cost_usd: "0.5" }),
      [taskRow("t1", "10")],
      [runRow("t1", "rA", "10")],
    );

    expect(detail.other_cost_usd).toBe(0.5);
    expect(detail.unattributed_cost_usd).toBe(0);
  });

  test("does not subtract task-attached Other spend twice from unattributed spend", () => {
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "11.5", other_cost_usd: "1.5" }),
      [taskRow("t1", "11", { token_cost_usd: "10", other_cost_usd: "1" })],
      [runRow("t1", "rA", "11")],
    );

    expect(detail.unattributed_cost_usd).toBe(0);
  });

  test("normalizes pg Date timestamps to ISO strings (not String(Date) garbage)", () => {
    const d = new Date("2026-06-19T04:00:00.000Z");
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "5" }),
      [taskRow("t1", "5", { last_activity_at: d })],
      [{ ...runRow("t1", "rA", "5"), recorded_at: d }],
    );
    expect(detail.tasks[0]!.last_activity_at).toBe("2026-06-19T04:00:00.000Z");
    expect(detail.tasks[0]!.runs[0]!.recorded_at).toBe("2026-06-19T04:00:00.000Z");
  });

  test("clamps sub-cent float drift to zero", () => {
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "6.00000001" }),
      [taskRow("t1", "6")],
      [],
    );
    expect(detail.unattributed_cost_usd).toBe(0);
  });

  test("handles a user with zero usage in the window", () => {
    const detail = assembleUserUsageDetail(
      identity,
      totalsRow({ total_cost_usd: "0", total_records: "0", run_count: "0" }),
      [],
      [],
    );
    expect(detail.tasks).toEqual([]);
    expect(detail.task_count).toBe(0);
    expect(detail.total_cost_usd).toBe(0);
    expect(detail.unattributed_cost_usd).toBe(0);
  });
});
