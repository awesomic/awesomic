/**
 * Per-session cost guardrail. Latches one-shot WARN and OVER signals as a
 * session's cumulative cost crosses configurable USD thresholds, so the agent
 * worker can warn the user and/or abort a runaway-expensive turn exactly once.
 *
 * A cost analysis found the most expensive sessions carry most of the spend,
 * with no bound on a single session. Both thresholds default to 0 = disabled,
 * so the guard is a no-op until explicitly configured (additive, zero regression).
 *
 * The legacy alert guard below remains pure + in-memory for admin alerts. The
 * durable user-facing budget contract later in this file derives pause state
 * from `usage_records` plus server-owned budget and Cursor estimate fields in
 * `provider_options`. A Cursor occurrence is billed by its own usage row at the
 * turn's end; its estimate is the durable stand-in until that row exists (and
 * the replay claim), so the reader counts each occurrence exactly once.
 */

import type { PgPool } from "../db/pool.ts";
import { CURSOR_USAGE_MODEL_LIKE } from "../monitoring/cursor/ledger-usage.ts";
import {
  ROOT_TOKEN_USAGE_OCCURRENCE_KEY,
  TOKEN_USAGE_MESSAGE_ID_FIELD,
  TOKEN_USAGE_OCCURRENCE_KEY_FIELD,
} from "../monitoring/token-usage-attempt.ts";
import { DEFAULT_SESSION_BUDGET_STEP_USD } from "../shared/config.ts";

/** No new threshold crossed | WARN threshold just crossed | HARD threshold just crossed. */
export type SessionCostLevel = "ok" | "warned" | "over";

/** JSONB key owned by the durable session-budget contract. */
export const SESSION_BUDGET_PROVIDER_OPTION = "session_budget_usd";
/** Cumulative server-estimated Cursor spend used only for session containment. */
export const SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION = "session_cursor_estimated_usd";
/** Historical queue-message occurrences claimed before any Cursor execution. */
export const SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION = "session_cursor_claimed_occurrence_ids";
/** Current queue-message occurrence folded into the cumulative Cursor estimate. */
export const SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION = "session_cursor_estimate_occurrence_id";
/** Highest cumulative estimate persisted for the current Cursor occurrence. */
export const SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION = "session_cursor_estimate_occurrence_usd";
/** Per-occurrence Cursor estimates. This supersedes the single-current-occurrence
 * fields above while retaining them for rolling-read compatibility. */
export const SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION = "session_cursor_estimated_usd_by_occurrence";
const LEGACY_CURSOR_ESTIMATE_OCCURRENCE = "__legacy_cursor_estimate_total__";

export interface SessionCostGuardConfig {
  /** Emit WARN once when cumulative cost reaches this many USD. 0 disables. */
  warnUsd: number;
  /** Emit OVER once when cumulative cost reaches this many USD. 0 disables. */
  hardUsd: number;
}

export interface SessionCostGuard {
  /**
   * Record the running cumulative cost for `sessionId`. Returns the level newly
   * crossed on this call: `"warned"` at most once per session at `warnUsd`,
   * `"over"` at most once at `hardUsd`, otherwise `"ok"`. Crossing `hardUsd`
   * directly (without a prior WARN observation) consumes the WARN latch too, so
   * no redundant WARN fires afterwards.
   */
  observe(sessionId: string, cumulativeUsd: number): SessionCostLevel;
}

export function createSessionCostGuard(config: SessionCostGuardConfig): SessionCostGuard {
  const { warnUsd, hardUsd } = config;
  const warned = new Set<string>();
  const over = new Set<string>();

  return {
    observe(sessionId, cumulativeUsd) {
      // HARD is checked first so a misconfigured warn>=hard, or a single observe
      // that jumps straight past both, still reports the more severe level.
      if (hardUsd > 0 && cumulativeUsd >= hardUsd && !over.has(sessionId)) {
        over.add(sessionId);
        warned.add(sessionId);
        return "over";
      }
      if (warnUsd > 0 && cumulativeUsd >= warnUsd && !warned.has(sessionId)) {
        warned.add(sessionId);
        return "warned";
      }
      return "ok";
    },
  };
}

