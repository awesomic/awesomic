import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import type { PgPool } from "@/db/pool.ts";
import { DatabaseError } from "@/shared/index.ts";
import {
  AGENT_SESSION_COMPACTING_STATUS,
  type AgentErrorPayload,
  type AgentEventEnvelope,
  type AgentProviderId,
  type AgentSessionStatus,
  CONTEXT_COMPACTION_ERROR_CODES,
  type CompactBoundaryMetrics,
  type ContextCompactionErrorCode,
  type ContextCompactionErrorReason,
} from "@/shared/types/events.ts";

export const CONTEXT_COMPACTION_OUTCOME_LOG = "context-compaction outcome" as const;
/** Maximum time an immediate compaction may wait for the recap provider. */
export const COMPACTION_SUMMARY_TIMEOUT_MS = 90_000;
/**
 * A live recap must time out before recovery may recycle its claim. Keep this
 * strictly greater than {@link COMPACTION_SUMMARY_TIMEOUT_MS}.
 */
export const STALE_MANUAL_COMPACTION_CLAIM_MS = 5 * 60_000;

export type ManualCompactionClaim = { outcome: "claimed"; claimToken: string } | { outcome: "conflict" };
export type ManualCompactionRelease = "released" | "lost_claim";
export type ManualCompactionRenewal = "renewed" | "lost_claim";

export const COMPACTION_FINALIZE_STATUS_MATRIX = {
  manual: { expected: AGENT_SESSION_COMPACTING_STATUS, final: "idle" },
  auto: { expected: "running", final: "running" },
  deferred: { expected: "running", final: "running" },
} as const satisfies Record<
  "manual" | "auto" | "deferred",
  { expected: AgentSessionStatus; final: AgentSessionStatus }
>;

