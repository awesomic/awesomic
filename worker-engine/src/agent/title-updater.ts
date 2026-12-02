import { serverProviderKey } from "@/shared/server-provider-keys.ts";
import { syncLegacyTaskWorkItem, withWorkItemTransaction } from "@/tasks/work-item-dual-write.ts";
/**
 * Fire-and-forget chat-title upkeep after a user turn.
 *
 * Sequence:
 *   1. Read the task's title, its manual-rename lock (§44), and how many user
 *      turns the chat has. decideTitleAction() picks skip / fresh / recheck;
 *      most turns stop here without a model call.
 *   2. Load the conversation and ask Haiku (title-generator.ts) for a fresh
 *      title, or — on a recheck — for KEEP unless the topic moved on.
 *   3. UPDATE `tasks.title` only if the row is still unlocked and still has
 *      the title we read, so a rename or a parallel run is never overwritten.
 *   4. Publish a `task_renamed` side-channel event on the chat bus, and the
 *      project's chats-changed hint, which the open chat list refetches on
 *      so the new label shows live.
 *
 * Errors are logged and swallowed — title is a cosmetic cache; a failed
 * Haiku call must not affect the agent turn that triggered it.
 */

import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  type AnthropicLike,
  generateTaskTitleFromHistory,
  sanitizeTitle,
  type TitleHistoryMessage,
} from "@/agent/title-generator.ts";
import type { PgPool } from "@/db/pool.ts";
import { chatMentionsToPlainText } from "@/shared/chat-mentions.ts";
import { createLogger } from "@/shared/logger.ts";

const log = createLogger("title-updater");

/** First user turn at which an existing title is rechecked; later rechecks come at double the previous one. */
const FIRST_RECHECK_USER_TURN = 6;

export interface TitleUpdaterDeps {
  pool: PgPool;
  bus: ChatEventBus;
  apiKey?: string;
  /** Publishes the project's `project_chats_changed` hint, the same one `rename_chat` sends. */
  notifyChatsChanged?: (projectId: string) => Promise<void>;
  /** Test seam. */
  client?: AnthropicLike;
}

export interface TitleRegenInput {
  taskId: string;
  sessionId: string;
}

export type TitleRegenTrigger = (input: TitleRegenInput) => void;

export type TitleAction = "skip" | "fresh" | "recheck";

export interface TitleState {
  title: string | null;
  locked: boolean;
  /** User messages in the chat, including the one that triggered this run. */
  userTurns: number;
}

/**
 * When a chat title may change. Titles used to be regenerated after every
 * user message, so they drifted step by step; now the first good title stays.
 *   - A user-renamed (locked) title is never touched.
 *   - Fresh title on the first user turn, or whenever the current title is
 *     missing or not a short title yet (legacy long titles, a failed first call).
 *   - Otherwise only a recheck, at user turns 6, 12, 24, 48 … — at least six
 *     new user turns apart — and the model must answer KEEP unless the topic
 *     really changed.
 */
export function decideTitleAction(state: TitleState): TitleAction {
  if (state.locked) return "skip";
  if (state.userTurns <= 1) return "fresh";
  const current = state.title?.trim() ?? "";
  if (!current || sanitizeTitle(current) !== current) return "fresh";
  return isRecheckTurn(state.userTurns) ? "recheck" : "skip";
}

function isRecheckTurn(userTurns: number): boolean {
  let turn = FIRST_RECHECK_USER_TURN;
  while (turn < userTurns) turn *= 2;
  return turn === userTurns;
}

/**
 * Build the fire-and-forget trigger. The returned function never throws
 * and never returns a promise the caller must await — the agent message
 * handler stays on its hot path.
 */
export function createTitleRegenTrigger(deps: TitleUpdaterDeps): TitleRegenTrigger {
  return ({ taskId, sessionId }) => {
    void regenerateTitle(deps, { taskId, sessionId }).catch((err) => {
      log.warn("title regen failed", { task_id: taskId, session_id: sessionId, error: String(err) });
    });
  };
}

