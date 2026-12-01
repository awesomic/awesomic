import { randomUUID } from "node:crypto";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentExternalEventRegistry } from "@/agent/event-registry.ts";
import {
  type AgentLiveTurnRelay,
  emitOnLiveTurn,
  type LiveTurnEventInput,
  reserveOnLiveTurn,
} from "@/agent/live-turn-relay.ts";
import { commitQuestionHandoff, type QuestionHandoffRow } from "@/agent/question-handoff.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import { deriveAgentRetryMessageId } from "@/agent/turn-start.ts";
import { noLaterUserTurnAfterQuestionSql } from "@/agent/user-turn-message-types.ts";
import { admittedPayerTeam } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { ConflictError, DatabaseError, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type {
  AgentAnswerPayload,
  AgentEventEnvelope,
  AgentProviderId,
  AgentQuestionOption,
  MessageAuthorPayload,
} from "@/shared/types/events.ts";

const log = createLogger("agent-questions");

/** Longest question-card header: a short label shown above the question. */
export const QUESTION_HEADER_MAX = 24;

const headerGraphemes = new Intl.Segmenter("en", { granularity: "grapheme" });

/**
 * The header as the card shows it: whole when it fits, else cut to
 * {@link QUESTION_HEADER_MAX} characters ending in an ellipsis, at a word
 * break when one falls in the second half. The limit only keeps a label short;
 * the full question sits right under it. Refusing a header a few characters
 * over made the agent redo the whole call (production 03.11: 25 characters).
 * Counted in visible characters (grapheme clusters), so no emoji, flag or
 * accented letter is ever cut in half.
 */
export function fitQuestionHeader(header: string): string {
  const chars = Array.from(headerGraphemes.segment(header), (part) => part.segment);
  if (chars.length <= QUESTION_HEADER_MAX) return header;
  const cut = chars.slice(0, QUESTION_HEADER_MAX - 1);
  const wordBreak = cut.lastIndexOf(" ");
  const kept = wordBreak >= QUESTION_HEADER_MAX / 2 ? cut.slice(0, wordBreak) : cut;
  return `${kept.join("").trimEnd()}…`;
}

export interface AgentQuestionRuntime {
  pool: PgPool;
  store: AgentSessionStore;
  bus: ChatEventBus;
  answerRegistry: AgentQuestionAnswerRegistry;
  eventRegistry?: AgentExternalEventRegistry;
  /** Reaches the live turn when another worker runs it (`live-turn-relay.ts`). */
  liveTurnRelay?: AgentLiveTurnRelay;
  /** Studio's public origin (`PUBLIC_APP_URL`); the suggest-custom-app tool builds its link on it. */
  publicAppUrl: string;
}

export interface CreateQuestionInput {
  sessionId: string;
  taskId: string;
  toolUseId?: string | null;
  header: string;
  question: string;
  options: Array<{ id?: string; label: string; description: string; preview?: string }>;
  multiSelect?: boolean;
  allowFreeText?: boolean;
}

export interface AgentQuestionAnswer {
  questionId: string;
  selectedOptionIds: string[];
  freeText: string | null;
  selectedOptions: AgentQuestionOption[];
  text: string;
}

export interface AnswerQuestionInput {
  sessionId: string;
  questionId: string;
  selectedOptionIds: string[];
  freeText?: string | null;
  studioMediaPolicy?: { kind: "standard" };
  provider?: AgentProviderId;
  /**
   * The answerer's paying team, recorded with the media authority so the resumed turn's
   * usage is billed to the team that admitted it (`AGENT_MESSAGE_PAYER_TEAM_FIELD`).
   */
  payerTeamId?: string | null;
  /** The signed-in person answering; recorded so a queued answer turn has an author. */
  author?: MessageAuthorPayload;
  /** Budget resumes defer the live handoff until their allowance claim commits. */
  resolveLiveAnswer?: boolean;
  /** The caller has authorized repair of a provider-resuming answer envelope. */
  allowAnsweredEnvelopeRepair?: boolean;
}

export interface PendingAgentQuestion {
  id: string;
  sessionId: string;
  taskId: string;
  toolUseId: string | null;
  header: string;
  question: string;
  options: AgentQuestionOption[];
  multiSelect: boolean;
  allowFreeText: boolean;
  status: "pending" | "answered";
  selectedOptionIds: string[];
  freeText: string | null;
  askedMessageId: string | null;
  answeredMessageId: string | null;
  resumeEnqueuedAt: Date | null;
  createdAt: Date;
  answeredAt: Date | null;
  answeredBy?: string | null;
}

export interface AnswerQuestionResult {
  question: PendingAgentQuestion;
  answer: AgentQuestionAnswer;
  envelope: AgentEventEnvelope | null;
  alreadyAnswered: boolean;
  liveResolved: boolean;
  effectOwner: boolean;
}

type QuestionRow = Omit<QuestionHandoffRow, "question_seq" | "waiting_seq"> & { answered_by?: string | null };

interface QuestionWaiter {
  sessionId: string;
  resolve(answer: AgentQuestionAnswer): void;
  reject(err: Error): void;
}

export interface AgentQuestionAnswerRegistry {
  waitForAnswer(sessionId: string, questionId: string, signal?: AbortSignal): Promise<AgentQuestionAnswer>;
  resolve(questionId: string, answer: AgentQuestionAnswer): boolean;
}

export function createAgentQuestionAnswerRegistry(): AgentQuestionAnswerRegistry {
  const waiters = new Map<string, QuestionWaiter>();
  return {
    waitForAnswer(sessionId, questionId, signal) {
      if (signal?.aborted) return Promise.reject(new Error("question wait aborted"));
      return new Promise((resolve, reject) => {
        const waiter: QuestionWaiter = { sessionId, resolve, reject };
        waiters.set(questionId, waiter);
        signal?.addEventListener(
          "abort",
          () => {
            if (waiters.get(questionId) === waiter) {
              waiters.delete(questionId);
              reject(new Error("question wait aborted"));
            }
          },
          { once: true },
        );
      });
    },
    resolve(questionId, answer) {
      const waiter = waiters.get(questionId);
      if (!waiter) return false;
      waiters.delete(questionId);
      waiter.resolve(answer);
      return true;
    },
  };
}

export async function createQuestion(
  runtime: AgentQuestionRuntime,
  input: CreateQuestionInput,
): Promise<PendingAgentQuestion> {
  const normalized = normalizeCreateQuestion(input);
  const id = randomUUID();
  const questionMessageId = randomUUID();
  const waitingMessageId = randomUUID();
  const questionInput: LiveTurnEventInput = {
    id: questionMessageId,
    role: "assistant",
    type: "agent_question",
    content: {
      type: "agent_question",
      questionId: id,
      toolUseId: input.toolUseId ?? undefined,
      header: normalized.header,
      question: normalized.question,
      options: normalized.options,
      multiSelect: normalized.multiSelect,
      allowFreeText: normalized.allowFreeText,
      status: "pending",
    },
  };
  const waitingInput: LiveTurnEventInput = {
    id: waitingMessageId,
    role: "system",
    type: "lifecycle",
    content: { type: "lifecycle", status: "awaiting_user" },
  };
  // Whether the live turn (on this worker or another) numbered the card, for the failure log:
  // without it the handoff takes the next seq from the table, which is right only when no
  // worker answered for a live turn.
  let reservedByLiveTurn: boolean | null = null;
  // The seqs the handoff asked for (null: computed in the statement), so a seq collision names
  // the row it collided with.
  let attemptedSeqs: { question: number | null; waiting: number | null } | null = null;
  try {
    const reservation = await reserveOnLiveTurn(runtime, input.sessionId, [questionInput, waitingInput]);
    const [reservedQuestion, reservedWaiting] = reservation?.envelopes ?? [];
    reservedByLiveTurn = reservation !== null;
    const now = new Date();
    const questionEnvelope = reservedQuestion ?? externalEnvelope(input.sessionId, questionInput, now);
    const waitingEnvelope = reservedWaiting ?? externalEnvelope(input.sessionId, waitingInput, now);
    attemptedSeqs = { question: questionEnvelope.seq ?? null, waiting: waitingEnvelope.seq ?? null };
    const row = await commitQuestionHandoff(runtime.pool, {
      id,
      sessionId: input.sessionId,
      taskId: input.taskId,
      toolUseId: input.toolUseId ?? null,
      header: normalized.header,
      question: normalized.question,
      options: normalized.options,
      multiSelect: normalized.multiSelect,
      allowFreeText: normalized.allowFreeText,
      questionEnvelope,
      waitingEnvelope,
    });
    const committedQuestionEnvelope: AgentEventEnvelope = { ...questionEnvelope, seq: row.question_seq };
    const committedWaitingEnvelope: AgentEventEnvelope = { ...waitingEnvelope, seq: row.waiting_seq };
    const publishedByLiveTurn = reservation
      ? await reservation.publish([committedQuestionEnvelope, committedWaitingEnvelope])
      : false;
    if (!publishedByLiveTurn) {
      runtime.bus.publish(committedQuestionEnvelope);
      runtime.bus.publish(committedWaitingEnvelope);
    }
    const question = rowToQuestion(row);
    return question;
  } catch (err) {
    if (err instanceof ValidationError || err instanceof NotFoundError) throw err;
    // The agent only sees the wrapper below, so this line is the one place the cause survives.
    // A Postgres failure carries its SQLSTATE `code` and `constraint` (pg_*); our own errors, such
    // as the zero-row "Question handoff did not own session", have neither and are named by
    // `err_name` and `err`. Identifiers only, never the question text or Postgres `detail`.
    const pgError = err instanceof WorkerError ? null : (err as { code?: unknown; constraint?: unknown } | null);
    log.error("Agent question failed before reaching the user", {
      session_id: input.sessionId,
      task_id: input.taskId,
      tool_use_id: input.toolUseId ?? null,
      reserved_by_live_turn: reservedByLiveTurn,
      attempted_question_seq: attemptedSeqs?.question ?? null,
      attempted_waiting_seq: attemptedSeqs?.waiting ?? null,
      err_name: err instanceof Error ? err.name : null,
      pg_code: typeof pgError?.code === "string" ? pgError.code : null,
      pg_constraint: typeof pgError?.constraint === "string" ? pgError.constraint : null,
      err: err instanceof Error ? err.message : String(err),
    });
    throw new DatabaseError(
      `Failed to create agent question for session ${input.sessionId}`,
      err instanceof Error ? err : undefined,
    );
  }
}

function externalEnvelope(
  sessionId: string,
  input: LiveTurnEventInput,
  createdAt: Date,
): Omit<AgentEventEnvelope, "seq"> & { seq?: number } {
  return {
    id: input.id,
    session_id: sessionId,
    role: input.role,
    message_type: input.type,
    content: input.content,
    parent_id: input.parentId ?? null,
    subagent_id: input.subagentId ?? null,
    created_at: createdAt,
  };
}

export async function listPending(pool: PgPool, sessionId: string): Promise<PendingAgentQuestion[]> {
  const result = await pool.query<QuestionRow>(
    `SELECT id, session_id, task_id, tool_use_id, header, question, options,
       multi_select, allow_free_text, status, selected_option_ids, free_text,
       asked_message_id, answered_message_id, resume_enqueued_at, created_at, answered_at, answered_by
     FROM pending_agent_questions
     WHERE session_id = $1 AND status = 'pending'
     ORDER BY created_at ASC`,
    [sessionId],
  );
  return result.rows.map(rowToQuestion);
}

/**
 * True for a pending question the answer route would still accept: its card
 * exists and no newer user turn followed it. One expression for the answer
 * claim and for anything that decides to reuse a pending question instead of
 * asking again, so the two cannot disagree about which question is current.
 */
function answerableQuestionSql(questionAlias: string): string {
  return `EXISTS (
    SELECT 1
      FROM agent_messages asked
     WHERE asked.id = ${questionAlias}.asked_message_id
       AND asked.session_id = ${questionAlias}.session_id
       AND ${noLaterUserTurnAfterQuestionSql(questionAlias, "asked")}
  )`;
}

/**
 * Pending questions the person can still answer, oldest first.
 *
 * `listPending` also returns a question a newer user turn has made stale: it
 * stays `pending`, but the answer route refuses it with a 409. A caller that
 * reuses a pending question rather than asking a new one must read this list,
 * or it parks the chat on a card no answer can clear (#2988: a person who
 * stopped a budget-paused chat and sent a new message hit the next budget pause
 * with only the stale card to answer).
 */
export async function listAnswerablePending(pool: PgPool, sessionId: string): Promise<PendingAgentQuestion[]> {
  const result = await pool.query<QuestionRow>(
    `SELECT id, session_id, task_id, tool_use_id, header, question, options,
       multi_select, allow_free_text, status, selected_option_ids, free_text,
       asked_message_id, answered_message_id, resume_enqueued_at, created_at, answered_at, answered_by
     FROM pending_agent_questions question
     WHERE question.session_id = $1 AND question.status = 'pending'
       AND ${answerableQuestionSql("question")}
     ORDER BY question.created_at ASC`,
    [sessionId],
  );
  return result.rows.map(rowToQuestion);
}

export async function answer(runtime: AgentQuestionRuntime, input: AnswerQuestionInput): Promise<AnswerQuestionResult> {
  const question = await loadQuestion(runtime.pool, input.sessionId, input.questionId);
  if (!question) throw new NotFoundError("Agent question", input.questionId);

  if (question.status === "answered") {
    const answerPayload = buildAnswer(question, question.selectedOptionIds, question.freeText);
    if (!question.answeredMessageId) {
      if (input.allowAnsweredEnvelopeRepair === false || !matchesDurableAnswer(question, input)) {
        return {
          question,
          answer: answerPayload,
          envelope: null,
          alreadyAnswered: true,
          liveResolved: false,
          effectOwner: false,
        };
      }
      const messageId = deriveQuestionAnswerMessageId(question);
      const storedEnvelope = (await runtime.store.loadMessages(question.sessionId)).find(
        (message) => message.id === messageId,
      );
      // No row yet: the claim's winner is still writing it, or stopped before it did. Either way the
      // live turn, wherever it runs, numbers it — and hands a still-writing winner's envelope back
      // for the same id and content. A stored row that differs is never written over.
      const emitted = storedEnvelope
        ? {
            envelope: storedEnvelope,
            persistence: isExactAnswerEnvelope(storedEnvelope, question, answerPayload, input)
              ? ("exact_existing" as const)
              : ("conflict" as const),
          }
        : await emitAnswerEnvelope(runtime, question, answerPayload, input, messageId);
      if (emitted.persistence !== "conflict") {
        const attachment = await attachAnsweredMessageId(runtime.pool, question, messageId);
        if (attachment === "attached") {
          question.answeredMessageId = emitted.envelope.id;
          const liveResolved =
            input.resolveLiveAnswer === false ? false : runtime.answerRegistry.resolve(question.id, answerPayload);
          return {
            question,
            answer: answerPayload,
            envelope: emitted.envelope,
            alreadyAnswered: true,
            liveResolved,
            effectOwner: true,
          };
        }
        if (attachment === "exact_existing") {
          question.answeredMessageId = messageId;
          return {
            question,
            answer: answerPayload,
            envelope: emitted.envelope,
            alreadyAnswered: true,
            liveResolved: false,
            effectOwner: false,
          };
        }
      }
    } else if (input.allowAnsweredEnvelopeRepair !== false && matchesDurableAnswer(question, input)) {
      const persistedEnvelope = (await runtime.store.loadMessages(question.sessionId)).find(
        (message) =>
          message.id === question.answeredMessageId && isExactAnswerEnvelope(message, question, answerPayload, input),
      );
      if (persistedEnvelope) {
        const liveResolved =
          input.resolveLiveAnswer === false ? false : runtime.answerRegistry.resolve(question.id, answerPayload);
        if (liveResolved) {
          return {
            question,
            answer: answerPayload,
            envelope: persistedEnvelope,
            alreadyAnswered: true,
            liveResolved: true,
            effectOwner: true,
          };
        }
      }
      // An active in-process turn may still be persisting the original exact
      // envelope. Never inject a second external event into that live stream;
      // only a later fallback request may elect an insert owner by DB conflict.
      if (!persistedEnvelope && !runtime.eventRegistry?.has(question.sessionId)) {
        const { envelope, persistence } = await emitAnswerEnvelope(
          withoutLiveTurnRelay(runtime),
          question,
          answerPayload,
          input,
          question.answeredMessageId,
        );
        if (persistence === "inserted") {
          const liveResolved =
            input.resolveLiveAnswer === false ? false : runtime.answerRegistry.resolve(question.id, answerPayload);
          return { question, answer: answerPayload, envelope, alreadyAnswered: true, liveResolved, effectOwner: true };
        }
      }
    }
    return {
      question,
      answer: answerPayload,
      envelope: null,
      alreadyAnswered: true,
      liveResolved: false,
      effectOwner: false,
    };
  }

  const normalized = normalizeAnswer(question, input.selectedOptionIds, input.freeText ?? null);
  // A question is the durable idempotency scope. Caller HTTP idempotency keys
  // must not create multiple answer envelopes while the FK link is finalized.
  const messageId = deriveQuestionAnswerMessageId(question);
  const claimed = await runtime.pool.query<QuestionRow>(
    `UPDATE pending_agent_questions
        SET status = 'answered',
            selected_option_ids = $3,
            free_text = $4,
            answered_at = now(),
            answered_by = $5,
            answered_message_id = NULL
      WHERE id = $1 AND session_id = $2 AND status = 'pending'
        AND ${answerableQuestionSql("pending_agent_questions")}
      RETURNING id, session_id, task_id, tool_use_id, header, question, options,
        multi_select, allow_free_text, status, selected_option_ids, free_text,
        asked_message_id, answered_message_id, resume_enqueued_at, created_at, answered_at, answered_by`,
    [question.id, question.sessionId, normalized.selectedOptionIds, normalized.freeText, input.author?.id ?? null],
  );

  if (!claimed.rows[0]) {
    const winner = await loadQuestion(runtime.pool, input.sessionId, input.questionId);
    if (!winner) throw new NotFoundError("Agent question", input.questionId);
    if (winner.status === "pending") {
      throw new ConflictError("This question is no longer current because a newer user turn has started");
    }
    // A concurrent claimant can have selected the durable answer while its
    // canonical envelope or FK attachment is still incomplete. Re-enter the
    // same answered-row repair primitive so this observer either persists and
    // attaches that exact answer or observes its durable message id.
    if (
      !winner.answeredMessageId &&
      input.allowAnsweredEnvelopeRepair !== false &&
      matchesDurableAnswer(winner, input)
    ) {
      return answer(runtime, input);
    }
    return {
      question: winner,
      answer: buildAnswer(winner, winner.selectedOptionIds, winner.freeText),
      envelope: null,
      alreadyAnswered: true,
      liveResolved: false,
      effectOwner: false,
    };
  }

  const answeredQuestion = rowToQuestion(claimed.rows[0]);
  const answerPayload = buildAnswer(answeredQuestion, normalized.selectedOptionIds, normalized.freeText);
  let emitted: Awaited<ReturnType<typeof emitAnswerEnvelope>>;
  try {
    emitted = await emitAnswerEnvelope(runtime, answeredQuestion, answerPayload, input, messageId);
  } catch (error) {
    // The live event consumer may have committed the exact envelope before the
    // caller's explicit durability check failed. Preserve that exact FK link
    // for a safe retry, but never manufacture ownership or resume here.
    const persistedEnvelope = (await runtime.store.loadMessages(answeredQuestion.sessionId)).find(
      (message) => message.id === messageId && isExactAnswerEnvelope(message, answeredQuestion, answerPayload, input),
    );
    if (persistedEnvelope) {
      await attachAnsweredMessageId(runtime.pool, answeredQuestion, messageId);
    }
    throw error;
  }
  if (emitted.persistence === "conflict") {
    return {
      question: answeredQuestion,
      answer: answerPayload,
      envelope: null,
      alreadyAnswered: true,
      liveResolved: false,
      effectOwner: false,
    };
  }
  const attachment = await attachAnsweredMessageId(runtime.pool, answeredQuestion, messageId);
  if (attachment !== "attached") {
    if (attachment === "exact_existing") answeredQuestion.answeredMessageId = messageId;
    return {
      question: answeredQuestion,
      answer: answerPayload,
      envelope: attachment === "exact_existing" ? emitted.envelope : null,
      alreadyAnswered: true,
      liveResolved: false,
      effectOwner: false,
    };
  }
  const envelope = emitted.envelope;
  answeredQuestion.answeredMessageId = envelope.id;
  const liveResolved =
    input.resolveLiveAnswer === false ? false : runtime.answerRegistry.resolve(question.id, answerPayload);
  return {
    question: answeredQuestion,
    answer: answerPayload,
    envelope,
    alreadyAnswered: false,
    liveResolved,
    effectOwner: true,
  };
}

export async function markQuestionResumed(pool: PgPool, sessionId: string, questionId: string): Promise<boolean> {
  const result = await pool.query<{ id: string }>(
    `UPDATE pending_agent_questions
        SET resume_enqueued_at = now()
      WHERE id = $1 AND session_id = $2 AND resume_enqueued_at IS NULL
      RETURNING id`,
    [questionId, sessionId],
  );
  return result.rows.length === 1;
}

export function formatAnswerPrompt(question: PendingAgentQuestion, answerPayload: AgentQuestionAnswer): string {
  return formatAnswerTurnPrompt({
    question: question.question,
    selectedLabels: answerPayload.selectedOptions.map((option) => option.label),
    freeText: answerPayload.freeText,
  });
}

/**
 * The prompt that hands a question's answer to the agent, shared by the live
 * tool result and the queued answer turn so both lanes deliver the same words.
 * A typed reply with no option selected is a complete answer: it is delivered
 * as the user's reply alone, without a "Selected" line claiming nothing.
 */
export function formatAnswerTurnPrompt(input: {
  question: string | null;
  selectedLabels: readonly string[];
  freeText: string | null;
}): string {
  const freeText = input.freeText?.trim() || null;
  const lines = [
    "The user answered your pending question.",
    "",
    `Question: ${input.question ?? "(question unavailable)"}`,
  ];
  if (input.selectedLabels.length > 0) {
    lines.push(`Selected: ${input.selectedLabels.join(", ")}`);
    if (freeText) lines.push(`User notes: ${freeText}`);
  } else if (freeText) {
    lines.push(`User reply: ${freeText}`);
  } else {
    lines.push("Selected: None");
  }
  lines.push("", "Continue from the point where you asked this question.");
  return lines.join("\n");
}

function normalizeCreateQuestion(input: CreateQuestionInput): {
  header: string;
  question: string;
  options: AgentQuestionOption[];
  multiSelect: boolean;
  allowFreeText: boolean;
} {
  const header = fitQuestionHeader(input.header.trim());
  const question = input.question.trim();
  if (!header) throw new ValidationError("header is required", { header: "required" });
  if (!question) throw new ValidationError("question is required", { question: "required" });
  const options = input.options.map((option, index) => ({
    id: normalizeOptionId(option.id, index),
    label: option.label.trim(),
    description: option.description.trim(),
    ...(typeof option.preview === "string" && option.preview.trim() ? { preview: option.preview.trim() } : {}),
  }));
  if (options.length < 1 && !input.allowFreeText) {
    throw new ValidationError("at least one option or free text is required", { options: "required" });
  }
  if (options.length > 4) throw new ValidationError("options cannot exceed 4 items", { options: "max 4" });
  for (const option of options) {
    if (!option.label) throw new ValidationError("option label is required", { options: "label required" });
    if (!option.description) {
      throw new ValidationError("option description is required", { options: "description required" });
    }
  }
  if (new Set(options.map((option) => option.id)).size !== options.length) {
    throw new ValidationError("option ids must be unique", { options: "ids must be unique" });
  }
  return {
    header,
    question,
    options,
    multiSelect: input.multiSelect === true,
    allowFreeText: input.allowFreeText !== false,
  };
}

function normalizeOptionId(raw: string | undefined, index: number): string {
  const value = raw?.trim();
  if (value) return value.slice(0, 80);
  return `option_${index + 1}`;
}

function normalizeAnswer(
  question: PendingAgentQuestion,
  selectedOptionIds: string[],
  freeText: string | null,
): { selectedOptionIds: string[]; freeText: string | null } {
  const uniqueSelected = [...new Set(selectedOptionIds.map((id) => id.trim()).filter(Boolean))];
  if (!question.multiSelect && uniqueSelected.length > 1) {
    throw new ValidationError("question allows only one selected option", { selectedOptionIds: "max 1" });
  }
  const validIds = new Set(question.options.map((option) => option.id));
  const unknown = uniqueSelected.filter((id) => !validIds.has(id));
  if (unknown.length > 0) {
    throw new ValidationError("selectedOptionIds contains unknown option ids", {
      selectedOptionIds: unknown.join(","),
    });
  }
  const notes = freeText?.trim() || null;
  if (notes && !question.allowFreeText) {
    throw new ValidationError("freeText is not allowed for this question", { freeText: "not allowed" });
  }
  if (uniqueSelected.length === 0 && !notes) {
    throw new ValidationError("select an option or provide freeText", { selectedOptionIds: "required" });
  }
  return { selectedOptionIds: uniqueSelected, freeText: notes };
}

export async function loadQuestion(
  pool: PgPool,
  sessionId: string,
  questionId: string,
): Promise<PendingAgentQuestion | null> {
  const result = await pool.query<QuestionRow>(
    `SELECT id, session_id, task_id, tool_use_id, header, question, options,
       multi_select, allow_free_text, status, selected_option_ids, free_text,
       asked_message_id, answered_message_id, resume_enqueued_at, created_at, answered_at, answered_by
     FROM pending_agent_questions
     WHERE id = $1 AND session_id = $2`,
    [questionId, sessionId],
  );
  return result.rows[0] ? rowToQuestion(result.rows[0]) : null;
}

function buildAnswer(
  question: PendingAgentQuestion,
  selectedOptionIds: string[],
  freeText: string | null,
): AgentQuestionAnswer {
  const selectedOptions = question.options.filter((option) => selectedOptionIds.includes(option.id));
  const selectedText = selectedOptions.map((option) => option.label).join(", ");
  const text = [selectedText, freeText ?? ""].filter(Boolean).join("\n\n");
  return {
    questionId: question.id,
    selectedOptionIds,
    freeText,
    selectedOptions,
    text,
  };
}

function matchesDurableAnswer(question: PendingAgentQuestion, input: AnswerQuestionInput): boolean {
  try {
    const normalized = normalizeAnswer(question, input.selectedOptionIds, input.freeText ?? null);
    return (
      normalized.freeText === question.freeText &&
      normalized.selectedOptionIds.length === question.selectedOptionIds.length &&
      normalized.selectedOptionIds.every((optionId, index) => optionId === question.selectedOptionIds[index])
    );
  } catch {
    return false;
  }
}

/**
 * The repair of an answer whose row is already linked writes only where it did before the relay:
 * from the table, where the existing row makes it a no-op. Relayed, it would hand the answer to a
 * live turn on another worker that has never seen it — typically the very turn the answer resumed —
 * and that turn would show and store it twice.
 */
function withoutLiveTurnRelay(runtime: AgentQuestionRuntime): AgentQuestionRuntime {
  return { ...runtime, liveTurnRelay: undefined };
}

async function emitAnswerEnvelope(
  runtime: AgentQuestionRuntime,
  question: PendingAgentQuestion,
  answerPayload: AgentQuestionAnswer,
  execution: Pick<AnswerQuestionInput, "provider" | "studioMediaPolicy" | "payerTeamId" | "author">,
  messageId: string,
): Promise<DurableEnvelopeResult> {
  const authority = answerExecutionAuthority(execution);
  return emitEnvelope(runtime, question.sessionId, {
    id: messageId,
    role: "user",
    type: "agent_answer",
    content: {
      type: "agent_answer",
      questionId: question.id,
      selectedOptionIds: answerPayload.selectedOptionIds,
      selectedOptions: answerPayload.selectedOptions,
      freeText: answerPayload.freeText,
      text: answerPayload.text,
      ...(execution.author ? { author: execution.author } : {}),
      ...(authority ? { executionContext: authority } : {}),
    },
  });
}

/**
 * Publish the running state through the active turn, or durably when no turn is live.
 * A live turn persists and publishes the row itself with its own sequence; writing it here too
 * would race that identical insert, so the live path only hands it to the turn.
 */
export async function emitRunningLifecycle(
  runtime: AgentQuestionRuntime,
  sessionId: string,
): Promise<AgentEventEnvelope> {
  const input: LiveTurnEventInput = {
    id: randomUUID(),
    role: "system",
    type: "lifecycle",
    content: { type: "lifecycle", status: "running" },
  };
  const live = await emitOnLiveTurn(runtime, sessionId, input);
  if (live) return live;
  const { envelope } = await appendNumberedFromTable(runtime, sessionId, input);
  return envelope;
}

async function emitEnvelope(
  runtime: AgentQuestionRuntime,
  sessionId: string,
  input: LiveTurnEventInput,
): Promise<DurableEnvelopeResult> {
  const live = await emitOnLiveTurn(runtime, sessionId, input);
  if (live) {
    if (!runtime.store.appendMessageIfAbsent) {
      throw new DatabaseError("Agent message store cannot prove durable envelope insertion");
    }
    const persistence = await runtime.store.appendMessageIfAbsent(live);
    return { envelope: live, persistence, live: true };
  }
  return appendNumberedFromTable(runtime, sessionId, input);
}

/** Store and show a row numbered from the table: right only when no worker runs a turn for the chat. */
async function appendNumberedFromTable(
  runtime: AgentQuestionRuntime,
  sessionId: string,
  input: LiveTurnEventInput,
): Promise<DurableEnvelopeResult> {
  const env: AgentEventEnvelope = {
    id: input.id,
    session_id: sessionId,
    seq: (await runtime.store.latestSeq(sessionId)) + 1,
    role: input.role,
    message_type: input.type,
    content: input.content,
    parent_id: input.parentId ?? null,
    subagent_id: input.subagentId ?? null,
    created_at: new Date(),
  };
  if (!runtime.store.appendMessageIfAbsent) {
    throw new DatabaseError("Agent message store cannot prove durable envelope insertion");
  }
  const persistence = await runtime.store.appendMessageIfAbsent(env);
  if (persistence === "inserted") runtime.bus.publish(env);
  return { envelope: env, persistence, live: false };
}

interface DurableEnvelopeResult {
  envelope: AgentEventEnvelope;
  persistence: "inserted" | "exact_existing" | "conflict";
  live: boolean;
}

function isExactAnswerEnvelope(
  envelope: AgentEventEnvelope,
  question: PendingAgentQuestion,
  answerPayload: AgentQuestionAnswer,
  execution: Pick<AnswerQuestionInput, "provider" | "studioMediaPolicy" | "payerTeamId">,
): boolean {
  if (
    envelope.role !== "user" ||
    envelope.message_type !== "agent_answer" ||
    envelope.content.type !== "agent_answer" ||
    envelope.content.questionId !== question.id ||
    // Compared by value, never by serialized text: a stored envelope comes back from JSONB,
    // which keeps object keys in its own order (shorter keys first), not the order written.
    !Bun.deepEquals(envelope.content.selectedOptionIds, answerPayload.selectedOptionIds) ||
    !Bun.deepEquals(envelope.content.selectedOptions, answerPayload.selectedOptions) ||
    envelope.content.freeText !== answerPayload.freeText ||
    envelope.content.text !== answerPayload.text
  ) {
    return false;
  }
  return Bun.deepEquals(envelope.content.executionContext, answerExecutionAuthority(execution));
}

/**
 * The execution context an answer records: the Studio media authority its provider resume was
 * admitted with, and the paying team it was admitted against. One builder, so the written
 * envelope and the exact-replay check cannot disagree on its fields.
 */
function answerExecutionAuthority(
  execution: Pick<AnswerQuestionInput, "provider" | "studioMediaPolicy" | "payerTeamId">,
): AgentAnswerPayload["executionContext"] {
  return execution.provider && execution.studioMediaPolicy
    ? {
        provider: execution.provider,
        studioMediaPolicy: execution.studioMediaPolicy,
        ...admittedPayerTeam(execution.payerTeamId),
      }
    : undefined;
}

/** The one id a question's answer message is stored under, so a lost link can be found again. */
export function deriveQuestionAnswerMessageId(question: PendingAgentQuestion): string {
  return deriveAgentRetryMessageId(question.taskId, "agent-question-answer", question.id);
}

async function attachAnsweredMessageId(
  pool: PgPool,
  question: PendingAgentQuestion,
  messageId: string,
): Promise<"attached" | "exact_existing" | "conflict"> {
  const result = await pool.query<{ id: string }>(
    `UPDATE pending_agent_questions
        SET answered_message_id = $3
      WHERE id = $1 AND session_id = $2 AND status = 'answered' AND answered_message_id IS NULL
      RETURNING id`,
    [question.id, question.sessionId, messageId],
  );
  if (result.rows.length === 1) return "attached";
  const existing = await pool.query<{ answered_message_id: string | null }>(
    `SELECT answered_message_id
       FROM pending_agent_questions
      WHERE id = $1 AND session_id = $2 AND status = 'answered'`,
    [question.id, question.sessionId],
  );
  return existing.rows[0]?.answered_message_id === messageId ? "exact_existing" : "conflict";
}

function rowToQuestion(row: QuestionRow | undefined): PendingAgentQuestion {
  if (!row) throw new DatabaseError("pending_agent_questions insert returned no row");
  return {
    id: row.id,
    sessionId: row.session_id,
    taskId: row.task_id,
    toolUseId: row.tool_use_id,
    header: row.header,
    question: row.question,
    options: parseOptions(row.options),
    multiSelect: row.multi_select,
    allowFreeText: row.allow_free_text,
    status: row.status,
    selectedOptionIds: row.selected_option_ids ?? [],
    freeText: row.free_text,
    askedMessageId: row.asked_message_id,
    answeredMessageId: row.answered_message_id,
    resumeEnqueuedAt: row.resume_enqueued_at,
    createdAt: row.created_at,
    answeredAt: row.answered_at,
    ...(row.answered_by !== undefined ? { answeredBy: row.answered_by } : {}),
  };
}

function parseOptions(raw: unknown): AgentQuestionOption[] {
  const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
  return Array.isArray(parsed) ? (parsed as AgentQuestionOption[]) : [];
}
