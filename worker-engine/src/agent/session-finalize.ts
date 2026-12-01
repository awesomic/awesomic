import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import {
  ARCHIVED_SESSION_TASK_TERMINAL_STATUS,
  agentSessionStatusToTaskStatus,
  sessionTaskStatusValueSql,
  sessionTaskStatusWriteGuardSql,
  TASK_STATUS_IN_FLIGHT,
} from "@/agent/task-status-sync.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import { DatabaseError } from "@/shared/index.ts";
import { createLogger, formatErrorChain } from "@/shared/logger.ts";
import type { AgentEventEnvelope, AgentSessionStatus } from "@/shared/types/events.ts";
import { syncLegacyTaskWorkItem, withWorkItemTransaction } from "@/tasks/work-item-dual-write.ts";
import type { ProviderOperationalFailureKind } from "./providers/normalized-event.ts";

export const AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION = "studio_turn_claim_nonce";
/**
 * Counts the user's Stop presses on this session. A follow-up queued behind a
 * running turn records the count it was accepted at; any later Stop changes it,
 * which is how the worker tells a message the Stop cancels from one sent after.
 * A turn start is fenced on it too: a Stop records it before it aborts anything.
 */
export const AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION = "studio_stop_generation";

/** The Stop count recorded in `provider_options` (0 when none). */
export function stopGenerationFromOptions(options: Record<string, unknown>): number {
  const value = options[AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/**
 * The session's latest message seq at the latest Stop press. A turn that starts or
 * resumes afterwards appends a newer `queued`/`running` lifecycle, so the press never
 * carries over to a later turn — a question resume or a retry included.
 */
export const AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION = "studio_stop_seq";

/** The lifecycle statuses a turn appends when it starts or resumes, and the only ones a Stop can still end. */
export const AGENT_TURN_START_STATUSES = ["queued", "running"] as const satisfies readonly AgentSessionStatus[];

/** The seq recorded by the latest Stop press, or `null` when none was recorded. */
export function stopSeqFromOptions(options: Record<string, unknown>): number | null {
  const value = options[AGENT_SESSION_STOP_SEQ_PROVIDER_OPTION];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * Whether the live turn already took a Stop and is only saving its work. The worker
 * writes `interrupted` once the stopped turn has settled (pulled and saved its files),
 * so until then the session still reads `queued` or `running`. Only those two statuses
 * admit a press; any other status is already settled or is not a turn a Stop ends.
 * `latestTurnStartSeq` is the seq of the session's newest lifecycle in
 * {@link AGENT_TURN_START_STATUSES}.
 */
export function isStopAcceptedForLiveTurn(input: {
  status: AgentSessionStatus;
  stopSeq: number | null;
  latestTurnStartSeq: number | null;
}): boolean {
  if (!(AGENT_TURN_START_STATUSES as readonly AgentSessionStatus[]).includes(input.status)) return false;
  if (input.stopSeq === null || input.latestTurnStartSeq === null) return false;
  return input.latestTurnStartSeq <= input.stopSeq;
}

export interface ProviderHealthObservation {
  failureKind: ProviderOperationalFailureKind | null;
}

export interface FinalizeSessionAndTaskInput {
  sessionId: string;
  taskId: string;
  status: AgentSessionStatus;
  onlyIfInFlight?: boolean;
  /** Absent means unobserved/preserve. Present with null failureKind records healthy. */
  providerObservation?: ProviderHealthObservation;
  /**
   * Write only while the session still carries this claim nonce and Stop count. The worker
   * starting a turn passes what it read at pickup, so a Stop that landed in between is never
   * revived into `running`. Status is deliberately
   * not part of it: a question resume moves `awaiting_user` to `running` after enqueueing the
   * same turn, and every Stop counts itself before it settles anything.
   */
  startFence?: AgentSessionStartFence;
  /**
   * Write only while the session still holds this claim, in one of `statuses`. The worker
   * settling a turn whose start lost the race passes the claim it picked up, so a turn that
   * was already settled or re-claimed in the meantime is never ended by a worker that no
   * longer owns it.
   */
  claimFence?: AgentSessionClaimFence;
}

/** The turn a worker picked up: its claim, and the Stop count it was picked up at. */
export interface AgentSessionStartFence {
  claimNonce: string | null;
  stopGeneration: number;
}

/**
 * A claim, and the statuses in which it is still unsettled. Kept separate from
 * {@link AgentSessionStartFence} because a Stop counts itself before it settles anything: the
 * count is what a start must not survive, and precisely what a recovery must ignore.
 */
export interface AgentSessionClaimFence {
  statuses: readonly AgentSessionStatus[];
  claimNonce: string | null;
}

export interface FinalizeSessionAndTaskWithMessageInput extends FinalizeSessionAndTaskInput {
  lifecycle: AgentEventEnvelope;
  expectedStatus?: AgentSessionStatus;
  expectedClaimNonce?: string | null;
}
export type PushTerminalOutcome = "needs_input" | "failed" | "finished";

export type PushTerminalTransition =
  | {
      flipped: true;
      taskId: string;
      sessionId: string;
      outcome: PushTerminalOutcome;
      sequence: bigint;
      transitionKey: string;
      settlementActivityAt: Date;
    }
  | { flipped: false };

export interface FinalizePushTerminalTransitionInput {
  sessionId: string;
  taskId: string;
  outcome: PushTerminalOutcome;
  /** Absent means unobserved/preserve. Present with null failureKind records healthy. */
  providerObservation?: ProviderHealthObservation;
  /** Crash recovery may atomically bind its synthetic terminal envelopes. */
  lastMessageAt?: Date;
}

type SessionFinalizeQuery = Pick<PgPool, "query">;

const PUSH_TERMINAL_TRANSITION_DOMAIN = "somic:web-push-terminal-transition:v1";
const LAST_MESSAGE_AT_DEBOUNCE_MS = 1_000;

/** The claim nonce a turn claim wrote into `provider_options`, or `null` when none. */
export function claimNonceFromOptions(options: unknown): string | null {
  if (typeof options === "string") {
    try {
      options = JSON.parse(options) as unknown;
    } catch {
      return null;
    }
  }
  if (!options || typeof options !== "object" || Array.isArray(options)) return null;
  const value = (options as Record<string, unknown>)[AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION];
  return typeof value === "string" ? value : null;
}

export function derivePushTerminalTransitionKey(
  sessionId: string,
  sequence: bigint,
  outcome: PushTerminalOutcome,
): string {
  return createHash("sha256")
    .update(PUSH_TERMINAL_TRANSITION_DOMAIN)
    .update("\0")
    .update(sessionId)
    .update("\0")
    .update(sequence.toString(10))
    .update("\0")
    .update(outcome)
    .digest("base64url");
}

/**
 * The statement that settles a turn also owns the task's settled status, so the
 * board stage moves in the same commit. The worker's follow-up
 * `syncTaskStatusFromSession` finds that status already written and changes
 * nothing, so it can never be the write that moves the stage out of
 * `in_progress` (#5115). Reuses the caller's transaction; on a pool it owns one.
 * A failed stage sync rolls the settlement back with it, as on the Stop path, so
 * the turn is redelivered rather than committed with a stale board stage.
 */
export async function finalizeSessionAndTaskInTransaction(
  client: SessionFinalizeQuery,
  input: FinalizeSessionAndTaskInput,
): Promise<{ flipped: boolean }> {
  return withWorkItemTransaction(client, (db) => settleSessionAndTaskStatus(db, input));
}

async function settleSessionAndTaskStatus(
  client: SessionFinalizeQuery,
  input: FinalizeSessionAndTaskInput,
): Promise<{ flipped: boolean }> {
  const taskStatus = agentSessionStatusToTaskStatus(input.status);
  /**
   * Archival maps to no task status, so the mapped write below skips it — but
   * archiving ends the only session the task is allowed to have. Settle a task
   * still claiming to be in flight in the SAME statement, so the session can
   * never be archived while its task keeps reporting work in progress.
   *
   * Exclusive with `taskStatus` by construction: `archived` is the one status
   * the mapping returns null for, so exactly one of the two task writes is ever
   * armed and they cannot fight over the row.
   */
  const archivedTaskStatus = input.status === "archived" ? ARCHIVED_SESSION_TASK_TERMINAL_STATUS : null;
  const result = await client.query<{ session_updated: boolean; task_updated: boolean }>(
    `WITH sess AS (
           UPDATE agent_sessions
              SET status = $2,
                  provider_observed_at = CASE
                    WHEN $6::boolean THEN now()
                    ELSE provider_observed_at
                  END,
                  provider_operational_failure_kind = CASE
                    WHEN $6::boolean THEN $7::text
                    ELSE provider_operational_failure_kind
                  END,
                  updated_at = now()
            WHERE id = $1
              AND task_id = $3
              AND ($4::boolean IS NOT TRUE OR status IN ('queued', 'running'))
              AND ($10::boolean IS NOT TRUE
                   OR (provider_options ->> $11 IS NOT DISTINCT FROM $12::text
                       AND COALESCE((provider_options ->> $13)::bigint, 0) = $14::bigint))
              -- Same compare-and-set, on the claim alone: a worker settling a turn that lost
              -- the start race must not end a turn a Stop already settled or a new message
              -- re-claimed. The Stop count is deliberately not part of it.
              AND (NOT $15::boolean
                   OR (status = ANY($16::text[])
                       AND provider_options ->> $11 IS NOT DISTINCT FROM $17::text))
            RETURNING task_id
         ),
         task AS (
           UPDATE tasks
              SET status = ${sessionTaskStatusValueSql("$5::text")},
                  updated_at = now()
            WHERE $5::text IS NOT NULL
              AND id = $3
              AND status <> $5
              AND ${sessionTaskStatusWriteGuardSql("$5::text")}
              AND EXISTS (SELECT 1 FROM sess)
            RETURNING id
         ),
         archived_task AS (
           UPDATE tasks
              SET status = ${sessionTaskStatusValueSql("$8::text")},
                  updated_at = now()
            WHERE $8::text IS NOT NULL
              AND id = $3
              AND status = $9
              AND EXISTS (SELECT 1 FROM sess)
              -- A duplicate or late archive of an already-archived session
              -- must not settle a task a successor has since reclaimed. The
              -- sess CTE proves this statement wrote the row, not that it was
              -- the write that archived it. Data-modifying CTEs read the
              -- pre-statement snapshot, so this sees every OTHER session at
              -- its committed status while excluding the one being archived.
              AND NOT EXISTS (
                SELECT 1
                  FROM agent_sessions
                 WHERE task_id = $3
                   AND id <> $1
                   AND status <> 'archived'
              )
            RETURNING id
         )
         SELECT EXISTS(SELECT 1 FROM sess) AS session_updated,
                EXISTS(SELECT 1 FROM task) OR EXISTS(SELECT 1 FROM archived_task) AS task_updated`,
    [
      input.sessionId,
      input.status,
      input.taskId,
      input.onlyIfInFlight === true,
      taskStatus,
      input.providerObservation !== undefined,
      input.providerObservation?.failureKind ?? null,
      archivedTaskStatus,
      TASK_STATUS_IN_FLIGHT,
      input.startFence !== undefined,
      AGENT_SESSION_TURN_CLAIM_PROVIDER_OPTION,
      input.startFence?.claimNonce ?? null,
      AGENT_SESSION_STOP_GENERATION_PROVIDER_OPTION,
      input.startFence?.stopGeneration ?? 0,
      input.claimFence !== undefined,
      input.claimFence?.statuses ?? [],
      input.claimFence?.claimNonce ?? null,
    ],
  );
  if (result.rows[0]?.task_updated === true) {
    await syncLegacyTaskWorkItem(client, input.taskId, null, { settled: true });
  }
  return { flipped: result.rows[0]?.session_updated === true };
}

const log = createLogger("session-finalize");

/**
 * After a turn-end write commits, carry the live session's time onto the chat
 * row. Migration 322's session trigger never waits for a chat row another
 * transaction holds (that wait is what deadlocked Stop against a streamed
 * line), so a bump can be skipped at the very end of a turn; this ordinary,
 * lock-waiting write runs with no session lock held and closes that gap.
 * Fails open: the next write to the chat carries the time anyway.
 */
export async function catchUpChatActivity(pool: Pick<PgPool, "query">, taskId: string): Promise<void> {
  try {
    await pool.query(`SELECT catch_up_task_last_activity_at($1::uuid)`, [taskId]);
  } catch (err) {
    log.warn("Chat activity catch-up failed; the next chat write carries it", {
      task_id: taskId,
      error: formatErrorChain(err),
    });
  }
}

export async function finalizeSessionAndTask(
  pool: PgPool,
  input: FinalizeSessionAndTaskInput,
): Promise<{ flipped: boolean }> {
  try {
    const result = await withDbRetry(() => finalizeSessionAndTaskInTransaction(pool, input));
    if (result.flipped) await catchUpChatActivity(pool, input.taskId);
    return result;
  } catch (err) {
    throw new DatabaseError(
      `Failed to finalize agent_session ${input.sessionId} with task ${input.taskId}`,
      err instanceof Error ? err : undefined,
    );
  }
}

/** Terminalize and bind a user Stop marker in one database transaction. */
export async function finalizeSessionAndTaskWithMessage(
  pool: PgPool,
  input: FinalizeSessionAndTaskWithMessageInput,
): Promise<{ flipped: boolean; envelope: AgentEventEnvelope }> {
  let lastError: unknown;
  for (let retryAttempt = 0; retryAttempt < 3; retryAttempt++) {
    try {
      // withDbRetry handles transient pool acquisition/query failures. Each
      // retry invokes a new transaction attempt and therefore a fresh client.
      return await withDbRetry(() => finalizeSessionAndTaskWithMessageAttempt(pool, input));
    } catch (err) {
      lastError = err;
      const code = (err as { code?: string })?.code;
      if (retryAttempt < 2 && (code === "40001" || code === "40P01" || code === "23505")) continue;
      break;
    }
  }

  if (lastError instanceof DatabaseError) throw lastError;
  throw new DatabaseError(
    `Failed to finalize agent_session ${input.sessionId} with lifecycle message`,
    lastError instanceof Error ? lastError : undefined,
  );
}

async function finalizeSessionAndTaskWithMessageAttempt(
  pool: PgPool,
  input: FinalizeSessionAndTaskWithMessageInput,
): Promise<{ flipped: boolean; envelope: AgentEventEnvelope }> {
  const taskStatus = agentSessionStatusToTaskStatus(input.status);
  const lifecycle = input.lifecycle;
  let client: PoolClient | null = null;
  let began = false;
  let committed = false;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    began = true;

    const task = await client.query<{ id: string }>(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [input.taskId]);
    if (!task.rows[0]) throw new DatabaseError(`Task ${input.taskId} missing while finalizing Stop`);

    const locked = await client.query<{ task_id: string; status: AgentSessionStatus; provider_options: unknown }>(
      `SELECT task_id, status, provider_options FROM agent_sessions
        WHERE id = $1 AND task_id = $2 FOR UPDATE`,
      [input.sessionId, input.taskId],
    );
    const current = locked.rows[0];
    const expectedStatuses: AgentSessionStatus[] =
      input.expectedStatus === "queued" ? ["queued", "running"] : input.expectedStatus ? [input.expectedStatus] : [];
    if (
      !current ||
      current.task_id !== input.taskId ||
      (input.onlyIfInFlight && !["queued", "running"].includes(current.status)) ||
      (input.expectedStatus && !expectedStatuses.includes(current.status)) ||
      (input.expectedClaimNonce !== undefined &&
        claimNonceFromOptions(current.provider_options) !== input.expectedClaimNonce)
    ) {
      await client.query("COMMIT");
      committed = true;
      return { flipped: false, envelope: lifecycle };
    }

    // Filed under the latest typed message on purpose, including during a turn an
    // answer started: that is the turn the session claim names (see
    // `user-turn-message-types.ts`).
    const latest = await client.query<{ id: string | null; next_seq: number }>(
      `SELECT latest.id,
              COALESCE(max_seq.next_seq, 1) AS next_seq
         FROM (SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
                 FROM agent_messages WHERE session_id = $1) AS max_seq
         LEFT JOIN LATERAL (
           SELECT id FROM agent_messages
            WHERE session_id = $1 AND role = 'user' AND message_type = 'message'
            ORDER BY agent_messages.seq DESC LIMIT 1
         ) AS latest ON TRUE`,
      [input.sessionId],
    );
    const parent = latest.rows[0];
    if (!parent) throw new DatabaseError(`Failed to resolve Stop sequence for session ${input.sessionId}`);

    const inserted = await client.query<{ id: string; seq: number; parent_id: string; created_at: Date }>(
      `INSERT INTO agent_messages
         (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
       VALUES ($1, $2, $3, 'system', 'lifecycle', $4::jsonb, $5, NULL, $6)
       RETURNING id, seq, parent_id, created_at`,
      [
        lifecycle.id,
        input.sessionId,
        parent.next_seq,
        JSON.stringify(lifecycle.content),
        parent.id,
        lifecycle.created_at,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw new DatabaseError(`Failed to persist Stop lifecycle for session ${input.sessionId}`);

    await client.query(
      `UPDATE agent_sessions
          SET status = $2,
              last_message_at = CASE WHEN last_message_at IS NULL OR last_message_at <= $3::timestamptz - ($4::double precision * interval '1 millisecond') THEN $3 ELSE last_message_at END,
              updated_at = now()
        WHERE id = $1`,
      [input.sessionId, input.status, row.created_at, LAST_MESSAGE_AT_DEBOUNCE_MS],
    );
    const mirroredStatus = await client.query(
      `UPDATE tasks SET status = ${sessionTaskStatusValueSql("$2::text")}, updated_at = now()
        WHERE id = $1 AND status <> $2 AND ${sessionTaskStatusWriteGuardSql("$2::text")}`,
      [input.taskId, taskStatus],
    );
    if (mirroredStatus.rowCount) await syncLegacyTaskWorkItem(client, input.taskId, null, { settled: true });
    await client.query("COMMIT");
    committed = true;
    return {
      flipped: true,
      envelope: {
        ...lifecycle,
        session_id: input.sessionId,
        seq: Number(row.seq),
        parent_id: row.parent_id,
        created_at: row.created_at,
      },
    };
  } finally {
    // A failed transactional attempt must leave no open transaction and every
    // acquired client must be returned to the pool. No client exists when
    // pool.connect() itself fails, so neither action is attempted then.
    if (client && began && !committed) await client.query("ROLLBACK").catch(() => undefined);
    client?.release();
  }
}

/**
 * Owns the retry-safe durable identity for one meaningful terminal transition.
 * The external notification is deliberately scheduled by the caller only
 * after this committed CTE returns a winner.
 */
export async function finalizePushTerminalTransitionInTransaction(
  client: SessionFinalizeQuery,
  input: FinalizePushTerminalTransitionInput,
): Promise<PushTerminalTransition> {
  // Same ownership as finalizeSessionAndTaskInTransaction: the board stage moves
  // in the commit that settles the task status (#5115).
  return withWorkItemTransaction(client, (db) => settlePushTerminalTransition(db, input));
}

async function settlePushTerminalTransition(
  client: SessionFinalizeQuery,
  input: FinalizePushTerminalTransitionInput,
): Promise<PushTerminalTransition> {
  const sessionStatus: AgentSessionStatus = input.outcome === "finished" ? "idle" : "error";
  const taskStatus = agentSessionStatusToTaskStatus(sessionStatus);
  const result = await client.query<{
    task_id: string;
    task_updated: boolean;
    transition_seq: string | bigint;
    settlement_activity_at: Date | string;
  }>(
    `WITH sess AS (
           UPDATE agent_sessions
              SET status = $3,
                  push_terminal_transition_seq = push_terminal_transition_seq + 1,
                  provider_observed_at = CASE
                    WHEN $5::boolean THEN now()
                    ELSE provider_observed_at
                  END,
                  provider_operational_failure_kind = CASE
                    WHEN $5::boolean THEN $6::text
                    ELSE provider_operational_failure_kind
                  END,
                  last_message_at = COALESCE($7::timestamptz, last_message_at),
                  updated_at = now()
            WHERE id = $1
              AND task_id = $2
              AND status IN ('queued', 'running')
            RETURNING task_id,
                      push_terminal_transition_seq,
                      date_trunc('milliseconds', updated_at) AS settlement_activity_at
         ),
         task AS (
           UPDATE tasks
              SET status = ${sessionTaskStatusValueSql("$4::text")},
                  updated_at = now()
            WHERE id = (SELECT task_id FROM sess)
              AND status <> $4
              AND ${sessionTaskStatusWriteGuardSql("$4::text")}
            RETURNING id
         )
         SELECT task_id, push_terminal_transition_seq AS transition_seq, settlement_activity_at,
                EXISTS(SELECT 1 FROM task) AS task_updated
           FROM sess`,
    [
      input.sessionId,
      input.taskId,
      sessionStatus,
      taskStatus,
      input.providerObservation !== undefined,
      input.providerObservation?.failureKind ?? null,
      input.lastMessageAt ?? null,
    ],
  );
  const row = result.rows[0];
  if (!row) return { flipped: false };
  if (row.task_updated) await syncLegacyTaskWorkItem(client, row.task_id, null, { settled: true });
  const sequence = BigInt(row.transition_seq);
  const settlementActivityAt = new Date(row.settlement_activity_at);
  if (!Number.isFinite(settlementActivityAt.getTime())) {
    throw new Error("Terminal transition returned an invalid settlement activity timestamp");
  }
  return {
    flipped: true,
    taskId: row.task_id,
    sessionId: input.sessionId,
    outcome: input.outcome,
    sequence,
    transitionKey: derivePushTerminalTransitionKey(input.sessionId, sequence, input.outcome),
    settlementActivityAt,
  };
}

export async function finalizePushTerminalTransition(
  pool: PgPool,
  input: FinalizePushTerminalTransitionInput,
): Promise<PushTerminalTransition> {
  try {
    const transition = await withDbRetry(() => finalizePushTerminalTransitionInTransaction(pool, input));
    if (transition.flipped) await catchUpChatActivity(pool, input.taskId);
    return transition;
  } catch (err) {
    throw new DatabaseError(
      `Failed to finalize push terminal transition for agent_session ${input.sessionId} with task ${input.taskId}`,
      err instanceof Error ? err : undefined,
    );
  }
}
