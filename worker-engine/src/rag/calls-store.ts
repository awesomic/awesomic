/**
 * Atomic rate-limit + observability log for `search_templates` MCP tool
 * AND the orchestrator's `template_match` step (Feature 16, Reqs 2.5, 4.5).
 *
 * Single-statement INSERTs — no read-modify-write — concurrent-safe under
 * MVCC by construction (AGENTS §4 #18).
 *
 * Two distinct call kinds share this table, distinguished by `role`:
 *   - role = 'orchestrator' — `template_match` step (always logged, never
 *     counts toward rate limit). Excluded by partial index 4.5 predicate.
 *   - role ∈ {ux_designer, ui_designer, …} — agent-driven `search_templates`
 *     tool calls. Max 2 successful (status ∈ {ok, empty}) per (run_id, role).
 *
 * The atomic-INSERT-with-count idiom (Req 4.5) lives here, NOT in the tool
 * handler — keeps the rate-limit predicate testable in isolation.
 */

import type { PgPool } from "../db/pool.ts";

export type CallStatus = "ok" | "empty" | "embedding_unavailable" | "rate_limited" | "timeout";

const AGENT_RATE_LIMIT = 2;

export interface ReserveCallArgs {
  runId: string;
  role: string;
  phase: string;
  query: string;
}

/**
 * Try to reserve a `rag_template_calls` row for an agent-driven tool call.
 *
 * Inserts a stub row with `status = 'ok'` (will be updated by `finalizeCall`
 * once the call completes). Returns the new row id, or `null` if the
 * (run_id, role) cap of 2 successful calls has been hit — atomic via the
 * subquery in the WHERE clause.
 *
 * For orchestrator calls (role = 'orchestrator') the rate limit does NOT
 * apply — use `recordOrchestratorCall` instead.
 */
export async function reserveCall(pool: PgPool, args: ReserveCallArgs): Promise<string | null> {
  if (args.role === "orchestrator") {
    throw new Error("reserveCall: orchestrator calls bypass the rate limit — use recordOrchestratorCall instead");
  }

  // Concurrent-safe via transaction-scoped advisory lock keyed by
  // (run_id, role). Under default READ COMMITTED isolation, a single-
  // statement `INSERT … WHERE (subquery COUNT(*)) < N` is NOT atomic:
  // two parallel attempts both see count=0 from their snapshots and both
  // insert. The advisory lock serializes the check+insert against the
  // same (run_id, role) tuple. Different (run_id, role) tuples hash to
  // different lock keys and don't block each other, so per-run
  // throughput is unaffected. Lock auto-releases at COMMIT/ROLLBACK.
  //
  // Trade-off: hashtext() returns int4 (32-bit), so two distinct
  // (run_id, role) pairs CAN hash-collide — birthday-paradox probability
  // is roughly 1 in ~65k for any concurrent pair. The effect is a brief
  // unnecessary serialization (microseconds), not a correctness issue.
  // At our scale (low hundreds of concurrent runs at most) this is
  // acceptable; if collision-induced contention ever shows up in
  // telemetry, switch to pg_advisory_xact_lock(int8 key) by composing
  // two hashes (high32 = hashtext(run_id), low32 = hashtext(role)).
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1::text || ':' || $2))`, [args.runId, args.role]);

    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO rag_template_calls (run_id, role, phase, query, status)
       SELECT $1::uuid, $2, $3, $4, 'ok'
       WHERE (
         SELECT COUNT(*) FROM rag_template_calls
          WHERE run_id = $1 AND role = $2 AND status IN ('ok', 'empty')
       ) < $5
       RETURNING id`,
      [args.runId, args.role, args.phase, args.query, AGENT_RATE_LIMIT],
    );

    if (rows.length === 0) {
      // Cap hit. Insert a `rate_limited` row for telemetry; this row
      // does not count toward the cap (partial index excludes
      // status='rate_limited').
      await client.query(
        `INSERT INTO rag_template_calls (run_id, role, phase, query, status, completed_at)
         VALUES ($1::uuid, $2, $3, $4, 'rate_limited', NOW())`,
        [args.runId, args.role, args.phase, args.query],
      );
      await client.query("COMMIT");
      return null;
    }
    await client.query("COMMIT");
    return rows[0]?.id ?? null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Finalize a previously reserved call with terminal status + results.
 * Status MUST be one of the spec-defined values; CallStatus is a literal union.
 */
export async function finalizeCall(
  pool: PgPool,
  callId: string,
  status: Exclude<CallStatus, "rate_limited">,
  results: unknown,
): Promise<void> {
  await pool.query(
    `UPDATE rag_template_calls
        SET status = $2, results = $3::jsonb, completed_at = NOW()
      WHERE id = $1`,
    [callId, status, JSON.stringify(results)],
  );
}

/**
 * Record the orchestrator's `template_match` invocation. Always logged;
 * never counts toward the agent rate limit. Returns the row id so the
 * caller can call `finalizeCall` once retrieval completes.
 */
export async function recordOrchestratorCall(
  pool: PgPool,
  args: { runId: string; phase: string; query: string },
): Promise<string> {
  const { rows } = await pool.query<{ id: string }>(
    `INSERT INTO rag_template_calls (run_id, role, phase, query, status)
     VALUES ($1::uuid, 'orchestrator', $2, $3, 'ok')
     RETURNING id`,
    [args.runId, args.phase, args.query],
  );
  const id = rows[0]?.id;
  if (!id) throw new Error("recordOrchestratorCall: INSERT returned no row");
  return id;
}

/**
 * Resolve the team_id for a run (Req 4.4 — server-side trust, never trust
 * a team_id arg from the LLM). Joins runs → tasks. Returns null when the
 * task has no team (solo / pre-auth tasks).
 */
export async function resolveTeamId(pool: PgPool, runId: string): Promise<string | null> {
  const { rows } = await pool.query<{ team_id: string | null }>(
    `SELECT t.team_id
       FROM runs r
       JOIN tasks t ON t.id = r.task_id
      WHERE r.id = $1`,
    [runId],
  );
  return rows[0]?.team_id ?? null;
}
