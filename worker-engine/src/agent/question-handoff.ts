import { randomUUID } from "node:crypto";
import type { PgPool } from "@/db/pool.ts";
import { DatabaseError } from "@/shared/index.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import type { ChatEventBus } from "./chat-event-bus.ts";
import { type LiveTurnWriters, reserveOnLiveTurn } from "./live-turn-relay.ts";
import { buildQueuedLifecycleEnvelope } from "./turn-start.ts";

export interface QuestionHandoffRow {
  id: string;
  session_id: string;
  task_id: string;
  tool_use_id: string | null;
  header: string;
  question: string;
  options: unknown;
  multi_select: boolean;
  allow_free_text: boolean;
  status: "pending" | "answered";
  selected_option_ids: string[] | null;
  free_text: string | null;
  asked_message_id: string | null;
  answered_message_id: string | null;
  resume_enqueued_at: Date | null;
  created_at: Date;
  answered_at: Date | null;
  question_seq: number;
  waiting_seq: number;
}

export interface CommitQuestionHandoffInput {
  id: string;
  sessionId: string;
  taskId: string;
  toolUseId: string | null;
  header: string;
  question: string;
  options: unknown;
  multiSelect: boolean;
  allowFreeText: boolean;
  questionEnvelope: Omit<AgentEventEnvelope, "seq"> & { seq?: number };
  waitingEnvelope: Omit<AgentEventEnvelope, "seq"> & { seq?: number };
}

/**
 * Store one question handoff as one database fact. The task row is locked first,
 * matching terminal settlement, then the session. Any message conflict aborts
 * the statement, so no question, status, or projection can survive alone.
 */
