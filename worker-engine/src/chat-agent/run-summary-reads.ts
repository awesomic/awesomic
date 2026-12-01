import type { AuthContext } from "@/api/middleware/auth.ts";
import type { PgPool } from "@/db/pool.ts";
import { type ChatAccessSeed, canOpenChat, chatVisibleToUserSql } from "@/projects/chat-access.ts";
import { accessRoleAllows, authorizeProjectForActor } from "@/projects/collaboration.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import type { RunSummary } from "@/shared/types/chat-v1.ts";
import { isValidUUID } from "@/shared/validation.ts";

type SummaryRecord = {
  task_id: string;
  status: RunSummary["status"];
  cause: string | null;
  steps: number;
  agent_provider: string;
  agent_model: string | null;
  pending_questions: number;
  turn_author_id: string | null;
  created_by: string | null;
  started_at: Date;
  settled_at: Date | null;
  rev: string | number;
};
function mapSummary(row: SummaryRecord, userId: string | null): RunSummary {
  return {
    task_id: row.task_id,
    status: row.status,
    cause: row.cause,
    steps: row.steps,
    agent: { provider: row.agent_provider, model: row.agent_model ?? row.agent_provider },
    pending_questions: row.pending_questions,
    turn_author_id: row.turn_author_id,
    for_you:
      Boolean(userId) && row.status === "needs_input" && (row.turn_author_id === userId || row.created_by === userId),
    started_at: new Date(row.started_at).toISOString(),
    settled_at: row.settled_at ? new Date(row.settled_at).toISOString() : null,
    rev: Number(row.rev),
  };
}
const summarySql = `SELECT r.task_id,r.status,r.cause,r.steps,r.agent_provider,r.agent_model,
  cardinality(r.pending_question_ids) AS pending_questions,r.turn_author_id,t.created_by,
  COALESCE(r.started_at,t.created_at) AS started_at,r.settled_at,r.rev FROM chat_run_summaries r JOIN tasks t ON t.id=r.task_id`;
async function authorize(pool: PgPool, ctx: AuthContext, chatId: string): Promise<void> {
  if (!isValidUUID(chatId)) throw new ValidationError("chat id must be a UUID");
  const chat = (
    await pool.query<ChatAccessSeed>(
      `SELECT id,kind,project_id AS "projectId",team_id AS "teamId",created_by AS "createdBy",parent_task_id AS "parentTaskId" FROM tasks WHERE id=$1 AND archived_at IS NULL`,
      [chatId],
    )
  ).rows[0];
  if (!chat) throw new NotFoundError("chat", chatId);
  if (!(await canOpenChat(pool, chat, ctx)))
    throw new WorkerError("You are not a member of this chat", "NOT_A_MEMBER", 403);
}
export async function getRunSummary(pool: PgPool, ctx: AuthContext, chatId: string): Promise<RunSummary | null> {
  await authorize(pool, ctx, chatId);
  const row = (await pool.query<SummaryRecord>(`${summarySql} WHERE r.task_id=$1`, [chatId])).rows[0];
  return row ? mapSummary(row, ctx.userId) : null;
}
export async function listProjectRunSummaries(
  pool: PgPool,
  ctx: AuthContext,
  projectId: string,
  ids: string[],
): Promise<RunSummary[]> {
  if (!isValidUUID(projectId) || ids.length > 100 || ids.some((id) => !isValidUUID(id)))
    throw new ValidationError("project and up to 100 chat UUIDs are required");
  if (!accessRoleAllows(await authorizeProjectForActor(pool, projectId, ctx), "view"))
    throw new WorkerError("Project access denied", "NOT_A_MEMBER", 403);
  const rows = (
    await pool.query<SummaryRecord>(
      `${summarySql} WHERE t.project_id=$1 AND r.task_id=ANY($2::uuid[]) AND t.archived_at IS NULL AND ${chatVisibleToUserSql("t", "$3")}`,
      [projectId, [...new Set(ids)], ctx.userId],
    )
  ).rows;
  return rows.map((row) => mapSummary(row, ctx.userId));
}
