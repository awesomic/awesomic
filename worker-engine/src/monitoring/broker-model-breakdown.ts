/**
 * Expand broker-billed excess rows into the models they actually observed.
 *
 * The thin lane bills through the broker: `usage_records` carries one row per
 * sweep under `sandbox/proxy-unattributed`, because the parser deliberately
 * reports $0 for Studio-funded thin turns (root-parser-token-charging.ts) and
 * the reconciler bills the whole observed amount as excess. The real model
 * names are never lost — they live in `raw_usage_json.broker_model_observations_v1`
 * (recent rows) or in `sandbox_llm_usage` keyed by `billed_usage_record_id`
 * (rows swept before that enrichment shipped on 2026-09-11).
 *
 * This module turns those observations back into per-model spend for the
 * by-model breakdown. It is pure: the store owns the queries, this owns the
 * arithmetic.
 */
import type { BrokerModelObservationDetail, BrokerUsageDetail } from "./user-usage-detail.ts";

/** Model label for observed spend past the per-row entry cap, which the
 * reconciler keeps only as an unnamed aggregate. Without a home of its own the
 * capped remainder would silently vanish from the breakdown and the column
 * would stop summing to the team total. */
export const BROKER_OVERFLOW_MODEL = "sandbox/proxy-other";

export interface BrokerModelSpend {
  model: string;
  total_cost_usd: number;
  total_input_tokens: number;
  total_output_tokens: number;
  total_records: number;
}

/**
 * Settle in integer micro-dollars, not cents.
 *
 * Every excess row carries sub-cent precision (the reconciler rounds to 6
 * decimals, e.g. $64.786759), and production holds hundreds of them per month.
 * Rounding each row to cents first would accumulate drift — measured at $0.009
 * over 731 real September rows — and the by-model column would stop summing to
 * the team total. Micro-dollars match the reconciler's own precision, so the
 * split is exact and only the final display rounds.
 */
const MICROS = 1_000_000;
function toMicros(usd: number): number {
  return Math.round(usd * MICROS);
}

/**
 * Split one excess row's billed cost across its observed models.
 *
 * Billed and observed are two different numbers: the reconciler bills
 * `observed - reported`, so whenever the parser reported anything the billed
 * total is smaller than the sum of the observations. Apportioning by observed
 * share keeps the billed total intact while still naming the models.
 *
 * The largest model absorbs the rounding remainder, so the parts always add up
 * to exactly the billed amount.
 */
function apportion(
  detail: BrokerUsageDetail,
): Array<{ model: string; micros: number; entry?: BrokerModelObservationDetail }> {
  const billedMicros = toMicros(detail.billed_cost_usd);
  const parts: Array<{ model: string; observed: number; entry?: BrokerModelObservationDetail }> = detail.entries.map(
    (entry) => ({ model: entry.model, observed: entry.observed_usd, entry }),
  );
  if (detail.overflow && detail.overflow.observed_usd > 0) {
    parts.push({ model: BROKER_OVERFLOW_MODEL, observed: detail.overflow.observed_usd });
  }

  const observedTotal = parts.reduce((sum, part) => sum + part.observed, 0);
  // No usable observations (pre-enrichment row with no sandbox_llm_usage left,
  // or a zero-cost sweep): keep the money under the original bucket rather
  // than inventing an attribution.
  if (parts.length === 0 || observedTotal <= 0 || billedMicros === 0) return [];

  const allocated = parts.map((part) => ({
    model: part.model,
    micros: Math.floor((billedMicros * part.observed) / observedTotal),
    entry: part.entry,
  }));
  const remainder = billedMicros - allocated.reduce((sum, part) => sum + part.micros, 0);
  if (remainder !== 0) {
    let largest = 0;
    let largestObserved = -1;
    for (const [i, part] of parts.entries()) {
      if (part.observed > largestObserved) {
        largestObserved = part.observed;
        largest = i;
      }
    }
    const target = allocated[largest];
    if (target) target.micros += remainder;
  }
  return allocated;
}

/**
 * Fold broker excess rows into per-model spend.
 *
 * Returns the named models plus, under the original excess label, whatever
 * could not be attributed. The two together always equal the billed input, so
 * the breakdown still sums to the team total.
 */
export function buildBrokerModelBreakdown(details: BrokerUsageDetail[], excessModel: string): BrokerModelSpend[] {
  const byModel = new Map<string, BrokerModelSpend & { micros: number }>();

  const add = (model: string, micros: number, entry?: BrokerModelObservationDetail) => {
    const current = byModel.get(model) ?? {
      model,
      micros: 0,
      total_cost_usd: 0,
      total_input_tokens: 0,
      total_output_tokens: 0,
      total_records: 0,
    };
    current.micros += micros;
    // Token counters describe what the broker observed; a row with no
    // observations contributes cost only.
    if (entry) {
      current.total_input_tokens +=
        entry.input_tokens + entry.cache_creation_input_tokens + entry.cache_read_input_tokens;
      current.total_output_tokens += entry.output_tokens;
      current.total_records += entry.rows;
    } else {
      current.total_records += 1;
    }
    byModel.set(model, current);
  };

  for (const detail of details) {
    const allocated = apportion(detail);
    if (allocated.length === 0) {
      add(excessModel, toMicros(detail.billed_cost_usd));
      continue;
    }
    for (const part of allocated) add(part.model, part.micros, part.entry);
  }

  return [...byModel.values()]
    .map(({ micros, ...rest }) => ({ ...rest, total_cost_usd: micros / MICROS }))
    .filter((row) => row.total_cost_usd !== 0 || row.total_records > 0)
    .sort((a, b) => b.total_cost_usd - a.total_cost_usd);
}

/**
 * Excess rows in the selected window, with whatever observations they carry.
 *
 * `costColumn` mirrors the caller's cost basis: the team dashboard bills on
 * `studio_billable_cost_usd`, so the expansion must split the same number the
 * ungrouped breakdown would have shown, or the column stops summing to the
 * team total.
 */
export function buildBrokerExcessRecordsSql(
  clause: string,
  params: unknown[],
  costColumn: string,
  excessModel: string,
): { sql: string; params: unknown[] } {
  const all = [...params, excessModel];
  const where = clause ? `${clause} AND ur.model = $${all.length}` : `WHERE ur.model = $${all.length}`;
  return {
    sql: `SELECT ur.id AS usage_record_id, ur.${costColumn} AS billed_cost_usd, ur.raw_usage_json
      FROM usage_records ur
      ${where}`,
    params: all,
  };
}
