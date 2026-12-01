/**
 * Result upkeep after a settled agent turn.
 *
 * Sequence:
 *   1. Read the turn Studio just settled (`agent_turn_settlements`): the user
 *      row that started it and the assistant reply that closed it.
 *   2. Collect the files the session wrote between that user row and the next
 *      one (`file_write` rows, not the shared project tree, so a teammate's or
 *      another chat's files never land on this card).
 *   3. Build the result (`buildTurnResult`) and store it on the reply's
 *      `content.result` (only if still absent, so a parallel run never doubles
 *      it), then publish a `message_result` side event so the open chat shows
 *      the card live.
 *
 * Fail-soft: every error is logged and swallowed. The reply is already saved
 * and the files are already in the workspace; the card is a convenience.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  buildTurnResult,
  readTurnResult,
  TURN_RESULT_EVENT_TYPE,
  type TurnWrittenFile,
  turnResultToWire,
} from "@/agent/turn-result.ts";
import { USER_TURN_MESSAGE_TYPES_SQL } from "@/agent/user-turn-message-types.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import type { AgentSessionStatus } from "@/shared/types/events.ts";
import type { TurnResult } from "@/shared/types/turn-result.ts";

const log = createLogger("turn-result");

/** Terminal statuses where the turn ended without handing the user a finished piece of work. */
const NO_RESULT_STATUSES: ReadonlySet<AgentSessionStatus> = new Set([
  "awaiting_user",
  "error",
  "interrupted",
  "archived",
]);

export interface TurnResultDeps {
  pool: Pick<PgPool, "query">;
  bus: Pick<ChatEventBus, "publishSide">;
}

export interface TurnResultInput {
  sessionId: string;
  terminalStatus: AgentSessionStatus;
  /** The user message this turn answered: finds this turn's own settlement even if a later turn settled first. */
  turnMessageId?: string;
}

interface SettledTurnRow {
  turn_seq: string;
  reply_id: string;
  reply_content: unknown;
  reply_role: string;
  reply_type: string;
  reply_subagent_id: string | null;
}

interface FileWriteRow {
  content: unknown;
}

/** What the first stage stored, and under which reply. */
export interface StoredTurnResult {
  messageId: string;
  result: TurnResult;
}

/** Runs the whole sequence; never throws. Returns the stored result and its reply, or null. */
export async function maybeRecordTurnResult(
  deps: TurnResultDeps,
  input: TurnResultInput,
): Promise<StoredTurnResult | null> {
  if (NO_RESULT_STATUSES.has(input.terminalStatus)) return null;
  try {
    return await recordTurnResult(deps, input.sessionId, input.turnMessageId ?? null);
  } catch (error) {
    log.warn("turn result failed", { session_id: input.sessionId, error: String(error) });
    return null;
  }
}