export interface SessionBudgetState {
  spentUsd: number;
  /**
   * `null` means no per-chat ceiling: what the user may spend is decided by
   * their balance, which `checkQuota` enforces on every turn admission (402
   * BILLING_QUOTA_EXCEEDED) and again before a sandbox is provisioned. Spend is
   * still accumulated here, because Cursor containment needs the running total.
   */
  budgetUsd: number | null;
  remainingUsd: number | null;
  paused: boolean;
}

export interface SessionBudgetSnapshot {
  providerOptions: unknown;
  /** Durable Studio-billable spend of the session (`usage_records`). */
  spentUsd: unknown;
  /**
   * Cursor estimate occurrence ids that already have a token usage row: the
   * root turn's message id, or a Fusion child's occurrence key. Their estimate
   * is inside `spentUsd` and must not be counted again.
   */
  billedOccurrenceIds: readonly string[];
}

export interface SessionBudgetSource {
  read(sessionId: string): Promise<SessionBudgetSnapshot>;
  storeDefault(sessionId: string, defaultBudgetUsd: number): Promise<unknown>;
  bump(sessionId: string, defaultBudgetUsd: number, stepUsd: number): Promise<unknown>;
  setBudget(sessionId: string, budgetUsd: number): Promise<unknown>;
  /** Atomically raises the allowance and marks the exact answered question resumed. */
  bumpForQuestionResume?(
    sessionId: string,
    questionId: string,
    defaultBudgetUsd: number | null,
    stepUsd: number,
  ): Promise<"bumped" | "already_resumed">;
  claimEstimatedSpendOccurrence?(sessionId: string, occurrenceId: string): Promise<boolean>;
  recordEstimatedSpend(sessionId: string, occurrenceId: string, usd: number): Promise<unknown>;
}

export interface DurableSessionBudgetGuard {
  getState(sessionId: string): Promise<SessionBudgetState>;
  bump(sessionId: string): Promise<SessionBudgetState>;
  /** Atomically persists the allowance bump and the answer's resume ownership. */
  bumpForQuestionResume?(sessionId: string, questionId: string): Promise<"bumped" | "already_resumed">;
  setBudget?(sessionId: string, budgetUsd: number): Promise<SessionBudgetState>;
  /** Atomically reserves one queue occurrence before any Cursor execution. */
  claimEstimatedSpendOccurrence?(sessionId: string, occurrenceId: string): Promise<boolean>;
  /** Required by Cursor turns; optional only for legacy non-Cursor test doubles. */
  recordEstimatedSpend?(sessionId: string, occurrenceId: string, usd: number): Promise<SessionBudgetState>;
}

interface ConfiguredDurableSessionBudgetGuard extends DurableSessionBudgetGuard {
  claimEstimatedSpendOccurrence(sessionId: string, occurrenceId: string): Promise<boolean>;
  recordEstimatedSpend(sessionId: string, occurrenceId: string, usd: number): Promise<SessionBudgetState>;
}

export interface DurableSessionBudgetConfig {
  /** `null` disables the per-chat ceiling; the user's balance is the only limit. */
  defaultBudgetUsd: number | null;
  stepUsd: number;
}

export function deriveSessionBudgetState(input: { spentUsd: number; budgetUsd: number | null }): SessionBudgetState {
  const spentUsd = normalizedNonNegativeUsd(input.spentUsd);
  if (input.budgetUsd === null) {
    return { spentUsd, budgetUsd: null, remainingUsd: null, paused: false };
  }
  const budgetUsd = normalizedPositiveUsd(input.budgetUsd, 0);
  return {
    spentUsd,
    budgetUsd,
    remainingUsd: Math.max(0, roundUsd(budgetUsd - spentUsd)),
    paused: spentUsd >= budgetUsd,
  };
}