/** Exposed for tests + the optional CLI path. Returns the new title, or null when it stays as is. */
export async function regenerateTitle(deps: TitleUpdaterDeps, input: TitleRegenInput): Promise<string | null> {
  if (!deps.client && !(deps.apiKey ?? serverProviderKey("anthropic"))) {
    return null;
  }

  const state = await loadTitleState(deps.pool, input.taskId);
  if (!state) return null;
  const action = decideTitleAction(state);
  if (action === "skip") return null;

  const history = await loadConversationHistory(deps.pool, input.taskId);
  if (history.length === 0) return null;

  const title = await generateTaskTitleFromHistory(history, {
    apiKey: deps.apiKey,
    client: deps.client,
    ...(action === "recheck" && state.title ? { currentTitle: state.title } : {}),
  });
  if (!title) return null;

  const updated = await withWorkItemTransaction(deps.pool, async (db) => {
    const result = await db.query<{ id: string; project_id: string | null }>(
      `UPDATE tasks
        SET title = $1, updated_at = now()
      WHERE id = $2
        AND title_locked = false
        AND title IS NOT DISTINCT FROM $3
        AND (title IS DISTINCT FROM $1)
      RETURNING id, project_id`,
      [title, input.taskId, state.title],
    );
    if (result.rows.length) await syncLegacyTaskWorkItem(db, input.taskId);
    return result;
  });

  if (updated.rows.length === 0) {
    // Locked, renamed meanwhile, or unchanged — don't spam the SSE channel.
    return null;
  }

  deps.bus.publishSide(input.sessionId, {
    type: "task_renamed",
    payload: { task_id: input.taskId, title },
  });
  const projectId = updated.rows[0]?.project_id;
  if (projectId) await deps.notifyChatsChanged?.(projectId).catch(() => {});

  log.info("task title updated", { task_id: input.taskId, action, title });
  return title;
}

interface TitleStateRow {
  title: string | null;
  title_locked: boolean;
  user_turns: number | string | null;
}

async function loadTitleState(pool: PgPool, taskId: string): Promise<TitleState | null> {
  // Counts the person's messages across every session of the task (archived
  // ones too), so the turn number only grows and each recheck turn is hit once.
  // A cross-chat delivery is not the person's turn and never fires this hook.
  // A recheck turn that is missed (two messages racing) waits for the next one.
  const result = await pool.query<TitleStateRow>(
    `SELECT t.title,
            t.title_locked,
            (SELECT count(*)
               FROM agent_messages am
               JOIN agent_sessions s ON s.id = am.session_id
              WHERE s.task_id = t.id
                AND am.message_type = 'message'
                AND am.role = 'user'
                AND NOT (am.content ? 'projectChatDeliveryDepth'))::int AS user_turns
       FROM tasks t
      WHERE t.id = $1`,
    [taskId],
  );
  const row = result.rows[0];
  if (!row) return null;
  // The hook fires after the triggering message is stored, so a chat always has at least one.
  return { title: row.title, locked: row.title_locked, userTurns: Math.max(1, Number(row.user_turns ?? 0)) };
}

interface AgentMessageRow {
  role: string;
  message_type: string;
  content: unknown;
  created_at: Date;
}

interface TaskMessageRow {
  role: string;
  content: string;
  created_at: Date;
}

async function loadConversationHistory(pool: PgPool, taskId: string): Promise<TitleHistoryMessage[]> {
  const [agentRows, briefRows] = await Promise.all([
    pool.query<AgentMessageRow>(
      `SELECT am.role, am.message_type, am.content, am.created_at
         FROM agent_messages am
         JOIN agent_sessions s ON s.id = am.session_id
        WHERE s.task_id = $1
          AND s.status != 'archived'
          AND am.message_type = 'message'
          AND am.role IN ('user', 'assistant')
        ORDER BY am.created_at ASC`,
      [taskId],
    ),
    pool.query<TaskMessageRow>(
      `SELECT role, content, created_at
         FROM task_messages
        WHERE task_id = $1
          AND role = 'user'
          AND message_type = 'text'
        ORDER BY created_at ASC`,
      [taskId],
    ),
  ]);

  const out: TitleHistoryMessage[] = [];

  // A mention token carries a raw id the title must never show: the model reads `@name`.
  for (const row of briefRows.rows) {
    const text = chatMentionsToPlainText(row.content).trim();
    if (text) out.push({ role: "user", text });
  }

  for (const row of agentRows.rows) {
    if (row.role !== "user" && row.role !== "assistant") continue;
    const text = extractMessageText(row.content);
    if (text) out.push({ role: row.role, text: chatMentionsToPlainText(text) });
  }

  return out;
}

function extractMessageText(content: unknown): string | null {
  // Bun.sql returns JSONB as JS objects; older paths may hand back strings.
  const raw = typeof content === "string" ? safeJsonParse(content) : content;
  if (raw && typeof raw === "object") {
    const text = (raw as { text?: unknown }).text;
    if (typeof text === "string" && text.trim().length > 0) return text.trim();
  }
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  return null;
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
