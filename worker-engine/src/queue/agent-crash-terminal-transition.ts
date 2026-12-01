import { toPublicAgentEnvelope } from "@/agent/public-agent-envelope.ts";
import type { PushTerminalTransition } from "@/agent/session-finalize.ts";
import { type AgentMessageRow, rowToEnvelope } from "@/agent/session-message-row.ts";
import type { PgPool } from "@/db/pool.ts";

const CRASH_SCHEDULED_EXECUTION_ERROR = "Agent session ended during crash recovery";

interface CrashTerminalTransitionDependencies {
  pool: PgPool;
  notifyTaskSettled: (transition: Extract<PushTerminalTransition, { flipped: true }>) => void;
}

/**
 * Each open execution of the session, with the last error row its own turn
 * recorded. The turn is the execution's user message (`message_id`) up to the
 * next typed user message — an `agent_answer` stays inside the asking turn, the
 * same newer-turn rule as `session-terminal.ts`. A chat runs for days, so an
 * earlier or later turn's error must never stand in for this run's reason. An
 * error row the turn carried on past (`turnContinued`) is not its failure.
 */
const OPEN_EXECUTIONS_WITH_TURN_ERROR_SQL = `
  SELECT execution.id AS execution_id,
         turn_error.id, turn_error.session_id, turn_error.seq, turn_error.role, turn_error.message_type,
         turn_error.content, turn_error.parent_id, turn_error.subagent_id, turn_error.created_at
    FROM scheduled_run_executions AS execution
    LEFT JOIN LATERAL (
         SELECT error_row.*
           FROM agent_messages AS turn
           JOIN agent_messages AS error_row
             ON error_row.session_id = turn.session_id
            AND error_row.seq > turn.seq
            AND error_row.message_type = 'error'
            AND NOT error_row.content @> '{"turnContinued": true}'::jsonb
          WHERE turn.id = execution.message_id
            AND turn.session_id = execution.agent_session_id
            AND NOT EXISTS (
                  SELECT 1 FROM agent_messages AS next_turn
                   WHERE next_turn.session_id = turn.session_id
                     AND next_turn.role = 'user'
                     AND next_turn.message_type = 'message'
                     AND next_turn.seq > turn.seq
                     AND next_turn.seq < error_row.seq)
          ORDER BY error_row.seq DESC
          LIMIT 1
    ) AS turn_error ON TRUE
   WHERE execution.agent_session_id = $1
     AND execution.finished_at IS NULL
     AND execution.status IN ('pending', 'enqueued', 'running')`;

type OpenExecutionRow = { execution_id: string } & ({ id: null } | AgentMessageRow);

/**
 * What the chat shows for that error row: the stored row goes through the same
 * `rowToEnvelope` → `toPublicAgentEnvelope` path the transcript replay and SSE
 * use, so a stored row's internal or provider text never reaches schedule
 * history (read by the team and the in-chat schedule tool) in a form the chat
 * would not show.
 */
function publicTurnErrorText(row: OpenExecutionRow): string | null {
  if (row.id === null) return null;
  const content = row.content;
  if (!content || typeof content !== "object" || Array.isArray(content)) return null;
  if (typeof (content as { message?: unknown }).message !== "string") return null;
  const envelope = toPublicAgentEnvelope(rowToEnvelope(row));
  return envelope.content.type === "error" ? envelope.content.message : null;
}

/**
 * Post-CAS owner for every terminal winner that skips `onTurnSettled`: the
 * final-delivery settlement (a route refusal, exhausted retries) and orphan
 * recovery. Each open scheduled execution of the session fails with the
 * reason its own turn recorded, or the fixed crash text when it recorded none.
 * The guarded UPDATE keeps completion idempotent; the normal push policy then
 * sees the durable session link and suppresses external delivery.
 */
export function createCrashTerminalTransitionHandler(deps: CrashTerminalTransitionDependencies) {
  return async (transition: Extract<PushTerminalTransition, { flipped: true }>): Promise<void> => {
    const open = await deps.pool.query<OpenExecutionRow>(OPEN_EXECUTIONS_WITH_TURN_ERROR_SQL, [transition.sessionId]);
    // One statement, so every open execution of the session finishes together
    // or none does: both callers swallow a hook failure and the terminal CAS
    // never fires again, so a half-applied loop would strand the rest open.
    if (open.rows.length > 0) {
      await deps.pool.query(
        `UPDATE scheduled_run_executions AS execution
            SET status = 'failed',
                finished_at = NOW(),
                error = COALESCE(execution.error, reason.error)
           FROM unnest($1::uuid[], $2::text[]) AS reason(id, error)
          WHERE execution.id = reason.id
            AND execution.finished_at IS NULL
            AND execution.status IN ('pending', 'enqueued', 'running')`,
        [
          open.rows.map((execution) => execution.execution_id),
          open.rows.map((execution) => publicTurnErrorText(execution) ?? CRASH_SCHEDULED_EXECUTION_ERROR),
        ],
      );
    }
    deps.notifyTaskSettled(transition);
  };
}