async function recordTurnResult(
  deps: TurnResultDeps,
  sessionId: string,
  turnMessageId: string | null,
): Promise<StoredTurnResult | null> {
  // This turn's own settlement when its user message is known (a later turn may settle before this
  // runs); otherwise the newest one, which is the turn that just ended.
  const findSettlement = (turnId: string | null) =>
    deps.pool.query<SettledTurnRow>(
      `SELECT turn.seq::text AS turn_seq, reply.id AS reply_id, reply.content AS reply_content,
            reply.role AS reply_role, reply.message_type AS reply_type, reply.subagent_id AS reply_subagent_id
       FROM agent_turn_settlements AS s
       JOIN agent_messages AS turn
         ON turn.id = s.turn_id AND turn.session_id = s.session_id
       JOIN agent_messages AS reply
         ON reply.id = s.reply_message_id AND reply.session_id = s.session_id
      WHERE s.session_id = $1
        AND turn.role = 'user'
        AND turn.message_type IN ${USER_TURN_MESSAGE_TYPES_SQL}
        AND ($2::text IS NULL OR s.turn_id::text = $2)
      ORDER BY s.created_at DESC
      LIMIT 1`,
      [sessionId, turnId],
    );
  let settled = await findSettlement(turnMessageId);
  // A turn whose settlement is keyed by another id (a server-owned continuation) falls back to the newest one.
  if (settled.rows.length === 0 && turnMessageId) settled = await findSettlement(null);
  const turn = settled.rows[0];
  if (!turn) return null;
  // The settlement falls back to the user row when the turn wrote no reply: that turn has no card,
  // and an older turn's reply must not stand in for it.
  if (turn.reply_role !== "assistant" || turn.reply_type !== "message" || turn.reply_subagent_id) return null;
  const replyContent = parseContent(turn.reply_content);
  if (!replyContent || typeof replyContent !== "object") return null;
  if (readTurnResult(replyContent)) return null;

  // Bounded by the next typed user turn: an answer row inside this turn (the
  // host-SDK lane appends one live) must not end the span. Only files the project
  // holds count: the chat's own writes and a sub-agent's writes into the project folder (Studio's
  // shared child, or a provider's own sub-agent). A sub-agent's rows are forwarded into this
  // transcript even when it worked on an isolated throwaway copy, so the sub-agent runner marks
  // that copy's writes `isolatedWorkspace` and they stay out: a file made there can name something
  // the project never held.
  const writes = await deps.pool.query<FileWriteRow>(
    `SELECT content
       FROM agent_messages
      WHERE session_id = $1
        AND message_type = 'file_write'
        AND (subagent_id IS NULL OR content ->> 'isolatedWorkspace' IS DISTINCT FROM 'true')
        AND seq > $2::bigint
        AND seq < COALESCE((
              SELECT MIN(next_turn.seq)
                FROM agent_messages AS next_turn
               WHERE next_turn.session_id = $1
                 AND next_turn.role = 'user'
                 AND next_turn.message_type = 'message'
                 AND next_turn.seq > $2::bigint
            ), 9223372036854775807)
      ORDER BY seq ASC`,
    [sessionId, turn.turn_seq],
  );
  const result = buildTurnResult(finalWrittenFiles(writes.rows));
  if (!result) return null;

  const updated = await deps.pool.query(
    `UPDATE agent_messages
        SET content = content || jsonb_build_object('result', $2::jsonb)
      WHERE id = $1
        AND jsonb_typeof(content) = 'object'
        AND NOT (content ? 'result')
      RETURNING id`,
    [turn.reply_id, JSON.stringify(result)],
  );
  if (updated.rows.length === 0) return null;

  deps.bus.publishSide(sessionId, {
    type: TURN_RESULT_EVENT_TYPE,
    payload: { message_id: turn.reply_id, result: turnResultToWire(result) },
  });
  log.info("turn result stored", { session_id: sessionId, message_id: turn.reply_id, kind: result.kind });
  return { messageId: turn.reply_id, result };
}

/**
 * The last state of each path: a file written and then deleted in the same turn
 * is not something the user can open.
 */
export function finalWrittenFiles(rows: readonly FileWriteRow[]): TurnWrittenFile[] {
  const latest = new Map<string, TurnWrittenFile | null>();
  for (const row of rows) {
    const content = parseContent(row.content);
    if (!content || typeof content !== "object") continue;
    const { path, size, mimeType, deletedAt } = content as {
      path?: unknown;
      size?: unknown;
      mimeType?: unknown;
      deletedAt?: unknown;
    };
    if (typeof path !== "string" || !path) continue;
    latest.set(
      path,
      typeof deletedAt === "string"
        ? null
        : { path, size: typeof size === "number" ? size : 0, mimeType: typeof mimeType === "string" ? mimeType : "" },
    );
  }
  return [...latest.values()].filter((file): file is TurnWrittenFile => file !== null);
}

function parseContent(content: unknown): unknown {
  if (typeof content !== "string") return content;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}