export async function commitQuestionHandoff(
  pool: PgPool,
  input: CommitQuestionHandoffInput,
): Promise<QuestionHandoffRow> {
  const result = await pool.query<QuestionHandoffRow>(
    `WITH locked_task AS MATERIALIZED (
       SELECT id FROM tasks WHERE id = $3 FOR UPDATE
     ), locked_session AS MATERIALIZED (
       SELECT id
         FROM agent_sessions
        WHERE id = $2 AND task_id = $3
          AND EXISTS (SELECT 1 FROM locked_task)
        FOR UPDATE
     ), next_message AS MATERIALIZED (
       SELECT COALESCE(MAX(seq), 0) + 1 AS seq
         FROM agent_messages
        WHERE session_id = $2
          AND EXISTS (SELECT 1 FROM locked_session)
     ), inserted_question AS (
       INSERT INTO pending_agent_questions (
         id, session_id, task_id, tool_use_id, header, question, options,
         multi_select, allow_free_text, asked_message_id
       )
       SELECT $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10
         FROM locked_session
       RETURNING id, session_id, task_id, tool_use_id, header, question, options,
         multi_select, allow_free_text, status, selected_option_ids, free_text,
         asked_message_id, answered_message_id, resume_enqueued_at, created_at, answered_at
     ), inserted_messages AS (
       INSERT INTO agent_messages
         (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
       SELECT $10::uuid, $2::uuid, COALESCE($11::bigint, next_message.seq), 'assistant', 'agent_question', $12::jsonb,
              NULL::uuid, NULL::text, $13::timestamptz
         FROM inserted_question, next_message
       UNION ALL
       SELECT $14::uuid, $2::uuid, COALESCE($15::bigint, next_message.seq + 1), 'system', 'lifecycle', $16::jsonb,
              NULL::uuid, NULL::text, $17::timestamptz
         FROM inserted_question, next_message
       RETURNING id, seq, message_type
     ), session_state AS (
       UPDATE agent_sessions
          SET status = 'awaiting_user',
              last_message_at = GREATEST(COALESCE(last_message_at, $17::timestamptz), $17::timestamptz),
              updated_at = now()
        WHERE id = $2 AND task_id = $3
          AND EXISTS (SELECT 1 FROM inserted_question)
          AND (SELECT COUNT(*) FROM inserted_messages) = 2
       RETURNING id
     ), task_state AS (
       UPDATE tasks
          SET status = 'running', updated_at = now()
        WHERE id = $3
          AND EXISTS (SELECT 1 FROM session_state)
       RETURNING id
     )
     SELECT question.id, question.session_id, question.task_id, question.tool_use_id,
            question.header, question.question, question.options, question.multi_select,
            question.allow_free_text, question.status, question.selected_option_ids,
            question.free_text, question.asked_message_id, question.answered_message_id,
            question.resume_enqueued_at, question.created_at, question.answered_at,
            MIN(messages.seq) FILTER (WHERE messages.message_type = 'agent_question')::int AS question_seq,
            MIN(messages.seq) FILTER (WHERE messages.message_type = 'lifecycle')::int AS waiting_seq
       FROM inserted_question question
       CROSS JOIN inserted_messages messages
      WHERE EXISTS (SELECT 1 FROM task_state)
      GROUP BY question.id, question.session_id, question.task_id, question.tool_use_id,
               question.header, question.question, question.options, question.multi_select,
               question.allow_free_text, question.status, question.selected_option_ids,
               question.free_text, question.asked_message_id, question.answered_message_id, question.resume_enqueued_at,
               question.created_at, question.answered_at`,
    [
      input.id,
      input.sessionId,
      input.taskId,
      input.toolUseId,
      input.header,
      input.question,
      JSON.stringify(input.options),
      input.multiSelect,
      input.allowFreeText,
      input.questionEnvelope.id,
      input.questionEnvelope.seq ?? null,
      JSON.stringify(input.questionEnvelope.content),
      input.questionEnvelope.created_at,
      input.waitingEnvelope.id,
      input.waitingEnvelope.seq ?? null,
      JSON.stringify(input.waitingEnvelope.content),
      input.waitingEnvelope.created_at,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new DatabaseError(`Question handoff did not own session ${input.sessionId}`);
  return row;
}

/**
 * Project an accepted queued answer without regressing a worker that already
 * promoted the session to running after queue acceptance.
 */
export async function markQuestionResumeQueued(
  pool: PgPool,
  sessionId: string,
  taskId: string,
  runtime?: LiveTurnWriters & { bus: ChatEventBus },
): Promise<AgentEventEnvelope | null> {
  const queuedMessageId = randomUUID();
  const queuedInput = {
    id: queuedMessageId,
    role: "system" as const,
    type: "lifecycle" as const,
    content: { type: "lifecycle" as const, status: "queued" as const },
  };
  const reservation = runtime ? await reserveOnLiveTurn(runtime, sessionId, [queuedInput]) : null;
  const reservedEnvelope = reservation?.envelopes[0] ?? null;
  const queuedCreatedAt = reservedEnvelope?.created_at ?? new Date();
  const result = await pool.query<{ session_exists: boolean; queued_seq: number | null }>(
    `WITH locked_task AS MATERIALIZED (
       SELECT id FROM tasks WHERE id = $2 FOR UPDATE
     ), locked_session AS MATERIALIZED (
       SELECT status
         FROM agent_sessions
        WHERE id = $1 AND task_id = $2
          AND EXISTS (SELECT 1 FROM locked_task)
        FOR UPDATE
     ), queued_session AS (
       UPDATE agent_sessions
          SET status = 'queued',
              last_message_at = GREATEST(COALESCE(last_message_at, $5::timestamptz), $5::timestamptz),
              updated_at = now()
        WHERE id = $1 AND task_id = $2
          AND (SELECT status FROM locked_session) IN ('awaiting_user', 'interrupted', 'error', 'idle')
       RETURNING id
     ), next_message AS MATERIALIZED (
       SELECT COALESCE(MAX(seq), 0) + 1 AS seq
         FROM agent_messages
        WHERE session_id = $1
          AND EXISTS (SELECT 1 FROM queued_session)
     ), inserted_lifecycle AS (
       INSERT INTO agent_messages
         (id, session_id, seq, role, message_type, content, parent_id, subagent_id, created_at)
       SELECT $3::uuid, $1::uuid, COALESCE($6::bigint, next_message.seq), 'system', 'lifecycle', $4::jsonb,
              NULL::uuid, NULL::text, $5::timestamptz
         FROM queued_session, next_message
       RETURNING seq
     ), task_state AS (
       UPDATE tasks
          SET status = 'running', updated_at = now()
        WHERE id = $2
          AND (SELECT status FROM locked_session)
              IN ('awaiting_user', 'interrupted', 'error', 'idle', 'queued', 'running')
       RETURNING id
     )
     SELECT EXISTS (SELECT 1 FROM locked_session) AS session_exists,
            (SELECT seq::int FROM inserted_lifecycle) AS queued_seq`,
    [
      sessionId,
      taskId,
      queuedMessageId,
      JSON.stringify(queuedInput.content),
      queuedCreatedAt,
      reservedEnvelope?.seq ?? null,
    ],
  );
  const row = result.rows[0];
  if (row?.session_exists !== true) {
    throw new DatabaseError(`Question resume did not own session ${sessionId}`);
  }
  if (row.queued_seq === null) return null;
  const queuedEnvelope =
    reservedEnvelope ??
    buildQueuedLifecycleEnvelope({ sessionId, seq: row.queued_seq, id: queuedMessageId, createdAt: queuedCreatedAt });
  const committedEnvelope = { ...queuedEnvelope, seq: row.queued_seq };
  if (runtime) {
    const publishedLive = reservation ? await reservation.publish([committedEnvelope]) : false;
    if (!publishedLive) runtime.bus.publish(committedEnvelope);
  }
  return committedEnvelope;
}
