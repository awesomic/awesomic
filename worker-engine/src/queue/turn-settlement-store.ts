/**
 * Durable post-provider settlement truth for one turn.
 *
 * NOTE ON NAMING — not the same concern as `agent/turn-settlement.ts`, which
 * classifies a turn's product OUTCOME. This owns the durable second STAGE of a
 * turn: whether the workspace and chat context still owe saving. Do not merge
 * the two.
 *
 * Provider work and settlement are two separate durable stages. Once the
 * assistant reply is persisted, the turn owes settlement — pulling workspace
 * state and private chat context, applying canonical storage changes, and
 * settling task/session status. A worker that dies in that window must resume
 * settlement ONLY; the provider has already run and already billed.
 *
 * The claim is deliberately a compare-and-set on a single row rather than a
 * lock: a redelivery either wins the pending row and resumes, or observes that
 * the turn is already terminal and acks.
 */

import {
  buildTurnSettlementPublicReceipt,
  parseTurnSettlementPublicReceipt,
  serializeTurnSettlementPublicReceipt,
  type TurnSettlementPublicReceipt,
} from "@/agent/turn-settlement-notice.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import {
  mergeWorkspaceSettlementReceiptProgress,
  parseWorkspaceSettlementReceipt,
  serializeWorkspaceSettlementReceipt,
  type WorkspaceSettlementReceipt,
} from "@/agent/workspace-settlement-receipt.ts";
import type { PgPool } from "@/db/pool.ts";

/**
 * The transaction-scoped half of the pool. Narrowed to `query` on purpose: this
 * module must be handed the caller's OPEN transaction, and must not be able to
 * open, commit, or release one of its own.
 */
export interface TurnSettlementTransaction {
  query: PgPool["query"];
}

export const TURN_SETTLEMENT_STATES = [
  /** The reply is durable and settlement is owed. */
  "settlement_pending",
  /** Settlement completed; the workspace and status are canonical. */
  "settled",
  /** Settlement will not complete; the reply stays visible and is marked. */
  "settlement_failed",
  /**
   * The session was archived out from under the turn.
   *
   * Written by the database rather than from here, and deliberately so:
   * archiving a session is not one code path. The runaway-turn guard, provider
   * replacement, the session failure limit, deferred-compaction expiry, and
   * project workspace rollout all reach `archived`, the last of them as one
   * bulk statement across a whole project. Migration 224 therefore hangs
   * `trg_agent_sessions_archive_turn_settlements` on `agent_sessions`: it runs
   * inside whichever transaction archived the session, so a pending settlement
   * cannot outlive its session along any path — including one added after this
   * comment was written.
   */
  "archived",
] as const;
export type TurnSettlementState = (typeof TURN_SETTLEMENT_STATES)[number];
export type TurnSettlementTerminalState = Exclude<TurnSettlementState, "settlement_pending">;

export const TURN_SETTLEMENT_TERMINAL_STATES: readonly TurnSettlementState[] = [
  "settled",
  "settlement_failed",
  "archived",
];

export type FinishTurnSettlementResult =
  /** This call moved the row from pending to the requested terminal state. */
  | { outcome: "transitioned"; state: TurnSettlementTerminalState }
  /** A previous owner already wrote terminal truth; terminal rows never reopen. */
  | { outcome: "already_terminal"; state: TurnSettlementTerminalState }
  /** The row exists, but another owner currently prevents this call from proving a terminal state. */
  | { outcome: "still_pending" }
  /** The turn has no settlement row, so ACK safety cannot be inferred from this store. */
  | { outcome: "missing" };

export type AckUnsafeTurnSettlementResult = Extract<
  FinishTurnSettlementResult,
  { outcome: "still_pending" | "missing" }
>;

/** A queue delivery must not ACK when its required terminal settlement lacks durable proof. */
export class TurnSettlementAckUnsafeError extends Error {
  readonly code = "TURN_SETTLEMENT_ACK_UNSAFE";

  constructor(
    readonly result: AckUnsafeTurnSettlementResult,
    readonly identity: { sessionId: string; turnId: string },
  ) {
    super(`Turn settlement is not durably terminal: ${result.outcome}`);
    this.name = "TurnSettlementAckUnsafeError";
  }
}

/**
 * Every settlement resume counts, whatever the receipt says, so a deterministic
 * failure (a VM that will not come back, a Drive that is not bootstrapped)
 * terminalizes instead of looping. With the backoff in
 * `settlementResumeRetryDelayMs` this budget spans a couple of hours. The
 * table's CHECK (0..1000) is only a storage bound above it.
 */
export const MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS = 20;

const FIRST_SETTLEMENT_RESUME_RETRY_DELAY_MS = 5_000;
const MAX_SETTLEMENT_RESUME_RETRY_DELAY_MS = 10 * 60_000;

