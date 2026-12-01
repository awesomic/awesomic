import { AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";

/**
 * Binds a picked-up ordinary queued follow-up to its own durable user row.
 *
 * Runs before the turn start flips the session to `running`, so the session
 * may still carry the prior turn's settled status. The prior claim value is a
 * compare-and-set fence: a retry or a newer claim that wins between pickup and
 * this write leaves zero rows updated, so the worker must requeue without
 * running provider work. A Stop is fenced by the turn start that follows, on
 * the Stop count.
 */
export async function refreshQueuedTurnClaim(input: {
  pool: Pick<PgPool, "query">;
  sessionId: string;
  turnId: string;
  priorClaim: string | null;
}): Promise<boolean> {
  const result = await input.pool.query(
    `UPDATE agent_sessions
        SET provider_options = jsonb_set(
          COALESCE(provider_options, '{}'::jsonb),
          ARRAY[$2::text],
          to_jsonb($3::text),
          true
        ), updated_at = now()
      WHERE id = $1
        AND provider_options ->> $2 IS NOT DISTINCT FROM $4
        AND EXISTS (
          SELECT 1 FROM agent_messages
           WHERE id = $3
             AND session_id = $1
             AND role = 'user'
             AND message_type = 'message'
        )`,
    [input.sessionId, AGENT_SESSION_TURN_CLAIM_MESSAGE_ID_PROVIDER_OPTION, input.turnId, input.priorClaim],
  );
  return result.rowCount === 1;
}
