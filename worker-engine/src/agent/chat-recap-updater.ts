/**
 * Recap upkeep after a settled agent turn.
 *
 * Sequence:
 *   1. List the chat's root user/assistant messages in order and keep the
 *      final agent reply of each turn (an assistant message the next root
 *      message does not continue as assistant).
 *   2. When the replies since the previous recap are many and long enough
 *      (shouldGenerateRecap) and the newest one has no recap yet, ask the
 *      fast model for one.
 *   3. Store it on that reply's `content.recap` (only if still absent, so a
 *      parallel run never doubles it) and publish a `message_recap` side
 *      event so the open chat shows it live.
 *
 * Fail-soft: every error is logged and swallowed — the reply is already
 * saved, and a recap is a convenience, never part of the turn.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  generateChatRecap,
  MESSAGE_RECAP_EVENT_TYPE,
  type RecapProgress,
  readRecap,
  shouldGenerateRecap,
} from "@/agent/chat-recap.ts";
import type { AnthropicLike, TitleHistoryMessage } from "@/agent/title-generator.ts";
import type { PgPool } from "@/db/pool.ts";
import { createLogger } from "@/shared/logger.ts";
import { serverProviderKey } from "@/shared/server-provider-keys.ts";

const log = createLogger("chat-recap");

/** Recent root messages handed to the recap model; buildHistoryForPrompt caps chars too. */
const RECAP_HISTORY_ROWS = 40;

export interface RecapUpdaterDeps {
  pool: Pick<PgPool, "query">;
  bus: Pick<ChatEventBus, "publishSide">;
  apiKey?: string;
  /** Test seam. */
  client?: AnthropicLike;
}

export interface RecapInput {
  taskId: string;
  sessionId: string;
}

interface RootMessageRow {
  id: string;
  session_id: string;
  role: string;
  content: unknown;
}

export interface FinalReplyRef {
  id: string;
  sessionId: string;
  recap: string | null;
  /** Characters of reply text. */
  chars: number;
}

/**
 * Final agent replies, oldest first, from root messages in chat order: an
 * assistant message whose next root message is a user message (or nothing).
 */
export function finalAgentReplies(rows: readonly RootMessageRow[]): FinalReplyRef[] {
  const out: FinalReplyRef[] = [];
  rows.forEach((row, index) => {
    if (row.role !== "assistant") return;
    if (rows[index + 1]?.role === "assistant") return;
    const content = parseContent(row.content);
    out.push({
      id: row.id,
      sessionId: row.session_id,
      recap: readRecap(content),
      chars: messageText(content)?.length ?? 0,
    });
  });
  return out;
}

/** Runs the whole sequence; never throws. Returns the stored recap, or null. */
export async function maybeRecordChatRecap(deps: RecapUpdaterDeps, input: RecapInput): Promise<string | null> {
  try {
    return await recordChatRecap(deps, input);
  } catch (error) {
    log.warn("chat recap failed", { task_id: input.taskId, session_id: input.sessionId, error: String(error) });
    return null;
  }
}

async function recordChatRecap(deps: RecapUpdaterDeps, input: RecapInput): Promise<string | null> {
  if (!deps.client && !(deps.apiKey ?? serverProviderKey("anthropic"))) return null;
  const rows = await loadRootMessages(deps.pool, input.taskId);
  const replies = finalAgentReplies(rows);
  const target = replies.at(-1);
  if (!target || target.recap || !shouldGenerateRecap(recapProgress(replies))) return null;

  const history: TitleHistoryMessage[] = rows.slice(-RECAP_HISTORY_ROWS).flatMap((row) => {
    const text = messageText(parseContent(row.content));
    return text && (row.role === "user" || row.role === "assistant") ? [{ role: row.role, text }] : [];
  });
  const recap = await generateChatRecap(history, {
    ...(deps.apiKey ? { apiKey: deps.apiKey } : {}),
    ...(deps.client ? { client: deps.client } : {}),
  });
  if (!recap) return null;

  const updated = await deps.pool.query(
    `UPDATE agent_messages
        SET content = content || jsonb_build_object('recap', $2::text)
      WHERE id = $1
        AND jsonb_typeof(content) = 'object'
        AND NOT (content ? 'recap')
      RETURNING id`,
    [target.id, recap],
  );
  if (updated.rows.length === 0) return null;

  deps.bus.publishSide(target.sessionId, {
    type: MESSAGE_RECAP_EVENT_TYPE,
    payload: { message_id: target.id, recap },
  });
  log.info("chat recap stored", { task_id: input.taskId, message_id: target.id });
  return recap;
}

/** Replies and reply text since the newest reply that already carries a recap. */
export function recapProgress(replies: readonly FinalReplyRef[]): RecapProgress {
  let lastRecapped = -1;
  replies.forEach((reply, index) => {
    if (reply.recap) lastRecapped = index;
  });
  const since = replies.slice(lastRecapped + 1);
  return {
    repliesSinceRecap: since.length,
    charsSinceRecap: since.reduce((sum, reply) => sum + reply.chars, 0),
  };
}

async function loadRootMessages(pool: Pick<PgPool, "query">, taskId: string): Promise<RootMessageRow[]> {
  // Every session of the task, so the count only grows across session resets.
  const result = await pool.query<RootMessageRow>(
    `SELECT am.id, am.session_id, am.role, am.content
       FROM agent_messages am
       JOIN agent_sessions s ON s.id = am.session_id
      WHERE s.task_id = $1
        AND am.message_type = 'message'
        AND am.role IN ('user', 'assistant')
        AND am.parent_id IS NULL
        AND am.subagent_id IS NULL
        AND jsonb_typeof(am.content) = 'object'
        AND NULLIF(BTRIM(am.content->>'text'), '') IS NOT NULL
      ORDER BY s.created_at ASC, s.id ASC, am.seq ASC, am.id ASC`,
    [taskId],
  );
  return result.rows;
}

function parseContent(content: unknown): unknown {
  if (typeof content !== "string") return content;
  try {
    return JSON.parse(content);
  } catch {
    return null;
  }
}

function messageText(content: unknown): string | null {
  if (!content || typeof content !== "object") return null;
  const text = (content as { text?: unknown }).text;
  return typeof text === "string" && text.trim() ? text.trim() : null;
}

/**
 * The recap Studio added under the chat's newest final reply, for the next
 * turn's context note. Null when that reply has none.
 */
export async function loadLatestReplyRecap(pool: Pick<PgPool, "query">, taskId: string): Promise<string | null> {
  const result = await pool.query<{ content: unknown }>(
    `SELECT am.content
       FROM agent_messages am
       JOIN agent_sessions s ON s.id = am.session_id
      WHERE s.task_id = $1
        AND am.message_type = 'message'
        AND am.role = 'assistant'
        AND am.parent_id IS NULL
        AND am.subagent_id IS NULL
      ORDER BY s.created_at DESC, s.id DESC, am.seq DESC, am.id DESC
      LIMIT 1`,
    [taskId],
  );
  return readRecap(parseContent(result.rows[0]?.content));
}