/** Exponential requeue delay after the Nth counted resume attempt: 5s, 10s, 20s ... capped at 10 min. */
export function settlementResumeRetryDelayMs(resumeAttempts: number): number {
  const attempt = Number.isSafeInteger(resumeAttempts) && resumeAttempts > 0 ? resumeAttempts : 1;
  return Math.min(
    FIRST_SETTLEMENT_RESUME_RETRY_DELAY_MS * 2 ** Math.min(attempt - 1, 30),
    MAX_SETTLEMENT_RESUME_RETRY_DELAY_MS,
  );
}

export interface TurnSettlement {
  state: TurnSettlementState;
  /** Assistant reply when present; otherwise the immutable user turn anchors a non-visible settlement. */
  replyMessageId: string;
  resumeAttempts: number;
  receipt?: WorkspaceSettlementReceipt;
}

/** A present but invalid settlement row must never fall through to provider admission. */
export class InvalidTurnSettlementRowError extends Error {
  readonly code = "TURN_SETTLEMENT_ROW_INVALID";

  constructor(readonly identity: { sessionId: string; turnId: string }) {
    super("Turn settlement row is malformed");
    this.name = "InvalidTurnSettlementRowError";
  }
}

interface SettlementRow {
  state: string;
  reply_message_id: string;
  resume_attempts: string | number;
  receipt?: unknown;
  public_receipt?: unknown;
}

/**
 * Validate the row, not just its presence. A settlement claim decides whether a
 * turn skips provider work entirely, so a row that does not carry a known state
 * AND a bound reply must never be read as one.
 */
function toSettlement(row: SettlementRow | undefined): TurnSettlement | null {
  if (!row) return null;
  if (!TURN_SETTLEMENT_STATES.includes(row.state as TurnSettlementState)) return null;
  if (typeof row.reply_message_id !== "string" || row.reply_message_id.length === 0) return null;
  const attempts = typeof row.resume_attempts === "number" ? row.resume_attempts : Number(row.resume_attempts);
  const receipt = row.receipt == null ? null : parseWorkspaceSettlementReceipt(row.receipt);
  if (row.receipt != null && !receipt) return null;
  return {
    state: row.state as TurnSettlementState,
    replyMessageId: row.reply_message_id,
    resumeAttempts: Number.isSafeInteger(attempts) ? attempts : 0,
    ...(receipt ? { receipt } : {}),
  };
}

/**
 * Mark the turn as owing settlement, binding it to the turn's own assistant
 * reply when present and otherwise to the immutable user-turn row.
 *
 * The reply is resolved inside the statement, by immutable id and sequence —
 * never by matching text or timestamps, so two identical submissions can never
 * collapse into one settlement. The search is bounded to the turn's own span:
 * it starts after this turn and stops at the next one, so the reply it binds is
 * always one THIS turn produced, no matter how late the mark runs. That bound
 * is what makes the guarantee hold under redelivery, where a newer turn of the
 * same session may already have replied — and it is load-bearing, because
 * `reply_message_id` carries no uniqueness constraint and the transcript join
 * (`agent/task-conversation-query.ts`) takes whichever row it finds.
 *
 * A completed zero-text turn, or a failed turn with a durable file effect, still
 * owes workspace settlement. Its user row is a safe non-visible anchor: legacy
 * workers continue to see a non-null UUID and skip provider replay, while the
 * conversation projection only joins settlement notices to assistant rows.
 *
 * This generic lookup does not itself close the opposite gap — it never tries to
 * infer completion from a reply. The production completion path calls it inside
 * the same transaction that persists the final assistant messages
 * (`turn-provider-completion.ts`), which makes the reply and receipt one
 * durable fact. Callers that persist a reply independently must not claim that
 * stronger recovery invariant.
 *
 * The turn row is either user-turn type: a queued question answer is its own
 * turn keyed by its `agent_answer` row. The next-turn bound stays `message`-only:
 * the host-SDK lane appends a live answer row inside the asking turn, which
 * keeps replying after it, so an answer row must not end that turn's span.
 *
 * Accepts any open transaction, so a caller already holding one can make the
 * mark part of it.
 *
 * @returns whether the turn now owes settlement.
 */
