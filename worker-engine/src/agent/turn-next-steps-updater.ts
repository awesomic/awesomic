/**
 * Next-step upkeep after a result card was stored: the second stage of the
 * card (`turn-result-updater.ts` writes the first, without a model).
 *
 * Reads what the user asked and what the agent said, plus every button the
 * chat already showed, asks the fast model for new ones, and adds them to the
 * stored result only if the card still has none (a parallel run never doubles
 * them). Then the open chat gets the full result again over the same side
 * event. Fail-soft: the card is already on screen without buttons.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AnthropicLike } from "@/agent/title-generator.ts";
import { generateNextSteps } from "@/agent/turn-next-steps.ts";
import { readTurnResult, TURN_RESULT_EVENT_TYPE, turnResultToWire } from "@/agent/turn-result.ts";
import { maybeRecordTurnResult, type TurnResultInput } from "@/agent/turn-result-updater.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import { CARD_RESULT_KINDS, type NextStep, type TurnResult } from "@/shared/types/turn-result.ts";

const log = createLogger("turn-next-steps");

export interface NextStepsDeps {
  pool: Pick<PgPool, "query">;
  bus: Pick<ChatEventBus, "publishSide">;
  apiKey?: string;
  /** Test seam. */
  client?: AnthropicLike;
}

interface TurnTextRow {
  request: unknown;
  reply: unknown;
}

/**
 * The one switch for the paid part: `RESULT_NEXT_STEPS_ENABLED=false` stops every next-step model call (the
 * result card itself, which costs nothing, is unaffected). On by default; each call is one fast-model request
 * of at most about 1,200 input and 200 output tokens, recorded in the provider ledger as `next_steps`.
 */
export function nextStepsEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.RESULT_NEXT_STEPS_ENABLED !== "false";
}

/** Whether the chat draws a card for this result, so buttons under it would be seen. */
export function offersNextSteps(result: TurnResult): boolean {
  return (CARD_RESULT_KINDS as readonly string[]).includes(result.kind);
}

/**
 * What a settled turn leaves under its reply: the result card first, then, a moment later, the "what next"
 * buttons on that card. The one entry the worker calls after a turn settles; never throws, and a turn with no
 * card has no second step.
 */
export async function recordTurnResultAndNextSteps(deps: NextStepsDeps, input: TurnResultInput): Promise<void> {
  const stored = await maybeRecordTurnResult(deps, input);
  if (stored) await maybeRecordNextSteps(deps, { sessionId: input.sessionId, ...stored });
}

/**
 * Runs the whole sequence; never throws. Returns the stored buttons, or null. A result the chat draws no card
 * for (video, document, plain file) gets no buttons, so no model call is paid for it.
 */
export async function maybeRecordNextSteps(
  deps: NextStepsDeps,
  input: { sessionId: string; messageId: string; result: TurnResult },
): Promise<NextStep[] | null> {
  if (!offersNextSteps(input.result)) return null;
  if (!nextStepsEnabled()) return null;
  if (!deps.client && !(deps.apiKey ?? serverProviderKey("anthropic"))) return null;
  try {
    return await recordNextSteps(deps, input);
  } catch (error) {
    log.warn("next steps failed", { session_id: input.sessionId, error: String(error) });
    return null;
  }
}

async function recordNextSteps(
  deps: NextStepsDeps,
  { sessionId, messageId, result }: { sessionId: string; messageId: string; result: TurnResult },
): Promise<NextStep[] | null> {
  // The request is the typed user turn that precedes this reply in its session.
  const turn = (
    await deps.pool.query<TurnTextRow>(
      `SELECT (SELECT content->>'text'
                 FROM agent_messages u
                WHERE u.session_id = r.session_id
                  AND u.role = 'user'
                  AND u.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
                  AND u.seq < r.seq
                ORDER BY u.seq DESC
                LIMIT 1) AS request,
              r.content->>'text' AS reply
         FROM agent_messages r
        WHERE r.id = $1 AND r.session_id = $2`,
      [messageId, sessionId],
    )
  ).rows[0];
  const request = typeof turn?.request === "string" ? turn.request : "";
  const reply = typeof turn?.reply === "string" ? turn.reply : "";
  if (!request && !reply) return null;

  // Every button an earlier result of this chat showed, tapped or not.
  const shownRows = await deps.pool.query<{ shown: unknown }>(
    `SELECT m.content->'result'->'next' AS shown
       FROM agent_messages m
       JOIN agent_sessions s ON s.id = m.session_id
      WHERE s.task_id = (SELECT task_id FROM agent_sessions WHERE id = $1)
        AND m.role = 'assistant'
        AND m.message_type = 'message'
        AND m.content->'result'->'next' IS NOT NULL`,
    [sessionId],
  );
  const alreadyShown = shownRows.rows.flatMap((row) => {
    const parsed = readTurnResult({ result: { ...result, next: row.shown } });
    return parsed?.next?.map((step) => step.text) ?? [];
  });

  const steps = await generateNextSteps(
    { result, request, reply, alreadyShown },
    { ...(deps.apiKey ? { apiKey: deps.apiKey } : {}), ...(deps.client ? { client: deps.client } : {}) },
  );
  if (steps.length === 0) return null;

  const updated = await deps.pool.query<{ content: unknown }>(
    `UPDATE agent_messages
        SET content = jsonb_set(content, '{result,next}', $2::jsonb)
      WHERE id = $1
        AND jsonb_typeof(content->'result') = 'object'
        AND NOT (content->'result' ? 'next')
      RETURNING content`,
    [messageId, JSON.stringify(steps)],
  );
  const stored = readTurnResult(updated.rows[0]?.content);
  if (!stored) return null;

  deps.bus.publishSide(sessionId, {
    type: TURN_RESULT_EVENT_TYPE,
    payload: { message_id: messageId, result: turnResultToWire(stored) },
  });
  log.info("next steps stored", { session_id: sessionId, message_id: messageId, count: steps.length });
  return steps;
}
