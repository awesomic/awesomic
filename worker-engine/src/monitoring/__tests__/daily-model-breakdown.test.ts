import { describe, expect, test } from "bun:test";
import { attachModelsToDaily, buildDailyModelSql, type DailyModelRow } from "../daily-model-breakdown.ts";

describe("buildDailyModelSql", () => {
  test("groups by day and model, unscoped by default", () => {
    const { sql, params } = buildDailyModelSql({});
    expect(sql).toContain("GROUP BY DATE(ur.recorded_at), ur.model");
    expect(sql).toContain("ORDER BY date DESC, cost_usd DESC");
    expect(params).toEqual([]);
  });

  test("applies the date window when provided", () => {
    const { sql, params } = buildDailyModelSql({ from: "2026-05-01", to: "2026-05-31" });
    expect(sql).toContain("ur.recorded_at >= $1");
    expect(params).toEqual(["2026-05-01", "2026-05-31"]);
  });
});

describe("attachModelsToDaily", () => {
  const days = [
    { date: "2026-06-17", total_cost_usd: 3 },
    { date: "2026-06-18", total_cost_usd: 5 },
  ];
  const modelRows: DailyModelRow[] = [
    { date: "2026-06-18", model: "claude-opus", cost_usd: "4" },
    { date: "2026-06-18", model: "gpt-image-1", cost_usd: "1" },
    { date: "2026-06-17", model: "claude-sonnet", cost_usd: "3" },
    { date: "2026-09-01", model: "stale-day-model", cost_usd: "9" },
  ];

  test("attaches per-model costs sorted desc, ignoring days not in the chart set", () => {
    const result = attachModelsToDaily(days, modelRows);
    expect(result[0]!.models).toEqual([{ model: "claude-sonnet", cost_usd: 3 }]);
    expect(result[1]!.models).toEqual([
      { model: "claude-opus", cost_usd: 4 },
      { model: "gpt-image-1", cost_usd: 1 },
    ]);
    // The 2026-09-01 model row has no matching chart day and is dropped.
    expect(result.flatMap((d) => d.models).some((m) => m.model === "stale-day-model")).toBe(false);
  });

  test("days with no model rows get an empty breakdown", () => {
    const result = attachModelsToDaily([{ date: "2026-01-01", total_cost_usd: 0 }], modelRows);
    expect(result[0]!.models).toEqual([]);
  });

  test("matches on a timestamp date even if the driver widens DATE to an ISO string", () => {
    const result = attachModelsToDaily([{ date: "2026-06-18T00:00:00.000Z", total_cost_usd: 5 }], modelRows);
    expect(result[0]!.models.map((m) => m.model)).toEqual(["claude-opus", "gpt-image-1"]);
  });

  test("handles JS Date objects from the pg driver on both days and model rows", () => {
    // The pg driver returns `DATE()` columns as Date, not strings — calling
    // `.slice()` on those 500s the whole daily endpoint (caught in QA).
    const dayDate = new Date(2026, 5, 18); // local 2026-06-18
    const result = attachModelsToDaily(
      [{ date: dayDate, total_cost_usd: 5 }],
      [
        { date: new Date(2026, 5, 18), model: "claude-opus", cost_usd: "4" },
        { date: new Date(2026, 5, 18), model: "gpt-image-1", cost_usd: "1" },
      ],
    );
    expect(result[0]!.models).toEqual([
      { model: "claude-opus", cost_usd: 4 },
      { model: "gpt-image-1", cost_usd: 1 },
    ]);
  });
});