export async function markTurnSettlementPending(
  client: TurnSettlementTransaction,
  input: { sessionId: string; turnId: string },
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO agent_turn_settlements (session_id, turn_id, state, reply_message_id)
     SELECT $1::uuid, $2::uuid, 'settlement_pending',
            COALESCE((
              SELECT reply.id
                FROM agent_messages AS reply
               WHERE reply.session_id = turn.session_id
                 AND reply.seq > turn.seq
                 AND reply.role = 'assistant'
                 AND reply.message_type = 'message'
                 AND reply.subagent_id IS NULL
                 -- A sub-agent's answer posted into the chat is never the turn's own reply.
                 AND NOT (reply.content ? 'runAgentReply')
                 AND NOT EXISTS (
                       SELECT 1
                         FROM agent_messages AS next_turn
                        WHERE next_turn.session_id = turn.session_id
                          AND next_turn.role = 'user'
                          AND next_turn.message_type = 'message'
                          AND next_turn.seq > turn.seq
                          AND next_turn.seq < reply.seq
                     )
               ORDER BY reply.seq DESC
               LIMIT 1
            ), turn.id)
       FROM agent_messages AS turn
      WHERE turn.id = $2::uuid
        AND turn.session_id = $1::uuid
        AND turn.role = 'user'
        AND turn.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
        AND turn.subagent_id IS NULL
      LIMIT 1
     ON CONFLICT (session_id, turn_id) DO NOTHING`,
    [input.sessionId, input.turnId],
  );
  if ((inserted.rowCount ?? 0) === 1) return true;
  // A repeat mark for the same turn is success, not failure: the first one
  // already bound its reply and must never rebind to a different message.
  const existing = await client.query(`SELECT 1 FROM agent_turn_settlements WHERE session_id = $1 AND turn_id = $2`, [
    input.sessionId,
    input.turnId,
  ]);
  return existing.rows.length === 1;
}

/** Read the turn's settlement truth, or null when the turn never reached it. */
export async function loadTurnSettlement(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<TurnSettlement | null> {
  const result = await pool.query<SettlementRow>(
    `SELECT state, reply_message_id, resume_attempts, receipt
       FROM agent_turn_settlements
      WHERE session_id = $1
        AND turn_id = $2`,
    [input.sessionId, input.turnId],
  );
  const row = result.rows[0];
  if (!row) return null;
  const settlement = toSettlement(row);
  if (!settlement) throw new InvalidTurnSettlementRowError(input);
  return settlement;
}

export type TurnSettlementResumeClaim =
  /** This worker owns the resume; settlement is owed and only settlement. */
  | {
      claim: "resume_settlement";
      replyMessageId: string;
      resumeAttempts: number;
      receipt?: WorkspaceSettlementReceipt;
    }
  /** The turn never reached settlement — ordinary provider path applies. */
  | { claim: "not_settling" }
  /** Already terminal; a redelivery has nothing to do but ack. */
  | { claim: "already_terminal"; state: TurnSettlementState }
  /** Bounded resume budget exhausted; do not loop. */
  | { claim: "attempts_exhausted"; receipt?: WorkspaceSettlementReceipt };

/**
 * Decide what a redelivery of this turn is allowed to do, and count the attempt
 * atomically so two workers cannot both believe they own the resume.
 *
 * A `resume_settlement` claim carries NO provider authority. The caller must
 * route it to the settlement-only path; see
 * `queue/settlement-sandbox-checkout.ts`, which is structurally unable to mint
 * a proxy token or admit a provider request.
 */
export async function claimTurnSettlementResume(
  pool: PgPool,
  input: { sessionId: string; turnId: string },
): Promise<TurnSettlementResumeClaim> {
  const claimed = await pool.query<SettlementRow>(
    `UPDATE agent_turn_settlements
        SET resume_attempts = resume_attempts + 1,
            updated_at = NOW()
      WHERE session_id = $1
        AND turn_id = $2
        AND state = 'settlement_pending'
        AND resume_attempts < $3
      RETURNING state, reply_message_id, resume_attempts, receipt`,
    [input.sessionId, input.turnId, MAX_TURN_SETTLEMENT_RESUME_ATTEMPTS],
  );
  const claimedRow = claimed.rows[0];
  const settlement = toSettlement(claimedRow);
  if (claimedRow && !settlement) throw new InvalidTurnSettlementRowError(input);
  if (settlement && settlement.state === "settlement_pending") {
    return {
      claim: "resume_settlement",
      replyMessageId: settlement.replyMessageId,
      resumeAttempts: settlement.resumeAttempts,
      ...(settlement.receipt ? { receipt: settlement.receipt } : {}),
    };
  }

  const existing = await loadTurnSettlement(pool, input);
  if (!existing) return { claim: "not_settling" };
  if (existing.state === "settlement_pending") {
    return {
      claim: "attempts_exhausted",
      ...(existing.receipt ? { receipt: existing.receipt } : {}),
    };
  }
  return { claim: "already_terminal", state: existing.state };
}

/**
 * Persist one coherent snapshot at each named settlement boundary.
 *
 * A same-stage write may add facts observed later in that boundary. A failed
 * attempt may restart from an earlier stage during settlement-only recovery.
 * Ordinary progress cannot regress, and `complete` is immutable.
 */
export async function saveTurnSettlementReceipt(
  client: TurnSettlementTransaction,
  input: { sessionId: string; turnId: string; receipt: WorkspaceSettlementReceipt },
): Promise<WorkspaceSettlementReceipt | null> {
  const incoming = parseWorkspaceSettlementReceipt(serializeWorkspaceSettlementReceipt(input.receipt));
  if (!incoming) throw new Error("Invalid workspace settlement receipt");

  // Exact expected-value CAS keeps concurrent recovery workers from replacing
  // a richer same-stage snapshot. A loser reloads, non-loss merges, and retries.
  for (let attempt = 0; attempt < 8; attempt++) {
    const selected = await client.query<{ state: string; receipt: unknown; public_receipt: unknown }>(
      `SELECT state, receipt, public_receipt
         FROM agent_turn_settlements
        WHERE session_id = $1
          AND turn_id = $2`,
      [input.sessionId, input.turnId],
    );
    const row = selected.rows[0];
    if (!row) return null;
    if (!TURN_SETTLEMENT_STATES.includes(row.state as TurnSettlementState)) {
      throw new InvalidTurnSettlementRowError(input);
    }
    const current = row.receipt == null ? null : parseWorkspaceSettlementReceipt(row.receipt);
    if (row.receipt != null && !current) throw new InvalidTurnSettlementRowError(input);
    if (row.state !== "settlement_pending") return current;

    const candidate = current ? mergeWorkspaceSettlementReceiptProgress(current, incoming) : incoming;
    const candidatePublic = buildTurnSettlementPublicReceipt(candidate);
    const currentPublic = parseTurnSettlementPublicReceipt(row.public_receipt);
    if (
      current &&
      serializeWorkspaceSettlementReceipt(candidate) === serializeWorkspaceSettlementReceipt(current) &&
      publicReceiptsEqual(currentPublic, candidatePublic)
    ) {
      return current;
    }

    const updated = await client.query<{ receipt: unknown; public_receipt: unknown }>(
      `UPDATE agent_turn_settlements
          SET receipt = $3::jsonb,
              public_receipt = $5::jsonb,
              updated_at = NOW()
        WHERE session_id = $1
          AND turn_id = $2
          AND state = 'settlement_pending'
          AND receipt IS NOT DISTINCT FROM $4::jsonb
        RETURNING receipt, public_receipt`,
      [
        input.sessionId,
        input.turnId,
        serializeWorkspaceSettlementReceipt(candidate),
        row.receipt,
        serializeTurnSettlementPublicReceipt(candidatePublic),
      ],
    );
    if (updated.rows[0]) {
      const persisted = parseWorkspaceSettlementReceipt(updated.rows[0].receipt);
      const persistedPublic = parseTurnSettlementPublicReceipt(updated.rows[0].public_receipt);
      if (
        !persisted ||
        !persistedPublic ||
        !publicReceiptsEqual(persistedPublic, buildTurnSettlementPublicReceipt(persisted))
      ) {
        throw new InvalidTurnSettlementRowError(input);
      }
      return persisted;
    }
  }
  throw new Error("Workspace settlement receipt CAS did not converge");
}

function publicReceiptsEqual(left: TurnSettlementPublicReceipt | null, right: TurnSettlementPublicReceipt): boolean {
  return left !== null && serializeTurnSettlementPublicReceipt(left) === serializeTurnSettlementPublicReceipt(right);
}

/**
 * Move a pending settlement to its terminal state. Terminal states never
 * transition again, so a late redelivery cannot reopen a settled turn.
 */
export async function finishTurnSettlement(
  pool: PgPool,
  input: {
    sessionId: string;
    turnId: string;
    state: TurnSettlementTerminalState;
  },
): Promise<FinishTurnSettlementResult> {
  const result = await pool.query(
    `WITH candidate AS (
       SELECT session_id, turn_id
         FROM agent_turn_settlements
        WHERE session_id = $1
          AND turn_id = $2
          AND state = 'settlement_pending'
        FOR UPDATE SKIP LOCKED
     )
     UPDATE agent_turn_settlements AS settlement
        SET state = $3,
            updated_at = NOW()
       FROM candidate
      WHERE settlement.session_id = candidate.session_id
        AND settlement.turn_id = candidate.turn_id
        AND (
          $3 <> 'settled'
          OR (settlement.receipt IS NOT NULL AND settlement.receipt ->> 'stage' = 'complete')
        )`,
    [input.sessionId, input.turnId, input.state],
  );
  if ((result.rowCount ?? 0) === 1) return { outcome: "transitioned", state: input.state };

  const existing = await loadTurnSettlement(pool, input);
  if (!existing) return { outcome: "missing" };
  if (existing.state === "settlement_pending") return { outcome: "still_pending" };
  return { outcome: "already_terminal", state: existing.state };
}
