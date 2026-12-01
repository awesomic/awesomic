/** Atomic terminal transcript allocation and session/task settlement. */
import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import {
  type AgentSessionClaimFence,
  catchUpChatActivity,
  claimNonceFromOptions,
  finalizePushTerminalTransitionInTransaction,
  finalizeSessionAndTaskInTransaction,
  type ProviderHealthObservation,
  type PushTerminalOutcome,
  type PushTerminalTransition,
} from "@/agent/session-finalize.ts";
import { type AgentMessageRow, rowToEnvelope } from "@/agent/session-message-row.ts";
import { serializeJsonbContent } from "@/agent/transcript-media.ts";
import { answerOwningUserTurnIdSql, ownPendingQuestionForTurnSql } from "@/agent/user-turn-message-types.ts";
import { withDbRetry } from "@/db/db-retry.ts";
import type { PgPool } from "@/db/pool.ts";
import { DatabaseError, NotFoundError } from "@/shared/index.ts";
import type { AgentEventEnvelope, AgentSessionStatus } from "@/shared/types/events.ts";

export const AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION = "studio_turn_claim_message_id";

export type TerminalMessageInput = Omit<AgentEventEnvelope, "id" | "seq"> & { idempotencyKey: string };
export interface TerminalMessagePersistence {
  envelope: AgentEventEnvelope;
  inserted: boolean;
}

export interface TerminalBundleSettlementInput {
  sessionId: string;
  taskId: string;
  turnId: string;
  status: AgentSessionStatus;
  messages: readonly TerminalMessageInput[];
  pushOutcome?: PushTerminalOutcome | null;
  providerObservation?: ProviderHealthObservation;
  /**
   * Runaway archival is decided before turn claim and therefore settles an idle session. `false`
   * also lifts the current-user-turn ownership check: the archive ends the session on its own
   * counters, and the delivery that observed the cap may be a queued follow-up or project-chat
   * post whose user row is written only when its turn starts — a turn the guard never starts.
   * Such a settlement must carry the `claimFence` it observed, so a newer claim still wins.
   */
  onlyIfInFlight?: boolean;
  /** A live provider attempt moves the counter in the same transaction as its evidence row. */
  turnOutcome?: { failed: boolean };
  /** Lifecycle for a live provider turn that may have committed a question before unwinding. */
  questionWaitLifecycle?: TerminalMessageInput;
  /**
   * Settle only while the session still holds this claim, in one of its statuses. A worker whose
   * turn start lost the race passes the claim it picked up, so a turn that a Stop already settled
   * or a new message re-claimed receives neither its rows nor its status.
   */
  claimFence?: AgentSessionClaimFence;
}

export type TerminalBundleSettlementReceipt =
  | {
      durable: true;
      ownsTerminalSettlement: boolean;
      effectiveTerminalStatus: AgentSessionStatus | null;
      messages: readonly TerminalMessagePersistence[];
      pushTransition: PushTerminalTransition;
      turnOutcomeRecorded: boolean;
    }
  | {
      durable: false;
      ownsTerminalSettlement: false;
      effectiveTerminalStatus: null;
      messages: readonly [];
      pushTransition: { flipped: false };
      turnOutcomeRecorded: false;
    };

/** A delayed terminal delivery no longer owns the session's latest user turn. */
class StaleTerminalTurnError extends Error {
  constructor() {
    super("Terminal settlement belongs to an older user turn");
    this.name = "StaleTerminalTurnError";
  }
}