const DEFERRED_COMPACTION_SCHEDULABLE_STATUSES = ["queued", "running", "awaiting_user"] as const;
const COMPACTION_REQUEST_ID_SQL = `to_char(compact_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export type DeferredCompactionSchedule =
  | { outcome: "scheduled"; requestId: string; coalesced: boolean }
  | { outcome: "not_schedulable"; status: AgentSessionStatus };
export type DeferredCompactionCancellation = "cancelled" | "lost_claim";
export interface DeferredCompactionRequest {
  requestId: string;
  status: AgentSessionStatus;
  provider: AgentProviderId;
}
export type DeferredCompactionTerminalResult =
  | { outcome: "committed"; event: AgentEventEnvelope }
  | { outcome: "lost_claim"; reason?: DeferredCompactionStopReason };
export type DeferredCompactionArchiveResult =
  | { outcome: "archived"; event: AgentEventEnvelope | null }
  | { outcome: "missing" };
export interface DeferredCompactionTerminalInput {
  sessionId: string;
  requestId: string;
  code: ContextCompactionErrorCode;
  reason: ContextCompactionErrorReason;
  message: string;
  createdAt: Date;
  /** Archive in the same transaction when the request can no longer run. */
  finalStatus?: "archived";
  turnContinued?: boolean;
}

interface CompactionBoundaryBase {
  sessionId: string;
  summary: string;
  compactedThroughSeq: number;
  createdAt: Date;
  metrics?: CompactBoundaryMetrics;
}

export type FinalizeCompactionInput =
  | (CompactionBoundaryBase & { trigger: "manual"; claimToken: string })
  | (CompactionBoundaryBase & { trigger: "auto" })
  | (CompactionBoundaryBase & { trigger: "deferred"; requestId: string });

export type FinalizeCompactionResult =
  | { outcome: "committed"; boundary: AgentEventEnvelope }
  | { outcome: "lost_claim"; reason?: DeferredCompactionStopReason };
export type DeferredCompactionStopReason = "session_not_running" | "session_missing" | "turn_interrupted";
export type CompactionFinalizeFailureReason = "finalize_unavailable" | "transaction_rollback";

export interface StaleManualCompactionRecovery {
  recovered: number;
  sessionIds: string[];
}

export class CompactionSummaryTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`Context compaction summary timed out after ${timeoutMs}ms`);
    this.name = "CompactionSummaryTimeoutError";
  }
}

export class ManualCompactionClaimLostError extends Error {
  constructor() {
    super("Context compaction claim is no longer current");
    this.name = "ManualCompactionClaimLostError";
  }
}

export class CompactionFinalizeError extends DatabaseError {
  constructor(
    readonly reason: CompactionFinalizeFailureReason,
    sessionId: string,
    originalError?: unknown,
  ) {
    super(`Failed to finalize compaction for agent_session ${sessionId}`, originalError);
    this.name = "CompactionFinalizeError";
  }
}

interface CompactionBoundaryRow {
  id: string;
  session_id: string;
  seq: string | number;
  role: string;
  message_type: string;
  content: unknown;
  parent_id: string | null;
  subagent_id: string | null;
  created_at: Date;
}

function compactionRowToEnvelope(row: CompactionBoundaryRow): AgentEventEnvelope {
  const content =
    typeof row.content === "string"
      ? (JSON.parse(row.content) as AgentEventEnvelope["content"])
      : (row.content as AgentEventEnvelope["content"]);
  return {
    id: row.id,
    session_id: row.session_id,
    seq: typeof row.seq === "string" ? Number(row.seq) : row.seq,
    role: row.role as AgentEventEnvelope["role"],
    message_type: row.message_type as AgentEventEnvelope["message_type"],
    content,
    parent_id: row.parent_id,
    subagent_id: row.subagent_id,
    created_at: row.created_at,
  };
}

/**
 * Commit a compaction boundary and every state transition that makes it true
 * in one transaction. The transaction starts only after summary generation.
 */
export async function finalizeCompactionBoundary(
  pool: PgPool,
  input: FinalizeCompactionInput,
): Promise<FinalizeCompactionResult> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err: unknown) {
    throw new CompactionFinalizeError("finalize_unavailable", input.sessionId, err);
  }
  const matrix = COMPACTION_FINALIZE_STATUS_MATRIX[input.trigger];
  const claimToken = input.trigger === "manual" ? input.claimToken : null;
  const requestedAt = input.trigger === "deferred" ? input.requestId : null;
  let transactionStarted = false;
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const current = await client.query<{
      id: string;
      status: AgentSessionStatus;
      claim_token: string | null;
      request_id: string | null;
    }>(
      `SELECT id,
              status,
              compaction_claim_token::text AS claim_token,
              CASE WHEN compact_requested_at IS NULL THEN NULL
                   ELSE ${COMPACTION_REQUEST_ID_SQL}
              END AS request_id
         FROM agent_sessions
        WHERE id = $1
        FOR UPDATE`,
      [input.sessionId],
    );
    const currentRow = current.rows[0];
    const owns =
      currentRow?.status === matrix.expected &&
      (input.trigger === "manual"
        ? currentRow.claim_token === claimToken
        : input.trigger === "auto"
          ? currentRow.claim_token === null
          : currentRow.claim_token === null && currentRow.request_id === requestedAt);
    if (!currentRow || !owns) {
      const reason =
        input.trigger !== "deferred"
          ? undefined
          : !currentRow
            ? "session_missing"
            : currentRow.status !== matrix.expected
              ? "session_not_running"
              : undefined;
      await client.query("ROLLBACK");
      transactionClosed = true;
      return reason ? { outcome: "lost_claim", reason } : { outcome: "lost_claim" };
    }
    // A deferred request that arrives while an automatic or manual summary is
    // in flight is satisfied by that already-paid summary. The row lock is the
    // linear boundary: cancel-before-lock wins; schedule-after-lock remains pending.
    const fulfilledRequestId = input.trigger === "deferred" ? input.requestId : currentRow.request_id;
    const boundaryTrigger = fulfilledRequestId ? "deferred" : input.trigger;

    const inserted = await client.query<CompactionBoundaryRow>(
      `INSERT INTO agent_messages (
         id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
       )
       SELECT $2, $1, COALESCE(MAX(seq), 0) + 1, 'system', 'compact_boundary', $3::jsonb, NULL, NULL, $4
         FROM agent_messages
        WHERE session_id = $1
      RETURNING id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at`,
      [
        input.sessionId,
        randomUUID(),
        serializeJsonbContent({
          type: "compact_boundary",
          summary: input.summary,
          compactedThroughSeq: input.compactedThroughSeq,
          trigger: boundaryTrigger,
          ...(fulfilledRequestId ? { requestId: fulfilledRequestId } : {}),
          ...(input.metrics ? { metrics: input.metrics } : {}),
        }),
        input.createdAt,
      ],
    );
    const insertedRow = inserted.rows[0];
    if (!insertedRow) {
      throw new DatabaseError(`Compaction boundary insert returned no row for agent_session ${input.sessionId}`);
    }

    const providerReset = await client.query<{ id: string }>(
      `UPDATE agent_sessions
          SET provider_session_id = NULL,
              updated_at = NOW()
        WHERE id = $1
      RETURNING id`,
      [input.sessionId],
    );
    if (!providerReset.rows[0]) {
      throw new DatabaseError(`Compaction provider reset lost ownership for agent_session ${input.sessionId}`);
    }

    const statusFinalized = await client.query<{ id: string }>(
      `UPDATE agent_sessions
          SET status = $2,
              compaction_claim_token = CASE WHEN $3 = 'manual' THEN NULL ELSE compaction_claim_token END,
              compact_requested_at = CASE
                WHEN $4::timestamptz IS NOT NULL
                  AND compact_requested_at = $4::timestamptz THEN NULL
                ELSE compact_requested_at
              END,
              updated_at = NOW()
        WHERE id = $1
      RETURNING id`,
      [input.sessionId, matrix.final, input.trigger, fulfilledRequestId],
    );
    if (!statusFinalized.rows[0]) {
      throw new DatabaseError(`Compaction status finalize lost ownership for agent_session ${input.sessionId}`);
    }

    await client.query("COMMIT");
    transactionClosed = true;
    return { outcome: "committed", boundary: compactionRowToEnvelope(insertedRow) };
  } catch (err: unknown) {
    let reason: CompactionFinalizeFailureReason = "finalize_unavailable";
    if (transactionStarted && !transactionClosed) {
      try {
        await client.query("ROLLBACK");
        reason = "transaction_rollback";
      } catch {
        // A failed rollback is not reported as an achieved rollback.
      }
    }
    throw new CompactionFinalizeError(reason, input.sessionId, err);
  } finally {
    client.release();
  }
}

/**
 * Schedule one deferred request on a busy session. The database timestamp is
 * returned as opaque UTC microsecond text and never converted through Date.
 */
export async function scheduleDeferredCompaction(pool: PgPool, sessionId: string): Promise<DeferredCompactionSchedule> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err: unknown) {
    throw new DatabaseError(`Failed to schedule deferred compaction for agent_session ${sessionId}`, err);
  }
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    const current = await client.query<{
      status: AgentSessionStatus;
      request_id: string | null;
    }>(
      `SELECT status,
              CASE WHEN compact_requested_at IS NULL THEN NULL
                   ELSE ${COMPACTION_REQUEST_ID_SQL}
              END AS request_id
         FROM agent_sessions
        WHERE id = $1
        FOR UPDATE`,
      [sessionId],
    );
    const row = current.rows[0];
    if (!row || !(DEFERRED_COMPACTION_SCHEDULABLE_STATUSES as readonly string[]).includes(row.status)) {
      await client.query("ROLLBACK");
      transactionClosed = true;
      return { outcome: "not_schedulable", status: row?.status ?? "archived" };
    }
    if (row.request_id) {
      await client.query("COMMIT");
      transactionClosed = true;
      return { outcome: "scheduled", requestId: row.request_id, coalesced: true };
    }
    const inserted = await client.query<{ request_id: string }>(
      `UPDATE agent_sessions
          SET compact_requested_at = clock_timestamp()
        WHERE id = $1
          AND status = ANY($2::text[])
          AND compact_requested_at IS NULL
      RETURNING ${COMPACTION_REQUEST_ID_SQL} AS request_id`,
      [sessionId, [...DEFERRED_COMPACTION_SCHEDULABLE_STATUSES]],
    );
    const requestId = inserted.rows[0]?.request_id;
    if (!requestId) {
      throw new DatabaseError(`Deferred compaction schedule lost its locked row for agent_session ${sessionId}`);
    }
    await client.query("COMMIT");
    transactionClosed = true;
    return { outcome: "scheduled", requestId, coalesced: false };
  } catch (err: unknown) {
    if (!transactionClosed) await client.query("ROLLBACK").catch(() => undefined);
    if (err instanceof DatabaseError) throw err;
    throw new DatabaseError(`Failed to schedule deferred compaction for agent_session ${sessionId}`, err);
  } finally {
    client.release();
  }
}

/** Clear only the request ID the editor actually observed. */
export async function cancelDeferredCompaction(
  pool: PgPool,
  sessionId: string,
  requestId: string,
): Promise<DeferredCompactionCancellation> {
  try {
    const result = await pool.query<{ id: string }>(
      `UPDATE agent_sessions
          SET compact_requested_at = NULL
        WHERE id = $1
          AND compact_requested_at = $2::timestamptz
      RETURNING id`,
      [sessionId, requestId],
    );
    return result.rows[0] ? "cancelled" : "lost_claim";
  } catch (err: unknown) {
    throw new DatabaseError(`Failed to cancel deferred compaction for agent_session ${sessionId}`, err);
  }
}

/** Read the exact opaque request token at a serialized worker boundary. */
export async function getDeferredCompactionRequest(
  pool: PgPool,
  sessionId: string,
): Promise<DeferredCompactionRequest | null> {
  try {
    const result = await pool.query<{
      request_id: string;
      status: AgentSessionStatus;
      provider: AgentProviderId;
    }>(
      `SELECT ${COMPACTION_REQUEST_ID_SQL} AS request_id, status, provider
         FROM agent_sessions
        WHERE id = $1
          AND compact_requested_at IS NOT NULL`,
      [sessionId],
    );
    const row = result.rows[0];
    return row ? { requestId: row.request_id, status: row.status, provider: row.provider } : null;
  } catch (err: unknown) {
    throw new DatabaseError(`Failed to read deferred compaction for agent_session ${sessionId}`, err);
  }
}

/**
 * Resolve a terminal deferred outcome as one durable fact. A newer token makes
 * the old claimant lose; database failure rolls back and keeps the token.
 */
export async function finalizeDeferredCompactionTerminal(
  pool: PgPool,
  input: DeferredCompactionTerminalInput,
): Promise<DeferredCompactionTerminalResult> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err: unknown) {
    throw new CompactionFinalizeError("finalize_unavailable", input.sessionId, err);
  }
  let transactionStarted = false;
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const expectedStatus = input.finalStatus ?? "running";
    const current = await client.query<{ id: string; status: AgentSessionStatus; request_id: string | null }>(
      `SELECT id,
              status,
              CASE WHEN compact_requested_at IS NULL THEN NULL
                   ELSE ${COMPACTION_REQUEST_ID_SQL}
              END AS request_id
         FROM agent_sessions
        WHERE id = $1
        FOR UPDATE`,
      [input.sessionId],
    );
    const currentRow = current.rows[0];
    if (!currentRow || currentRow.status !== expectedStatus || currentRow.request_id !== input.requestId) {
      const reason = !currentRow
        ? "session_missing"
        : currentRow.status !== expectedStatus
          ? "session_not_running"
          : undefined;
      await client.query("ROLLBACK");
      transactionClosed = true;
      return reason ? { outcome: "lost_claim", reason } : { outcome: "lost_claim" };
    }
    const content: AgentErrorPayload = {
      type: "error",
      message: input.message,
      recoverable: input.reason !== "input_exceeds_summary_limit",
      code: input.code,
      requestId: input.requestId,
      reason: input.reason,
      turnContinued: input.turnContinued ?? true,
    };
    const inserted = await client.query<CompactionBoundaryRow>(
      `INSERT INTO agent_messages (
         id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
       )
       SELECT $2, $1, COALESCE(MAX(seq), 0) + 1, 'system', 'error', $3::jsonb, NULL, NULL, $4
         FROM agent_messages
        WHERE session_id = $1
      RETURNING id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at`,
      [input.sessionId, randomUUID(), serializeJsonbContent(content), input.createdAt],
    );
    const insertedRow = inserted.rows[0];
    if (!insertedRow) {
      throw new DatabaseError(
        `Deferred compaction terminal event returned no row for agent_session ${input.sessionId}`,
      );
    }
    const cleared = await client.query<{ id: string }>(
      `UPDATE agent_sessions
          SET compact_requested_at = NULL,
              status = COALESCE($3, status),
              updated_at = NOW()
        WHERE id = $1
          AND compact_requested_at = $2::timestamptz
      RETURNING id`,
      [input.sessionId, input.requestId, input.finalStatus ?? null],
    );
    if (!cleared.rows[0]) {
      throw new DatabaseError(`Deferred compaction terminal clear lost ownership for agent_session ${input.sessionId}`);
    }
    await client.query("COMMIT");
    transactionClosed = true;
    return { outcome: "committed", event: compactionRowToEnvelope(insertedRow) };
  } catch (err: unknown) {
    let reason: CompactionFinalizeFailureReason = "finalize_unavailable";
    if (transactionStarted && !transactionClosed) {
      try {
        await client.query("ROLLBACK");
        reason = "transaction_rollback";
      } catch {
        // A failed rollback is not reported as an achieved rollback.
      }
    }
    throw new CompactionFinalizeError(reason, input.sessionId, err);
  } finally {
    client.release();
  }
}

/**
 * Linearize a runaway archive against scheduling on the same row lock. A
 * request scheduled before this lock is expired in the archive transaction;
 * a scheduler arriving after the lock observes `archived` and writes nothing.
 */
export async function archiveSessionWithDeferredCompactionExpiry(
  pool: PgPool,
  sessionId: string,
  createdAt: Date,
): Promise<DeferredCompactionArchiveResult> {
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (err: unknown) {
    throw new CompactionFinalizeError("finalize_unavailable", sessionId, err);
  }
  let transactionStarted = false;
  let transactionClosed = false;
  try {
    await client.query("BEGIN");
    transactionStarted = true;
    const current = await client.query<{ request_id: string | null }>(
      `SELECT CASE WHEN compact_requested_at IS NULL THEN NULL
                   ELSE ${COMPACTION_REQUEST_ID_SQL}
              END AS request_id
         FROM agent_sessions
        WHERE id = $1
        FOR UPDATE`,
      [sessionId],
    );
    const row = current.rows[0];
    if (!row) {
      await client.query("ROLLBACK");
      transactionClosed = true;
      return { outcome: "missing" };
    }

    let event: AgentEventEnvelope | null = null;
    if (row.request_id) {
      const content: AgentErrorPayload = {
        type: "error",
        message: "Scheduled context compaction expired because the conversation was archived.",
        recoverable: true,
        code: CONTEXT_COMPACTION_ERROR_CODES.expired,
        requestId: row.request_id,
        reason: "session_archived",
        turnContinued: false,
      };
      const inserted = await client.query<CompactionBoundaryRow>(
        `INSERT INTO agent_messages (
           id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at
         )
         SELECT $2, $1, COALESCE(MAX(seq), 0) + 1, 'system', 'error', $3::jsonb, NULL, NULL, $4
           FROM agent_messages
          WHERE session_id = $1
        RETURNING id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at`,
        [sessionId, randomUUID(), serializeJsonbContent(content), createdAt],
      );
      const insertedRow = inserted.rows[0];
      if (!insertedRow) {
        throw new DatabaseError(`Deferred compaction archive event returned no row for agent_session ${sessionId}`);
      }
      event = compactionRowToEnvelope(insertedRow);
    }

    const archived = await client.query<{ id: string }>(
      `UPDATE agent_sessions
          SET status = 'archived',
              compact_requested_at = NULL,
              updated_at = NOW()
        WHERE id = $1
          AND (
            ($2::timestamptz IS NULL AND compact_requested_at IS NULL)
            OR compact_requested_at = $2::timestamptz
          )
      RETURNING id`,
      [sessionId, row.request_id],
    );
    if (!archived.rows[0]) {
      throw new DatabaseError(`Deferred compaction archive lost ownership for agent_session ${sessionId}`);
    }
    await client.query("COMMIT");
    transactionClosed = true;
    return { outcome: "archived", event };
  } catch (err: unknown) {
    let reason: CompactionFinalizeFailureReason = "finalize_unavailable";
    if (transactionStarted && !transactionClosed) {
      try {
        await client.query("ROLLBACK");
        reason = "transaction_rollback";
      } catch {
        // A failed rollback is not reported as an achieved rollback.
      }
    }
    throw new CompactionFinalizeError(reason, sessionId, err);
  } finally {
    client.release();
  }
}

/** Atomically claim one idle session; PostgreSQL writes the opaque owner token. */
export async function claimManualCompaction(pool: PgPool, sessionId: string): Promise<ManualCompactionClaim> {
  try {
    const result = await pool.query<{ compaction_claim_token: string }>(
      `UPDATE agent_sessions
          SET status = $2,
              compaction_claim_token = gen_random_uuid(),
              updated_at = NOW()
        WHERE id = $1
          AND status = 'idle'
      RETURNING compaction_claim_token::text`,
      [sessionId, AGENT_SESSION_COMPACTING_STATUS],
    );
    const claimToken = result.rows[0]?.compaction_claim_token;
    return claimToken ? { outcome: "claimed", claimToken } : { outcome: "conflict" };
  } catch (err: unknown) {
    throw new DatabaseError(
      `Failed to claim manual compaction for agent_session ${sessionId}`,
      err instanceof Error ? err : undefined,
    );
  }
}

/**
 * Renew the current owner immediately after summary completion. A timed-out or
 * recovered owner cannot hand a late summary to the legacy append/reset tail.
 */
export async function renewManualCompactionClaim(
  pool: PgPool,
  sessionId: string,
  claimToken: string,
): Promise<ManualCompactionRenewal> {
  try {
    const result = await pool.query<{ id: string }>(
      `UPDATE agent_sessions
          SET updated_at = NOW()
        WHERE id = $1
          AND status = $2
          AND compaction_claim_token = $3::uuid
      RETURNING id`,
      [sessionId, AGENT_SESSION_COMPACTING_STATUS, claimToken],
    );
    return result.rows[0] ? "renewed" : "lost_claim";
  } catch (err: unknown) {
    throw new DatabaseError(
      `Failed to renew manual compaction claim for agent_session ${sessionId}`,
      err instanceof Error ? err : undefined,
    );
  }
}

/** Return only the matching owner to idle; a recycled claim makes the old token lose. */
export async function releaseManualCompaction(
  pool: PgPool,
  sessionId: string,
  claimToken: string,
): Promise<ManualCompactionRelease> {
  try {
    const result = await pool.query<{ id: string }>(
      `UPDATE agent_sessions
          SET status = 'idle',
              compaction_claim_token = NULL,
              updated_at = NOW()
        WHERE id = $1
          AND status = $2
          AND compaction_claim_token = $3::uuid
      RETURNING id`,
      [sessionId, AGENT_SESSION_COMPACTING_STATUS, claimToken],
    );
    return result.rows[0] ? "released" : "lost_claim";
  } catch (err: unknown) {
    throw new DatabaseError(
      `Failed to release manual compaction claim for agent_session ${sessionId}`,
      err instanceof Error ? err : undefined,
    );
  }
}

/**
 * Reset only stale token-owned claims. The CTE snapshots the exact token and
 * the UPDATE rechecks it, so recovery cannot clear a replacement claim.
 */
export async function recoverStaleManualCompactions(pool: PgPool): Promise<StaleManualCompactionRecovery> {
  try {
    const result = await pool.query<{ id: string }>(
      `WITH stale_claims AS (
         SELECT id, compaction_claim_token, updated_at
           FROM agent_sessions
          WHERE status = $1
            AND compaction_claim_token IS NOT NULL
            AND updated_at < NOW() - INTERVAL '1 millisecond' * $2
       )
       UPDATE agent_sessions AS session
          SET status = 'idle',
              compaction_claim_token = NULL,
              updated_at = NOW()
         FROM stale_claims
        WHERE session.id = stale_claims.id
          AND session.status = $1
          AND session.compaction_claim_token = stale_claims.compaction_claim_token
          AND session.updated_at = stale_claims.updated_at
          AND session.updated_at < NOW() - INTERVAL '1 millisecond' * $2
      RETURNING session.id`,
      [AGENT_SESSION_COMPACTING_STATUS, STALE_MANUAL_COMPACTION_CLAIM_MS],
    );
    const sessionIds = result.rows.map((row) => row.id);
    return { recovered: sessionIds.length, sessionIds };
  } catch (err: unknown) {
    throw new DatabaseError("Failed to recover stale manual compaction claims", err instanceof Error ? err : undefined);
  }
}

/** Bound and cancel the summarizer; a timed-out provider request cannot keep spending. */
export async function runWithCompactionSummaryTimeout<T>(
  startSummary: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = COMPACTION_SUMMARY_TIMEOUT_MS,
  abortSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const summarySignal = abortSignal ? AbortSignal.any([abortSignal, controller.signal]) : controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectOnAbort: (() => void) | undefined;
  const parentAbort = abortSignal
    ? new Promise<never>((_, reject) => {
        rejectOnAbort = () => reject(abortSignal.reason ?? new DOMException("Turn interrupted", "AbortError"));
        if (abortSignal.aborted) rejectOnAbort();
        else abortSignal.addEventListener("abort", rejectOnAbort, { once: true });
      })
    : undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => startSummary(summarySignal)),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => {
            const timeoutError = new CompactionSummaryTimeoutError(timeoutMs);
            reject(timeoutError);
            controller.abort(timeoutError);
          },
          Math.max(0, timeoutMs),
        );
      }),
      ...(parentAbort ? [parentAbort] : []),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (abortSignal && rejectOnAbort) abortSignal.removeEventListener("abort", rejectOnAbort);
  }
}
