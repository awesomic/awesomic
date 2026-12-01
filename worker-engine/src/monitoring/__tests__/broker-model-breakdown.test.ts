import { describe, expect, test } from "bun:test";
import { BROKER_OVERFLOW_MODEL, buildBrokerModelBreakdown } from "../broker-model-breakdown.ts";
import type { BrokerModelObservationDetail, BrokerUsageDetail } from "../user-usage-detail.ts";

const EXCESS = "sandbox/proxy-unattributed";

function entry(model: string, observedUsd: number, over: Partial<BrokerModelObservationDetail> = {}) {
  return {
    provider: "anthropic",
    model,
    rows: 1,
    observed_usd: observedUsd,
    input_tokens: 0,
    output_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
    ...over,
  };
}

function detail(billedUsd: number, entries: BrokerModelObservationDetail[], overflow = null): BrokerUsageDetail {
  return {
    usage_record_id: "rec-1",
    billed_cost_usd: billedUsd,
    label: "Broker-billed (thin)",
    approximate: false,
    entries,
    overflow,
  };
}

function sum(rows: Array<{ total_cost_usd: number }>) {
  return Math.round(rows.reduce((t, r) => t + r.total_cost_usd, 0) * 100) / 100;
}

describe("broker model breakdown", () => {
  test("names the models that the excess row hid", () => {
    const rows = buildBrokerModelBreakdown(
      [detail(10, [entry("claude-opus-5", 6), entry("gpt-5.6-terra", 4)])],
      EXCESS,
    );

    expect(rows.map((r) => r.model)).toEqual(["claude-opus-5", "gpt-5.6-terra"]);
    expect(rows.find((r) => r.model === EXCESS)).toBeUndefined();
  });

  // The whole point of the change is a финансовая surface: regrouping may
  // rename rows but must never move a cent of the total.
  test("billed total survives the split to the cent", () => {
    const rows = buildBrokerModelBreakdown(
      [detail(10, [entry("claude-opus-5", 6), entry("gpt-5.6-terra", 4)])],
      EXCESS,
    );
    expect(sum(rows)).toBe(10);
  });

  test("apportions by observed share, not evenly", () => {
    const rows = buildBrokerModelBreakdown(
      [detail(100, [entry("claude-opus-5", 75), entry("gpt-5.6-terra", 25)])],
      EXCESS,
    );
    expect(rows.find((r) => r.model === "claude-opus-5")?.total_cost_usd).toBe(75);
    expect(rows.find((r) => r.model === "gpt-5.6-terra")?.total_cost_usd).toBe(25);
  });

  // Billed is `observed - reported`, so it is routinely smaller than the sum of
  // observations. The split must scale to billed, never re-inflate to observed.
  test("splits the billed amount, not the observed amount", () => {
    const rows = buildBrokerModelBreakdown([detail(6, [entry("claude-opus-5", 6), entry("gpt-5.6-terra", 4)])], EXCESS);
    expect(sum(rows)).toBe(6);
  });

  test("a three-way split that cannot divide evenly still sums exactly", () => {
    const rows = buildBrokerModelBreakdown([detail(0.1, [entry("a", 1), entry("b", 1), entry("c", 1)])], EXCESS);
    expect(sum(rows)).toBe(0.1);
  });

  test("overflow keeps its own row so capped spend is not dropped", () => {
    const rows = buildBrokerModelBreakdown(
      [detail(10, [entry("claude-opus-5", 5)], { rows: 3, observed_usd: 5 } as never)],
      EXCESS,
    );
    expect(rows.find((r) => r.model === BROKER_OVERFLOW_MODEL)?.total_cost_usd).toBe(5);
    expect(sum(rows)).toBe(10);
  });

  // A row swept before the enrichment shipped, whose sandbox_llm_usage rows are
  // gone, has nothing to attribute. Keeping it under the original bucket is
  // honest; inventing a model would not be.
  test("keeps unattributable spend under the original bucket", () => {
    const rows = buildBrokerModelBreakdown([detail(7, [])], EXCESS);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.model).toBe(EXCESS);
    expect(rows[0]?.total_cost_usd).toBe(7);
  });

  test("merges the same model across several excess rows", () => {
    const rows = buildBrokerModelBreakdown(
      [detail(10, [entry("claude-opus-5", 10)]), detail(5, [entry("claude-opus-5", 5)])],
      EXCESS,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.total_cost_usd).toBe(15);
  });

  test("carries observed token counters onto the named model", () => {
    const rows = buildBrokerModelBreakdown(
      [
        detail(10, [
          entry("claude-opus-5", 10, {
            input_tokens: 100,
            output_tokens: 20,
            cache_creation_input_tokens: 5,
            cache_read_input_tokens: 1_000,
            rows: 4,
          }),
        ]),
      ],
      EXCESS,
    );
    expect(rows[0]?.total_input_tokens).toBe(1_105);
    expect(rows[0]?.total_output_tokens).toBe(20);
    expect(rows[0]?.total_records).toBe(4);
  });

  test("a zero-cost sweep does not fabricate model rows", () => {
    const rows = buildBrokerModelBreakdown([detail(0, [entry("claude-opus-5", 3)])], EXCESS);
    expect(sum(rows)).toBe(0);
  });

  // Shape taken from production (2026-09): 830 of 833 enriched rows observe a
  // single model, and 153 of them had a non-zero reported cost, so billed sits
  // just under observed. The single-model path must scale to billed, not
  // report the observation verbatim.
  test("single-model row bills the billed amount, not the observation", () => {
    const rows = buildBrokerModelBreakdown([detail(64.78, [entry("claude-fable-5-1", 70.12)])], EXCESS);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.model).toBe("claude-fable-5-1");
    expect(rows[0]?.total_cost_usd).toBe(64.78);
  });

  // Sibling audit: runtime-usage-reconciler writes `runtime/proxy-unattributed`
  // through the same billing shape, but its payload carries no model
  // observations at all (runtime_llm_usage is not even selected by model), so
  // there is nothing to expand. It stays a named bucket on purpose — this test
  // pins that, so a later change does not assume the runtime lane is covered.
  test("an excess row from a lane with no observations stays named", () => {
    const rows = buildBrokerModelBreakdown(
      [{ ...detail(3, []), usage_record_id: "rt-1" }],
      "runtime/proxy-unattributed",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.model).toBe("runtime/proxy-unattributed");
    expect(rows[0]?.total_cost_usd).toBe(3);
  });

  // Regression: every production excess row carries sub-cent precision
  // (the reconciler rounds to 6 decimals), and September held 731 of them for
  // one team. Rounding per row to cents accumulated $0.009 of drift and broke
  // the sum invariant; settling in micro-dollars makes the split exact.
  test("hundreds of sub-cent rows still sum to the billed total exactly", () => {
    const rowCount = 731;
    const billedEach = 1.234567;
    const details = Array.from({ length: rowCount }, (_, i) => ({
      ...detail(billedEach, [entry("claude-opus-5", 2), entry("gpt-5.6-terra", 1)]),
      usage_record_id: `rec-${i}`,
    }));

    const rows = buildBrokerModelBreakdown(details, EXCESS);
    const total = rows.reduce((t, r) => t + r.total_cost_usd, 0);

    expect(Math.round(total * 1_000_000)).toBe(Math.round(billedEach * rowCount * 1_000_000));
  });

  test("no broker rows means no output", () => {
    expect(buildBrokerModelBreakdown([], EXCESS)).toEqual([]);
  });
});
