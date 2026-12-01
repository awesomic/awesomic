import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireTaskViewer } from "@/api/middleware/require-owner.ts";
import type { PgPool } from "@/db/pool.ts";
import { NotFoundError, ValidationError } from "@/shared/errors.ts";
import type { AgentQuestionOption } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";

export interface ChatQuestion {
  id: string;
  session_id: string;
  allow_free_text: boolean;
  header: string;
  question: string;
  options: AgentQuestionOption[];
  multi_select: boolean;
  n: number;
  of: number;
  /** Null while pending; retained for the question card contract shared with answered cards. */
  answered_by: string | null;
}
/** Pending questions across the chat's sessions, with stable carousel positions. */
export async function listChatQuestions(pool: PgPool, ctx: AuthContext, chatId: string): Promise<ChatQuestion[]> {
  if (!isValidUUID(chatId)) throw new ValidationError("chat id must be a UUID");
  await requireTaskViewer(pool, chatId, ctx);
  const chat = (
    await pool.query<{ kind: string }>("SELECT kind FROM tasks WHERE id=$1 AND archived_at IS NULL", [chatId])
  ).rows[0];
  if (!chat) throw new NotFoundError("chat", chatId);
  if (chat.kind !== "thread" && chat.kind !== "agent")
    throw new ValidationError("Agent questions require an agent chat or thread");
  const result = await pool.query<Omit<ChatQuestion, "n" | "of">>(
    `SELECT q.id,q.session_id,q.allow_free_text,q.header,q.question,q.options,q.multi_select,q.answered_by
       FROM pending_agent_questions q JOIN agent_sessions s ON s.id=q.session_id AND s.task_id=q.task_id
      WHERE q.task_id=$1 AND q.status='pending' ORDER BY q.created_at,q.id`,
    [chatId],
  );
  return result.rows.map((row, index) => ({ ...row, n: index + 1, of: result.rows.length }));
}
