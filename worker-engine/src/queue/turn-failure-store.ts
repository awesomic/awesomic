import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";
import type { DurableTurnRetryEvidence, ProviderRerunFailureClass } from "@/queue/turn-failure.ts";

/** Shared producer/consumer key for structured turn-failure observability. */
export const TURN_ATTEMPT_CLAIM_OPTION = "turn_attempt_claim";

// The trigger may be either user-turn row: an answered question queues its own
// turn keyed by the `agent_answer` row. The newer-turn fence stays
// `message`-only on purpose: the host-SDK lane appends a live answer row inside
// the turn that asked, so an answer row is not evidence that a newer turn began
// (the same rule as `session-terminal.ts` and `markTurnSettlementPending`).

interface TurnFailureEvidenceRow {
  trigger_message_exists: boolean;
  has_failure_marker: boolean;
  attempt_index: string | number | null;
  failure_class: string | null;
  has_transcript_side_effects: boolean;
  has_token_usage: boolean;
}

export interface TurnFailureStore {
  recordFailure(
    sessionId: string,
    messageId: string,
    failedAttemptIndex: number,
    failureClass: ProviderRerunFailureClass,
  ): Promise<boolean>;
  loadEvidence(sessionId: string, messageId: string): Promise<DurableTurnRetryEvidence>;
}

/** Durable, migration-free retry evidence owned by the existing session JSONB boundary. */
export function createTurnFailureStore(pool: PgPool): TurnFailureStore {
  async function recordMarker(
    sessionId: string,
    messageId: string,
    failedAttemptIndex: number,
    failureClass: string,
  ): Promise<boolean> {
    if (!Number.isSafeInteger(failedAttemptIndex) || failedAttemptIndex < 1) return false;
    const result = await pool.query<{ id: string }>(
      `UPDATE agent_sessions AS sessions
          SET provider_options = jsonb_set(
                COALESCE(sessions.provider_options, '{}'::jsonb),
                ARRAY[$5::text],
                jsonb_build_object(
                  'message_id', $2::text,
                  'attempt_index', $3::integer,
                  'failure_class', $4::text
                ),
                true
              ),
              updated_at = now()
        WHERE sessions.id = $1
          AND EXISTS (
            SELECT 1
              FROM agent_messages AS trigger
             WHERE trigger.session_id = sessions.id
               AND trigger.id = $2
               AND trigger.role = 'user'
               AND trigger.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
               AND NOT EXISTS (
                 SELECT 1
                   FROM agent_messages AS newer
                  WHERE newer.session_id = trigger.session_id
                    AND newer.role = 'user'
                    AND newer.message_type = 'message'
                    AND newer.seq > trigger.seq
               )
          )
      RETURNING sessions.id`,
      [sessionId, messageId, failedAttemptIndex, failureClass, TURN_ATTEMPT_CLAIM_OPTION],
    );
    return result.rows.length === 1;
  }

  return {
    async recordFailure(sessionId, messageId, failedAttemptIndex, failureClass) {
      return recordMarker(sessionId, messageId, failedAttemptIndex, failureClass);
    },

    async loadEvidence(sessionId, messageId) {
      const result = await pool.query<TurnFailureEvidenceRow>(
        `WITH trigger AS (
           SELECT seq
             FROM agent_messages
            WHERE session_id = $1
              AND id = $2
              AND role = 'user'
              AND message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
              AND NOT EXISTS (
                SELECT 1
                  FROM agent_messages AS newer
                 WHERE newer.session_id = agent_messages.session_id
                   AND newer.role = 'user'
                   AND newer.message_type = 'message'
                   AND newer.seq > agent_messages.seq
              )
         ), retry AS (
           SELECT provider_options -> $3::text AS value
             FROM agent_sessions
            WHERE id = $1
         )
         SELECT EXISTS (SELECT 1 FROM trigger) AS trigger_message_exists,
                COALESCE(retry.value->>'message_id' = $4::text, false) AS has_failure_marker,
                CASE
                  WHEN retry.value->>'message_id' = $4::text THEN retry.value->>'attempt_index'
                  ELSE NULL
                END AS attempt_index,
                CASE
                  WHEN retry.value->>'message_id' = $4::text THEN retry.value->>'failure_class'
                  ELSE NULL
                END AS failure_class,
                EXISTS (
                  SELECT 1
                    FROM agent_messages AS effect
                    JOIN trigger ON effect.seq > trigger.seq
                   WHERE effect.session_id = $1
                     AND (
                       (effect.role = 'assistant' AND effect.message_type = 'message')
                       OR effect.message_type IN ('tool_use', 'tool_result', 'file_write', 'sub_agent')
                     )
                ) AS has_transcript_side_effects,
                EXISTS (
                  SELECT 1
                    FROM usage_records AS usage
                   WHERE usage.session_id = $1
                     AND usage.type = 'token'
                     AND usage.raw_usage_json->>'message_id' = $4::text
                ) AS has_token_usage
           FROM retry`,
        [sessionId, messageId, TURN_ATTEMPT_CLAIM_OPTION, messageId],
      );
      const row = result.rows[0];
      const parsedAttempt = Number(row?.attempt_index);
      return {
        triggerMessageExists: row?.trigger_message_exists === true,
        hasFailureMarker: row?.has_failure_marker === true,
        failedAttemptIndex: Number.isSafeInteger(parsedAttempt) && parsedAttempt > 0 ? parsedAttempt : null,
        failureClass: typeof row?.failure_class === "string" ? row.failure_class : null,
        hasTranscriptSideEffects: row?.has_transcript_side_effects === true,
        hasTokenUsage: row?.has_token_usage === true,
      };
    },
  };
}