export function providerOptionString(raw: unknown, key: string): string | null {
  const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  if (!parsed || typeof parsed !== "object") return null;
  const value = (parsed as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

function terminalMessageId(turnId: string, idempotencyKey: string): string {
  const bytes = createHash("sha256")
    .update("awesomic:terminal-message:v1\0")
    .update(turnId)
    .update("\0")
    .update(idempotencyKey)
    .digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const TERMINAL_SEQUENCE_ALLOCATION_ATTEMPTS = 3;

/** Transaction-scoped terminal tail allocation; callers own BEGIN/COMMIT. */
export async function appendTerminalMessagesInTransaction(
  client: Pick<PoolClient, "query">,
  turnId: string,
  messages: readonly TerminalMessageInput[],
  opts: { requireCurrentUserTurn?: boolean } = {},
): Promise<readonly TerminalMessagePersistence[]> {
  if (messages.length === 0) return [];
  const sessionId = messages[0]?.session_id;
  const locked = await client.query<{ id: string; status: AgentSessionStatus; provider_options: unknown }>(
    `SELECT id, status, provider_options FROM agent_sessions WHERE id = $1 FOR UPDATE`,
    [sessionId],
  );
  if (!locked.rows[0]) throw new NotFoundError("Agent session", sessionId ?? "unknown");
  let staleTurn = false;
  if (opts.requireCurrentUserTurn) {
    const ownership = await client.query<{ latest_user_id: string | null; root_user_id: string | null }>(
      `SELECT (
         SELECT id FROM agent_messages
          WHERE session_id = $1 AND role = 'user' AND message_type = 'message'
          ORDER BY seq DESC LIMIT 1
       ) AS latest_user_id, ${answerOwningUserTurnIdSql({ sessionExpression: "$1", answerIdTextExpression: "$2::text", requireSameAuthor: false })} AS root_user_id`,
      [sessionId, turnId],
    );
    // A restarted question answer owns a distinct delivery identity, but belongs
    // to the ordinary user turn that asked it. Resolving through the question
    // also prevents a late answer from adopting a newer user prompt.
    const owningTurnId = ownership.rows[0]?.root_user_id ?? turnId;
    const latestUserId = ownership.rows[0]?.latest_user_id;
    const claimedTurnId = providerOptionString(
      locked.rows[0]?.provider_options,
      AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION,
    );
    staleTurn = Boolean(
      (claimedTurnId && claimedTurnId !== owningTurnId) || (latestUserId && latestUserId !== owningTurnId),
    );
    if (staleTurn) throw new StaleTerminalTurnError();
  }
  const persisted: TerminalMessagePersistence[] = [];
  for (const message of messages) {
    if (message.session_id !== sessionId) throw new Error("One terminal message group cannot span sessions");
    const id = terminalMessageId(turnId, message.idempotencyKey);
    const existing = await client.query<AgentMessageRow>(
      `SELECT id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at,
              role = $2 AND message_type = $3
                AND CASE WHEN message_type = 'lifecycle'
                         THEN content - 'timing' = $4::jsonb - 'timing'
                         ELSE content = $4::jsonb END
                AND parent_id IS NOT DISTINCT FROM (SELECT id FROM agent_messages WHERE id = $5::uuid)
                AND subagent_id IS NOT DISTINCT FROM $6::text AS terminal_equivalent
         FROM agent_messages
        WHERE id = $1`,
      [
        id,
        message.role,
        message.message_type,
        serializeJsonbContent(message.content),
        message.parent_id,
        message.subagent_id,
      ],
    );
    if (existing.rows[0]) {
      const envelope = rowToEnvelope(existing.rows[0]);
      if (envelope.session_id !== message.session_id || existing.rows[0].terminal_equivalent !== true) {
        throw new DatabaseError(`Terminal message identity ${id} was reused with different content`);
      }
      persisted.push({ envelope, inserted: false });
      continue;
    }
    let insertedRow: AgentMessageRow | undefined;
    for (let attempt = 1; attempt <= TERMINAL_SEQUENCE_ALLOCATION_ATTEMPTS; attempt += 1) {
      const inserted = await client.query<AgentMessageRow>(
        `INSERT INTO agent_messages (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
         SELECT $1, $2, COALESCE(MAX(seq), 0) + 1, $3, $4, $5::jsonb,
                (SELECT id FROM agent_messages WHERE id = $6::uuid), $7, $8
           FROM agent_messages
          WHERE session_id = $2
         ON CONFLICT DO NOTHING
         RETURNING id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at`,
        [
          id,
          message.session_id,
          message.role,
          message.message_type,
          serializeJsonbContent(message.content),
          message.parent_id,
          message.subagent_id,
          message.created_at,
        ],
      );
      insertedRow = inserted.rows[0];
      if (insertedRow) break;
    }
    if (!insertedRow) throw new DatabaseError(`Failed to allocate terminal message sequence for turn ${turnId}`);
    persisted.push({ envelope: rowToEnvelope(insertedRow), inserted: true });
  }
  const newest = persisted.at(-1)?.envelope;
  if (newest && persisted.some((result) => result.inserted)) {
    await client.query(
      `UPDATE agent_sessions
          SET last_message_at = GREATEST(COALESCE(last_message_at, $2::timestamptz), $2::timestamptz),
              updated_at = now()
        WHERE id = $1`,
      [newest.session_id, newest.created_at],
    );
  }
  return persisted;
}

async function recordTurnOutcomeInTransaction(
  client: Pick<PoolClient, "query">,
  sessionId: string,
  outcome: { failed: boolean },
): Promise<void> {
  const updated = await client.query<{ id: string }>(
    `UPDATE agent_sessions
        SET turn_count = turn_count + 1,
            failure_count = CASE WHEN $2 THEN failure_count + 1 ELSE 0 END,
            updated_at = now()
      WHERE id = $1
    RETURNING id`,
    [sessionId, outcome.failed],
  );
  if (!updated.rows[0]) throw new NotFoundError("Agent session", sessionId);
}

/** Every status that ends a turn; `queued` and `running` are the in-flight rest. */
const TERMINAL_SESSION_STATUSES: readonly AgentSessionStatus[] = [
  "idle",
  "awaiting_user",
  "interrupted",
  "error",
  "archived",
];

/**
 * Whether a lifecycle row with a terminal status already follows this turn's own message,
 * other than the rows the current transaction just inserted.
 */
async function turnHasTerminalLifecycle(
  client: Pick<PoolClient, "query">,
  sessionId: string,
  turnId: string,
  justWritten: readonly TerminalMessagePersistence[],
): Promise<boolean> {
  const found = await client.query(
    `SELECT 1 FROM agent_messages
      WHERE session_id = $1
        AND message_type = 'lifecycle'
        AND content->>'status' = ANY($3::text[])
        AND seq > COALESCE((SELECT seq FROM agent_messages WHERE session_id = $1 AND id::text = $2), 0)
        AND id <> ALL($4::uuid[])
      LIMIT 1`,
    [
      sessionId,
      turnId,
      TERMINAL_SESSION_STATUSES,
      justWritten.filter((message) => message.inserted).map((message) => message.envelope.id),
    ],
  );
  return found.rows.length > 0;
}

async function settleTerminalBundleInTransaction(
  client: PoolClient,
  input: TerminalBundleSettlementInput,
): Promise<TerminalBundleSettlementReceipt> {
  // Claims and Stop take the task lock first. Use the same order so settlement
  // cannot deadlock a concurrent Stop while each waits for the other's row.
  const task = await client.query<{ id: string }>(`SELECT id FROM tasks WHERE id = $1 FOR UPDATE`, [input.taskId]);
  if (!task.rows[0]) throw new NotFoundError("Task", input.taskId);
  const locked = await client.query<{ status: AgentSessionStatus; provider_options: unknown }>(
    `SELECT status, provider_options FROM agent_sessions WHERE id = $1 AND task_id = $2 FOR UPDATE`,
    [input.sessionId, input.taskId],
  );
  const lockedSession = locked.rows[0];
  if (!lockedSession) throw new NotFoundError("Agent session", input.sessionId);
  if (input.claimFence) {
    if (
      !input.claimFence.statuses.includes(lockedSession.status) ||
      claimNonceFromOptions(lockedSession.provider_options) !== input.claimFence.claimNonce
    ) {
      // The claim this worker picked up is no longer the session's: nothing here is its to settle.
      return {
        durable: true,
        ownsTerminalSettlement: false,
        effectiveTerminalStatus: null,
        messages: [],
        pushTransition: { flipped: false },
        turnOutcomeRecorded: false,
      };
    }
  }
  let effectiveInput = input;
  let questionWaitOwnsSettlement = false;
  let ownQuestionAllowsTerminalSettlement = false;
  const questionWaitLifecycle = input.questionWaitLifecycle;
  const mayOwnQuestionSettlement =
    questionWaitLifecycle !== undefined &&
    (input.status === "idle" || input.status === "interrupted" || input.status === "error");
  if (mayOwnQuestionSettlement) {
    const questionState = await client.query<{
      status: "pending" | "answered";
      answer_durable: boolean;
    }>(
      `SELECT question.status,
              answer.id IS NOT NULL AND answer.seq > asked.seq AS answer_durable
         FROM pending_agent_questions question
         JOIN agent_messages asked
           ON asked.id = question.asked_message_id
          AND asked.session_id = question.session_id
         JOIN agent_messages turn
           ON turn.id::text = $2
          AND turn.session_id = question.session_id
         LEFT JOIN agent_messages answer
           ON answer.id = question.answered_message_id
          AND answer.session_id = question.session_id
          AND answer.role = 'user'
          AND answer.message_type = 'agent_answer'
        WHERE question.session_id = $1
          AND asked.seq > turn.seq
          AND ${ownPendingQuestionForTurnSql({
            sessionExpression: "question.session_id",
            turnExpression: "turn.seq",
            questionStatus: "any",
          })}
        ORDER BY asked.seq DESC
        LIMIT 1`,
      [input.sessionId, input.turnId],
    );
    const state = questionState.rows[0];
    if (lockedSession.status === "queued" && state?.status === "answered" && state.answer_durable) {
      // The answer route only writes queued after durable queue acceptance. The
      // old asking turn no longer owns status or transcript settlement.
      return {
        durable: true,
        ownsTerminalSettlement: false,
        effectiveTerminalStatus: null,
        messages: [],
        pushTransition: { flipped: false },
        turnOutcomeRecorded: false,
      };
    }
    if (lockedSession.status === "awaiting_user" && state?.status === "pending") {
      if (input.status === "idle") {
        questionWaitOwnsSettlement = true;
        effectiveInput = {
          ...input,
          status: "awaiting_user",
          pushOutcome: null,
          messages: [questionWaitLifecycle],
        };
      } else {
        // A question commits awaiting_user before its owning provider turn unwinds. That
        // turn must still be able to record an interruption or failure atomically; no
        // other awaiting session is admitted because pending_from_turn proves ownership.
        ownQuestionAllowsTerminalSettlement = true;
        effectiveInput = { ...input, pushOutcome: null };
      }
    }
  }
  let messages: readonly TerminalMessagePersistence[];
  try {
    messages = await appendTerminalMessagesInTransaction(client, effectiveInput.turnId, effectiveInput.messages, {
      requireCurrentUserTurn: effectiveInput.onlyIfInFlight !== false,
    });
  } catch (error) {
    if (error instanceof StaleTerminalTurnError) {
      return {
        durable: true,
        ownsTerminalSettlement: false,
        effectiveTerminalStatus: null,
        messages: [],
        pushTransition: { flipped: false },
        turnOutcomeRecorded: false,
      };
    }
    throw error;
  }
  const exactReplay =
    messages.length === effectiveInput.messages.length && messages.every((message) => !message.inserted);
  const claimRow = lockedSession;
  // appendTerminalMessagesInTransaction already proved current root ownership
  // while holding the session lock, including question-answer resumes.
  const exactReplayCanFinalize =
    effectiveInput.onlyIfInFlight === false || claimRow.status === "queued" || claimRow.status === "running";
  if (exactReplay && !exactReplayCanFinalize) {
    return {
      durable: true,
      ownsTerminalSettlement: false,
      effectiveTerminalStatus: effectiveInput.status,
      messages,
      pushTransition: { flipped: false },
      turnOutcomeRecorded: false,
    };
  }
  let flipped: boolean;
  let pushTransition: PushTerminalTransition = { flipped: false };
  if (questionWaitOwnsSettlement) {
    // createQuestion already committed awaiting_user and the task projection in
    // the same transaction as the question. This transaction owns the turn's
    // terminal row and outcome without rewriting that authoritative status.
    flipped = true;
  } else if (claimRow.status === "interrupted" && effectiveInput.status === "interrupted") {
    // Stop eagerly commits interrupted before the provider unwinds. Preserve
    // its lifecycle/status, but still save the worker's final evidence and
    // outcome atomically. An exact replay already returned above.
    const owner = await client.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [
      input.sessionId,
    ]);
    flipped = owner.rows[0]?.task_id === input.taskId;
  } else if (effectiveInput.pushOutcome) {
    pushTransition = await finalizePushTerminalTransitionInTransaction(client, {
      sessionId: effectiveInput.sessionId,
      taskId: effectiveInput.taskId,
      outcome: effectiveInput.pushOutcome,
      providerObservation: effectiveInput.providerObservation,
    });
    flipped = pushTransition.flipped;
  } else {
    const statusTransition = await finalizeSessionAndTaskInTransaction(client, {
      sessionId: input.sessionId,
      taskId: input.taskId,
      status: effectiveInput.status,
      onlyIfInFlight: ownQuestionAllowsTerminalSettlement ? false : effectiveInput.onlyIfInFlight !== false,
      providerObservation: effectiveInput.providerObservation,
    });
    flipped = statusTransition.flipped;
  }
  if (!flipped) {
    const authoritative = await client.query<{ status: AgentSessionStatus; task_id: string }>(
      `SELECT status, task_id
         FROM agent_sessions
        WHERE id = $1`,
      [input.sessionId],
    );
    const row = authoritative.rows[0];
    if (row?.task_id !== input.taskId || !TERMINAL_SESSION_STATUSES.includes(row.status)) {
      return {
        durable: false,
        ownsTerminalSettlement: false,
        effectiveTerminalStatus: null,
        messages: [],
        pushTransition: { flipped: false },
        turnOutcomeRecorded: false,
      };
    }
    // Another owner ended the session, but a status alone does not settle the turn: its
    // lifecycle row must explain it. When the status landed without one, keep this bundle's
    // rows (the status already says what they say); never write one that contradicts it.
    const explainsUnexplainedStatus =
      row.status === effectiveInput.status &&
      messages.some((message) => message.inserted) &&
      !(await turnHasTerminalLifecycle(client, input.sessionId, input.turnId, messages));
    return {
      durable: true,
      ownsTerminalSettlement: false,
      effectiveTerminalStatus: explainsUnexplainedStatus ? row.status : null,
      messages: explainsUnexplainedStatus ? messages : [],
      pushTransition: { flipped: false },
      turnOutcomeRecorded: false,
    };
  }
  if (effectiveInput.turnOutcome) {
    await recordTurnOutcomeInTransaction(client, effectiveInput.sessionId, effectiveInput.turnOutcome);
  }
  return {
    durable: true,
    ownsTerminalSettlement: true,
    effectiveTerminalStatus: effectiveInput.status,
    messages,
    pushTransition,
    turnOutcomeRecorded: effectiveInput.turnOutcome !== undefined,
  };
}

export function createTerminalSessionStore(pool: PgPool): {
  appendTerminalMessages(
    turnId: string,
    messages: readonly TerminalMessageInput[],
  ): Promise<readonly TerminalMessagePersistence[]>;
  settleTerminalBundle(input: TerminalBundleSettlementInput): Promise<TerminalBundleSettlementReceipt>;
} {
  return {
    async appendTerminalMessages(turnId, messages) {
      if (messages.length === 0) return [];
      const duplicateKey = messages.find(
        (message, index) =>
          messages.findIndex((candidate) => candidate.idempotencyKey === message.idempotencyKey) !== index,
      );
      if (duplicateKey) throw new Error(`Duplicate terminal idempotency key: ${duplicateKey.idempotencyKey}`);
      try {
        return await withDbRetry(async () => {
          const client = await pool.connect();
          let committed = false;
          try {
            await client.query("BEGIN");
            const result = await appendTerminalMessagesInTransaction(client, turnId, messages);
            await client.query("COMMIT");
            committed = true;
            return result;
          } catch (error) {
            if (!committed) await client.query("ROLLBACK").catch(() => undefined);
            throw error;
          } finally {
            client.release();
          }
        });
      } catch (err: unknown) {
        if (err instanceof DatabaseError || err instanceof NotFoundError) throw err;
        throw new DatabaseError(
          `Failed to persist terminal messages for turn ${turnId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async settleTerminalBundle(input) {
      if (input.messages.length === 0) throw new Error("Terminal settlement requires a transcript bundle");
      if (input.onlyIfInFlight === false && !input.claimFence) {
        throw new Error("A settlement that skips turn ownership must be fenced on the claim it observed");
      }
      if (input.messages.some((message) => message.session_id !== input.sessionId)) {
        throw new Error("Terminal settlement messages must belong to the settled session");
      }
      const duplicateKey = input.messages.find(
        (message, index) =>
          input.messages.findIndex((candidate) => candidate.idempotencyKey === message.idempotencyKey) !== index,
      );
      if (duplicateKey) throw new Error(`Duplicate terminal idempotency key: ${duplicateKey.idempotencyKey}`);
      try {
        const settled = await withDbRetry(async () => {
          const client = await pool.connect();
          let transactionClosed = false;
          try {
            await client.query("BEGIN");
            const receipt = await settleTerminalBundleInTransaction(client, input);
            // A non-owner commits only rows that explain a status another owner left unexplained.
            if (!receipt.durable || !(receipt.ownsTerminalSettlement || receipt.messages.some((m) => m.inserted))) {
              await client.query("ROLLBACK");
              transactionClosed = true;
              return receipt;
            }
            await client.query("COMMIT");
            transactionClosed = true;
            return receipt;
          } catch (error) {
            if (!transactionClosed) await client.query("ROLLBACK").catch(() => undefined);
            throw error;
          } finally {
            client.release();
          }
        });
        // The transaction held the chat row, so its own session writes already
        // moved the chat; this closes any bump skipped earlier in the turn.
        await catchUpChatActivity(pool, input.taskId);
        return settled;
      } catch (err: unknown) {
        if (err instanceof DatabaseError || err instanceof NotFoundError) throw err;
        throw new DatabaseError(
          `Failed to settle terminal bundle for agent_session ${input.sessionId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },
  };
}
