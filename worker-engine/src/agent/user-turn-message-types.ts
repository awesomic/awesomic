/**
 * The durable `agent_messages.message_type` values a queued user turn can be
 * keyed by. An ordinary turn is the person's `message` row; answering an agent
 * question queues its own turn keyed by the `agent_answer` row (see
 * `api/routes/agent-question.ts`). Reads that resolve the queued turn's own row
 * use this list: sandbox provider admission, Skill resolution and projection,
 * Skill tools, profile context, provider completion/settlement, failure
 * evidence, the project-chats tools, the personal-auth retry claim, and the
 * account-deletion fence on authored rows, and the queued-delivery guard
 * (safe because it only handles initial `status = 'queued'` deliveries; a live
 * in-turn answer row never triggers it).
 *
 * Deliberately `message`-only, so do not widen them to this list:
 * - Newer-turn fences (settlement span, failure evidence, image admission,
 *   terminal ownership in `session-terminal.ts`): the host-SDK lane appends a
 *   live answer row inside the turn that asked, which keeps running after it,
 *   so an answer row is not proof that a newer turn began.
 * - Where a prompt Skill was selected: only the composer attaches prompt
 *   Skills; an answer turn reuses the asking turn's selection.
 * - Memory and transfer capabilities: their authority comes from explicit
 *   words in the person's own message, which an answer row never carries. An
 *   answer turn reaches them through `answerOwningUserTurnIdSql`, so the check
 *   still runs on the typed message that granted the authority.
 * - Stop's interrupted row (`session-finalize.ts`, and the fallback in
 *   `agent-interrupt.ts`): it is filed under the typed turn the session's turn
 *   claim names, and that claim never moves to an answer row. Its one reader by
 *   parent, the queued-delivery guard, resolves an answer turn on its own.
 * - Standing turn selection (Continue, comment sends): an answer row records
 *   no model or reasoning tier, so the person's last typed message holds the
 *   selection the answer turn ran on.
 * - The pre-208 rolling-deploy seed in `admitSandboxProviderRequest`: an answer
 *   turn's ledger row is already seeded at checkout, which uses this list.
 */
export const USER_TURN_MESSAGE_TYPES = ["message", "agent_answer"] as const;

/** `USER_TURN_MESSAGE_TYPES` as a static SQL list for `message_type IN …`. */
export const USER_TURN_MESSAGE_TYPES_SQL = `(${USER_TURN_MESSAGE_TYPES.map((type) => `'${type}'`).join(", ")})`;

/**
 * The typed user turn a question answer belongs to, as a scalar SQL subquery:
 * the person's last `message` row before the question card the answer
 * resolves. It is NULL for anything that is not such an answer — a typed
 * message, a server-owned turn id, or an answer row no answered question names
 * — so a caller that accepts either kind of turn writes
 * `COALESCE(<this>, <turn id>::uuid)`.
 *
 * Resolving through the answered question, not "the latest typed message",
 * keeps a late answer from adopting a newer prompt the person typed since.
 * `answerIdTextExpression` must be a text expression; pass a parameter as
 * `$n::text` everywhere it appears so PostgreSQL deduces one type for it.
 *
 * `requireSameAuthor` is for authority, not ownership. Anyone who can edit a
 * chat can answer its question, so a reader that grants the typed message's
 * author something (Memory, transfer) passes `true`: an answer then resolves
 * only when the same person wrote it, and one with no author never does.
 * Terminal ownership passes `false`: the turn is the asking turn whoever answered.
 */
export function answerOwningUserTurnIdSql(input: {
  sessionExpression: string;
  answerIdTextExpression: string;
  requireSameAuthor: boolean;
}): string {
  const { sessionExpression, answerIdTextExpression, requireSameAuthor } = input;
  return `(
    SELECT root.id
      FROM agent_messages answer
      JOIN pending_agent_questions question
        ON question.session_id = answer.session_id
       AND question.answered_message_id = answer.id
       AND question.id = CASE WHEN answer.content->>'questionId' ~* '${UUID_TEXT_PATTERN}'
                              THEN (answer.content->>'questionId')::uuid END
       AND question.status = 'answered'
      JOIN agent_messages asked
        ON asked.id = question.asked_message_id
       AND asked.session_id = answer.session_id
       AND asked.message_type = 'agent_question'
      JOIN LATERAL (
        SELECT owner.id, owner.content->'author'->>'id' AS author_id FROM agent_messages owner
         WHERE owner.session_id = answer.session_id
           AND owner.role = 'user' AND owner.message_type = 'message'
           AND owner.seq < asked.seq
         ORDER BY owner.seq DESC LIMIT 1
      ) root ON true
     WHERE answer.session_id = ${sessionExpression} AND answer.id::text = ${answerIdTextExpression}
       AND answer.role = 'user' AND answer.message_type = 'agent_answer'
       AND answer.content->>'type' = 'agent_answer'
       AND asked.seq < answer.seq${requireSameAuthor ? "\n       AND answer.content->'author'->>'id' = root.author_id" : ""}
  )`;
}

/** A canonical UUID, so a malformed stored id is skipped instead of failing the cast. */
const UUID_TEXT_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

/**
 * True when a turn owns a still-pending question asked after that turn began
 * and before any later user turn. Keep this expression shared by every
 * provider admission/lifecycle decision so they cannot disagree about the
 * awaiting-user exception.
 */
export function ownPendingQuestionForTurnSql(input: {
  sessionExpression: string;
  turnExpression: string;
  questionStatus?: "pending" | "any";
}): string {
  const { sessionExpression, turnExpression, questionStatus = "pending" } = input;
  return `EXISTS (
    SELECT 1
      FROM pending_agent_questions question
      JOIN agent_messages asked
        ON asked.id = question.asked_message_id
       AND asked.session_id = ${sessionExpression}
       AND asked.message_type = 'agent_question'
     WHERE question.session_id = ${sessionExpression}
       AND ${questionStatus === "pending" ? "question.status = 'pending'" : "TRUE"}
       AND asked.seq > ${turnExpression}
       AND NOT EXISTS (
         SELECT 1
           FROM agent_messages later_turn
          WHERE later_turn.session_id = ${sessionExpression}
            AND later_turn.role = 'user'
            AND later_turn.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
            AND later_turn.seq > ${turnExpression}
            AND later_turn.seq < asked.seq
       )
  )`;
}

/** A pending question is stale once a newer user turn follows its card. */
export function noLaterUserTurnAfterQuestionSql(questionAlias = "question", askedAlias = "asked"): string {
  return `NOT EXISTS (
    SELECT 1
      FROM agent_messages later_turn
     WHERE later_turn.session_id = ${questionAlias}.session_id
       AND later_turn.role = 'user'
       AND later_turn.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
       AND later_turn.seq > ${askedAlias}.seq
  )`;
}