export function createDurableSessionBudgetGuard(
  source: SessionBudgetSource,
  config: DurableSessionBudgetConfig,
): ConfiguredDurableSessionBudgetGuard {
  // Anything that is not a positive amount means "no ceiling" rather than a
  // zero one, which would pause every chat on its first dollar.
  const defaultBudgetUsd = optionalPositiveUsd(config.defaultBudgetUsd);
  const stepUsd = normalizedPositiveUsd(config.stepUsd, DEFAULT_SESSION_BUDGET_STEP_USD);
  /**
   * Uncapped mode ignores any `session_budget_usd` already in provider_options.
   * A chat that ran under an earlier ceiling would otherwise keep it forever and
   * keep asking its owner to approve their own spend, which is the behaviour the
   * config just turned off. Spend still accumulates; only the wall is gone.
   */
  const uncapped = defaultBudgetUsd === null;

  async function readState(sessionId: string): Promise<SessionBudgetState> {
    const snapshot = await source.read(sessionId);
    return deriveSessionBudgetState({
      spentUsd: totalSessionBudgetSpend(snapshot),
      budgetUsd: uncapped ? null : requiredStoredBudgetUsd(snapshot.providerOptions),
    });
  }

  async function getState(sessionId: string): Promise<SessionBudgetState> {
    const snapshot = await source.read(sessionId);
    const spentUsd = totalSessionBudgetSpend(snapshot);
    if (uncapped) return deriveSessionBudgetState({ spentUsd, budgetUsd: null });
    let budgetUsd = storedBudgetUsd(snapshot.providerOptions);
    if (budgetUsd === null) {
      budgetUsd = requiredStoredBudgetUsd(await source.storeDefault(sessionId, defaultBudgetUsd));
    }
    return deriveSessionBudgetState({ spentUsd, budgetUsd });
  }

  return {
    getState,
    // Both writers no-op while uncapped: there is no ceiling to raise, and a
    // stored number would come back the moment someone re-enables one.
    async bump(sessionId) {
      if (uncapped) return readState(sessionId);
      const providerOptions = await source.bump(sessionId, defaultBudgetUsd, stepUsd);
      const snapshot = await source.read(sessionId);
      return deriveSessionBudgetState({
        spentUsd: totalSessionBudgetSpend(snapshot),
        budgetUsd: requiredStoredBudgetUsd(providerOptions),
      });
    },
    async bumpForQuestionResume(sessionId, questionId) {
      if (!source.bumpForQuestionResume) {
        throw new Error("Atomic session-budget question resume is unavailable");
      }
      return source.bumpForQuestionResume(
        sessionId,
        questionId,
        uncapped ? null : defaultBudgetUsd,
        uncapped ? 0 : stepUsd,
      );
    },
    async setBudget(sessionId, requestedBudgetUsd) {
      if (uncapped) return readState(sessionId);
      const budgetUsd = normalizedPositiveUsd(requestedBudgetUsd, defaultBudgetUsd);
      const providerOptions = await source.setBudget(sessionId, budgetUsd);
      const snapshot = await source.read(sessionId);
      return deriveSessionBudgetState({
        spentUsd: totalSessionBudgetSpend(snapshot),
        budgetUsd: requiredStoredBudgetUsd(providerOptions),
      });
    },
    async claimEstimatedSpendOccurrence(sessionId, rawOccurrenceId) {
      const occurrenceId = requiredEstimateOccurrenceId(rawOccurrenceId);
      if (!source.claimEstimatedSpendOccurrence) {
        throw new Error("Cursor estimate occurrence claim is unavailable");
      }
      return source.claimEstimatedSpendOccurrence(sessionId, occurrenceId);
    },
    // The write itself is never skipped while uncapped — a Cursor turn's running
    // estimate is what keeps one occurrence from being replayed, and it is read
    // back as spend until the occurrence's usage row bills it. Only the ceiling
    // it is compared against goes away.
    async recordEstimatedSpend(sessionId, rawOccurrenceId, rawUsd) {
      const occurrenceId = requiredEstimateOccurrenceId(rawOccurrenceId);
      const usd = requiredPositiveEstimateUsd(rawUsd);
      await source.recordEstimatedSpend(sessionId, occurrenceId, usd);
      return readState(sessionId);
    },
  };
}

export function createPostgresSessionBudgetSource(pool: PgPool): SessionBudgetSource {
  return {
    async read(sessionId) {
      // A Cursor token row bills the estimate occurrence it names: a root row
      // (occurrence key "root") the turn's message id, a Fusion row its own
      // occurrence key — the same ids the Cursor estimate map is keyed by. Only
      // Cursor rows count: a native row for the same message (an earlier attempt
      // on another provider) does not settle a Cursor estimate.
      const result = await pool.query<{
        provider_options: unknown;
        spent_usd: string | number;
        billed_occurrence_ids: unknown;
      }>(
        `SELECT sessions.provider_options,
                COALESCE(SUM(usage.studio_billable_cost_usd), 0)::text AS spent_usd,
                COALESCE(
                  jsonb_agg(DISTINCT
                    CASE WHEN usage.raw_usage_json ->> $3 = $2
                         THEN usage.raw_usage_json ->> $4
                         ELSE usage.raw_usage_json ->> $3 END
                  ) FILTER (WHERE usage.type = 'token' AND usage.model LIKE $5 AND usage.raw_usage_json ? $3 AND usage.raw_usage_json ? $4),
                  '[]'::jsonb
                ) AS billed_occurrence_ids
           FROM agent_sessions AS sessions
           LEFT JOIN usage_records AS usage ON usage.session_id = sessions.id
          WHERE sessions.id = $1
          GROUP BY sessions.id, sessions.provider_options`,
        [
          sessionId,
          ROOT_TOKEN_USAGE_OCCURRENCE_KEY,
          TOKEN_USAGE_OCCURRENCE_KEY_FIELD,
          TOKEN_USAGE_MESSAGE_ID_FIELD,
          CURSOR_USAGE_MODEL_LIKE,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`Agent session ${sessionId} not found while reading budget`);
      return {
        providerOptions: row.provider_options,
        spentUsd: row.spent_usd,
        billedOccurrenceIds: Array.isArray(row.billed_occurrence_ids)
          ? row.billed_occurrence_ids.filter((id): id is string => typeof id === "string")
          : [],
      };
    },

    async storeDefault(sessionId, defaultBudgetUsd) {
      const result = await pool.query<{ provider_options: unknown }>(
        `UPDATE agent_sessions
            SET provider_options = CASE
                  WHEN jsonb_typeof(provider_options -> $2) = 'number'
                   AND (provider_options ->> $2)::double precision > 0
                    THEN provider_options
                  ELSE jsonb_set(provider_options, ARRAY[$2], to_jsonb($3::double precision), true)
                END
          WHERE id = $1
        RETURNING provider_options`,
        [sessionId, SESSION_BUDGET_PROVIDER_OPTION, defaultBudgetUsd],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`Agent session ${sessionId} not found while storing budget`);
      return row.provider_options;
    },

    async bump(sessionId, defaultBudgetUsd, stepUsd) {
      const result = await pool.query<{ provider_options: unknown }>(
        `UPDATE agent_sessions
            SET provider_options = jsonb_set(
                  provider_options,
                  ARRAY[$2],
                  to_jsonb((
                    CASE
                      WHEN jsonb_typeof(provider_options -> $2) = 'number'
                       AND (provider_options ->> $2)::double precision > 0
                        THEN (provider_options ->> $2)::double precision
                      ELSE $3::double precision
                    END
                  ) + $4::double precision),
                  true
                )
          WHERE id = $1
        RETURNING provider_options`,
        [sessionId, SESSION_BUDGET_PROVIDER_OPTION, defaultBudgetUsd, stepUsd],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`Agent session ${sessionId} not found while bumping budget`);
      return row.provider_options;
    },

    async bumpForQuestionResume(sessionId, questionId, defaultBudgetUsd, stepUsd) {
      const result = await pool.query<{
        outcome: "bumped" | "already_resumed" | "missing_question" | "missing_session";
      }>(
        `WITH locked_question AS (
           SELECT resume_enqueued_at
             FROM pending_agent_questions
            WHERE id = $2 AND session_id = $1
            FOR UPDATE
         ),
         bumped_session AS (
           UPDATE agent_sessions AS sessions
              SET provider_options = CASE
                    WHEN $3::double precision IS NULL THEN sessions.provider_options
                    ELSE jsonb_set(
                      sessions.provider_options,
                      ARRAY[$4],
                      to_jsonb((
                        CASE
                          WHEN jsonb_typeof(sessions.provider_options -> $4) = 'number'
                           AND (sessions.provider_options ->> $4)::double precision > 0
                            THEN (sessions.provider_options ->> $4)::double precision
                          ELSE $3::double precision
                        END
                      ) + $5::double precision),
                      true
                    )
                  END
            WHERE sessions.id = $1
              AND EXISTS (SELECT 1 FROM locked_question WHERE resume_enqueued_at IS NULL)
          RETURNING sessions.id
         ),
         marked_question AS (
           UPDATE pending_agent_questions AS questions
              SET resume_enqueued_at = now()
            WHERE questions.id = $2
              AND questions.session_id = $1
              AND EXISTS (SELECT 1 FROM bumped_session)
          RETURNING questions.id
         )
         SELECT CASE
           WHEN NOT EXISTS (SELECT 1 FROM locked_question) THEN 'missing_question'
           WHEN EXISTS (SELECT 1 FROM marked_question) THEN 'bumped'
           WHEN EXISTS (SELECT 1 FROM locked_question WHERE resume_enqueued_at IS NOT NULL) THEN 'already_resumed'
           ELSE 'missing_session'
         END AS outcome`,
        [sessionId, questionId, defaultBudgetUsd, SESSION_BUDGET_PROVIDER_OPTION, stepUsd],
      );
      const outcome = result.rows[0]?.outcome;
      if (outcome === "bumped" || outcome === "already_resumed") return outcome;
      throw new Error(`Unable to atomically resume budget question: ${outcome ?? "missing_result"}`);
    },

    async setBudget(sessionId, budgetUsd) {
      const result = await pool.query<{ provider_options: unknown }>(
        `UPDATE agent_sessions
            SET provider_options = jsonb_set(
                  provider_options,
                  ARRAY[$2],
                  to_jsonb(
                    GREATEST(
                      CASE
                        WHEN jsonb_typeof(provider_options -> $2) = 'number'
                         AND (provider_options ->> $2)::double precision > 0
                          THEN (provider_options ->> $2)::double precision
                        ELSE 0
                      END,
                      $3::double precision
                    )
                  ),
                  true
                )
          WHERE id = $1
        RETURNING provider_options`,
        [sessionId, SESSION_BUDGET_PROVIDER_OPTION, budgetUsd],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`Agent session ${sessionId} not found while setting budget`);
      return row.provider_options;
    },

    async claimEstimatedSpendOccurrence(sessionId, rawOccurrenceId) {
      const occurrenceId = requiredEstimateOccurrenceId(rawOccurrenceId);
      const result = await pool.query<{ already_claimed: boolean }>(
        `WITH locked AS (
           SELECT id,
                   CASE
                     WHEN provider_options -> $6 IS NOT NULL
                      AND jsonb_typeof(provider_options -> $6) <> 'object' THEN true
                     WHEN provider_options -> $6 IS NOT NULL
                      AND EXISTS (
                        SELECT 1 FROM jsonb_each(provider_options -> $6) AS estimate(key, value)
                         WHERE jsonb_typeof(estimate.value) <> 'number'
                            OR (estimate.value #>> '{}')::numeric < 0
                      ) THEN true
                     WHEN provider_options -> $6 ? $5::text THEN true
                     WHEN provider_options -> $2 IS NULL THEN false
                     WHEN jsonb_typeof(provider_options -> $2) <> 'array' THEN true
                     WHEN EXISTS (
                       SELECT 1
                         FROM jsonb_array_elements(provider_options -> $2) AS claimed(value)
                        WHERE jsonb_typeof(claimed.value) <> 'string'
                     ) THEN true
                     ELSE (provider_options -> $2) ? $5::text
                   END AS already_claimed
             FROM agent_sessions
            WHERE id = $1
              FOR UPDATE
         )
         UPDATE agent_sessions AS sessions
            SET provider_options = CASE
                  WHEN locked.already_claimed
                    THEN sessions.provider_options
                   ELSE jsonb_set(
                     jsonb_set(
                       jsonb_set(
                         COALESCE(sessions.provider_options, '{}'::jsonb),
                         ARRAY[$2],
                         (
                           CASE
                             WHEN jsonb_typeof(sessions.provider_options -> $2) = 'array'
                               THEN sessions.provider_options -> $2
                             ELSE '[]'::jsonb
                           END
                         ) || jsonb_build_array($5::text),
                         true
                       ),
                       ARRAY[$6],
                       jsonb_set(
                         CASE
                           WHEN jsonb_typeof(sessions.provider_options -> $6) = 'object'
                             THEN sessions.provider_options -> $6
                           ELSE jsonb_build_object(
                             '__legacy_cursor_estimate_total__',
                             CASE WHEN jsonb_typeof(sessions.provider_options -> $4) = 'number'
                                  THEN GREATEST((sessions.provider_options ->> $4)::numeric, 0::numeric)
                                  ELSE 0::numeric END
                           )
                         END,
                         ARRAY[$5], to_jsonb(0::numeric), true
                       ),
                       true
                     ),
                     ARRAY[$3], to_jsonb($5::text), true
                   )
                END
           FROM locked
          WHERE sessions.id = locked.id
        RETURNING locked.already_claimed`,
        [
          sessionId,
          SESSION_CURSOR_CLAIMED_OCCURRENCES_PROVIDER_OPTION,
          SESSION_CURSOR_ESTIMATE_OCCURRENCE_PROVIDER_OPTION,
          SESSION_CURSOR_ESTIMATE_AMOUNT_PROVIDER_OPTION,
          occurrenceId,
          SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`Agent session ${sessionId} not found while claiming Cursor estimate occurrence`);
      return !row.already_claimed;
    },

    async recordEstimatedSpend(sessionId, rawOccurrenceId, rawUsd) {
      const occurrenceId = requiredEstimateOccurrenceId(rawOccurrenceId);
      const usd = requiredPositiveEstimateUsd(rawUsd);
      const result = await pool.query<{ provider_options: unknown }>(
        `WITH locked AS (
           SELECT id, COALESCE(provider_options, '{}'::jsonb) AS provider_options
             FROM agent_sessions WHERE id = $1 FOR UPDATE
         ), estimates AS (
           SELECT id,
                  jsonb_set(
                    CASE
                      WHEN jsonb_typeof(provider_options -> $3) = 'object' THEN provider_options -> $3
                      ELSE jsonb_build_object(
                        $6::text,
                        CASE WHEN jsonb_typeof(provider_options -> $2) = 'number'
                             THEN GREATEST((provider_options ->> $2)::numeric, 0::numeric)
                             ELSE 0::numeric END
                      )
                    END,
                    ARRAY[$4],
                    to_jsonb(GREATEST(
                      CASE WHEN jsonb_typeof(provider_options -> $3 -> $4) = 'number'
                           THEN (provider_options -> $3 ->> $4)::numeric ELSE 0::numeric END,
                      $5::numeric
                    )),
                    true
                  ) AS value
             FROM locked
         )
         UPDATE agent_sessions AS sessions
            SET provider_options = jsonb_set(
                  jsonb_set(locked.provider_options, ARRAY[$3], estimates.value, true),
                  ARRAY[$2],
                  to_jsonb(ROUND((SELECT COALESCE(SUM((entry.value #>> '{}')::numeric), 0::numeric)
                                    FROM jsonb_each(estimates.value) AS entry(key, value)), 6)),
                  true
                )
           FROM locked JOIN estimates USING (id)
          WHERE sessions.id = locked.id
        RETURNING sessions.provider_options`,
        [
          sessionId,
          SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION,
          SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION,
          occurrenceId,
          usd,
          LEGACY_CURSOR_ESTIMATE_OCCURRENCE,
        ],
      );
      const row = result.rows[0];
      if (!row) throw new Error(`Agent session ${sessionId} not found while recording Cursor estimate`);
      return row.provider_options;
    },
  };
}

function requiredStoredBudgetUsd(raw: unknown): number {
  const value = storedBudgetUsd(raw);
  if (value === null) throw new Error(`Session provider options are missing ${SESSION_BUDGET_PROVIDER_OPTION}`);
  return value;
}

function storedBudgetUsd(raw: unknown): number | null {
  const parsed = providerOptionsRecord(raw);
  if (!parsed) return null;
  const value = parsed[SESSION_BUDGET_PROVIDER_OPTION];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? roundUsd(value) : null;
}

/** Cursor estimate still waiting for its usage row; billed occurrences are already in durable spend. */
function unbilledCursorEstimatedUsd(raw: unknown, billedOccurrenceIds: readonly string[]): number {
  const parsed = providerOptionsRecord(raw);
  if (!parsed) return 0;
  const occurrenceEstimates = parsed[SESSION_CURSOR_ESTIMATES_BY_OCCURRENCE_PROVIDER_OPTION];
  if (occurrenceEstimates && typeof occurrenceEstimates === "object" && !Array.isArray(occurrenceEstimates)) {
    const estimates = Object.entries(occurrenceEstimates);
    if (estimates.every(([, estimate]) => typeof estimate === "number" && Number.isFinite(estimate) && estimate >= 0)) {
      const billed = new Set(billedOccurrenceIds);
      return roundUsd(
        estimates.reduce<number>(
          (total, [occurrenceId, estimate]) => (billed.has(occurrenceId) ? total : total + (estimate as number)),
          0,
        ),
      );
    }
  }
  const value = parsed[SESSION_CURSOR_ESTIMATED_USD_PROVIDER_OPTION];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? roundUsd(value) : 0;
}

function providerOptionsRecord(raw: unknown): Record<string, unknown> | null {
  let parsed = raw;
  if (typeof parsed === "string") {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
}

function totalSessionBudgetSpend(snapshot: SessionBudgetSnapshot): number {
  return roundUsd(
    parsedUsd(snapshot.spentUsd) + unbilledCursorEstimatedUsd(snapshot.providerOptions, snapshot.billedOccurrenceIds),
  );
}

function requiredEstimateOccurrenceId(raw: unknown): string {
  if (typeof raw !== "string") throw new Error("Cursor estimate occurrence id must be a non-empty string");
  const occurrenceId = raw.trim();
  if (!occurrenceId || occurrenceId.length > 200) {
    throw new Error("Cursor estimate occurrence id must be a non-empty bounded string");
  }
  return occurrenceId;
}

function requiredPositiveEstimateUsd(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) {
    throw new Error("Cursor estimated spend must be a positive finite USD value");
  }
  const usd = roundUsd(raw);
  if (usd <= 0) throw new Error("Cursor estimated spend must be a positive finite USD value");
  return usd;
}

function parsedUsd(raw: unknown): number {
  const value = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : 0;
  return normalizedNonNegativeUsd(value);
}

function normalizedNonNegativeUsd(value: number): number {
  return Number.isFinite(value) && value >= 0 ? roundUsd(value) : 0;
}

function normalizedPositiveUsd(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? roundUsd(value) : fallback;
}

function optionalPositiveUsd(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? roundUsd(value) : null;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
