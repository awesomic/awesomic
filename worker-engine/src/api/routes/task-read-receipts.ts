import type { AuthContext } from "@/api/middleware/auth.ts";
import type { RateLimiter } from "@/api/middleware/rate-limit.ts";
import { readJsonBody } from "@/api/utils.ts";
import { isChatV1Enabled } from "@/chat/chat-v1-flag.ts";
import type { PgPool } from "@/db/pool.ts";
import { EFFECTIVE_TEAM_FEATURE_FLAGS_SQL } from "@/marketplace/human-match-flag.ts";
import { type ChatAccessSeed, canOpenChat } from "@/projects/chat-access.ts";
import { authorizeTaskAccess } from "@/projects/collaboration.ts";
import { ForbiddenError, isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";

const TASK_READ_RECEIPT_MAX_BYTES = 256;
const TASK_READ_RECEIPT_FIELDS = new Set(["activity_at"]);
/** One "mark all read" tap acknowledges the chats on screen, not a whole account. */
export const TASK_READ_RECEIPT_BATCH_LIMIT = 100;
const TASK_READ_RECEIPT_BATCH_MAX_BYTES = 16 * 1024;
const TASK_READ_RECEIPT_BATCH_FIELDS = new Set(["receipts"]);
const TASK_READ_RECEIPT_BATCH_ENTRY_FIELDS = new Set(["task_id", "activity_at"]);

function isCanonicalIsoInstant(value: string): boolean {
  const epochMs = Date.parse(value);
  return Number.isFinite(epochMs) && new Date(epochMs).toISOString() === value;
}

export interface TaskReadReceiptInput {
  activityAt: string;
}

export interface TaskReadReceiptBatchInput {
  receipts: Array<{ taskId: string; activityAt: string }>;
}

export interface TaskReadReceiptRateLimiters {
  /** Bounds a user's task-id rotation before any task query. */
  user: RateLimiter;
  /** Bounds a single user's heartbeat for one authorized task. */
  userTask: RateLimiter;
}

export function parseTaskReadReceiptInput(raw: unknown): TaskReadReceiptInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("request body must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TASK_READ_RECEIPT_FIELDS.has(key))) {
    throw new ValidationError("request body contains unsupported fields");
  }
  if (typeof record.activity_at !== "string" || !isCanonicalIsoInstant(record.activity_at)) {
    throw new ValidationError("activity_at must be a canonical ISO instant");
  }
  return { activityAt: record.activity_at };
}

export function parseTaskReadReceiptBatchInput(raw: unknown): TaskReadReceiptBatchInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("request body must be an object");
  }
  const record = raw as Record<string, unknown>;
  if (Object.keys(record).some((key) => !TASK_READ_RECEIPT_BATCH_FIELDS.has(key))) {
    throw new ValidationError("request body contains unsupported fields");
  }
  if (!Array.isArray(record.receipts) || record.receipts.length === 0) {
    throw new ValidationError("receipts must be a non-empty array");
  }
  if (record.receipts.length > TASK_READ_RECEIPT_BATCH_LIMIT) {
    throw new ValidationError(`receipts must hold at most ${TASK_READ_RECEIPT_BATCH_LIMIT} entries`);
  }
  const seen = new Set<string>();
  const receipts = record.receipts.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new ValidationError("each receipt must be an object");
    }
    const row = entry as Record<string, unknown>;
    if (Object.keys(row).some((key) => !TASK_READ_RECEIPT_BATCH_ENTRY_FIELDS.has(key))) {
      throw new ValidationError("a receipt contains unsupported fields");
    }
    if (typeof row.task_id !== "string" || !isValidUUID(row.task_id)) {
      throw new ValidationError("task_id must be a UUID");
    }
    if (typeof row.activity_at !== "string" || !isCanonicalIsoInstant(row.activity_at)) {
      throw new ValidationError("activity_at must be a canonical ISO instant");
    }
    if (seen.has(row.task_id)) throw new ValidationError("receipts must not repeat a task id");
    seen.add(row.task_id);
    return { taskId: row.task_id, activityAt: row.activity_at };
  });
  return { receipts };
}

interface ReceiptTask {
  id?: string;
  kind?: string;
  parent_task_id?: string | null;
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
}
const isChatOnlyKind = (task: ReceiptTask): task is ReceiptTask & { kind: string } =>
  task.kind === "dm" || task.kind === "group_chat" || task.kind === "thread";

/**
 * `legacySeedId` is the id a legacy task is authorized as; null asks about the
 * project's chats in general (see `TaskAccessSeed.id`). Chat-only kinds always
 * check membership of `taskId` itself.
 */
async function canReadReceipt(
  pool: PgPool,
  task: ReceiptTask,
  taskId: string,
  ctx: AuthContext,
  legacySeedId: string | null = taskId,
): Promise<boolean> {
  if (isChatOnlyKind(task)) {
    const flags = task.team_id
      ? await pool.query<{ feature_flags: unknown }>(
          `SELECT ${EFFECTIVE_TEAM_FEATURE_FLAGS_SQL} AS feature_flags FROM teams WHERE id=$1`,
          [task.team_id],
        )
      : null;
    if (!isChatV1Enabled(flags?.rows[0]?.feature_flags)) return false;
    const seed: ChatAccessSeed = {
      id: taskId,
      kind: task.kind,
      projectId: task.project_id,
      teamId: task.team_id,
      createdBy: task.created_by,
      parentTaskId: task.parent_task_id ?? null,
    };
    return canOpenChat(pool, seed, ctx);
  }
  return authorizeTaskAccess(
    pool,
    { id: legacySeedId, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
    ctx,
  );
}

export function createTaskReadReceiptRoutes(
  pool: PgPool,
  rateLimiters?: TaskReadReceiptRateLimiters,
  onChanged?: (userId: string) => Promise<void>,
  /** Receipts on group, DM and thread chats, so their "Seen" line updates live. */
  onChatSeen?: (chatIds: string[]) => Promise<void>,
) {
  async function markRead(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("task id must be a UUID");
    const input = parseTaskReadReceiptInput(
      await readJsonBody<unknown>(req, { maxBytes: TASK_READ_RECEIPT_MAX_BYTES }),
    );
    const userLimited = await rateLimiters?.user.check(ctx.userId);
    if (userLimited) return userLimited;
    const taskResult = await pool.query<{
      kind?: string;
      parent_task_id?: string | null;
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
      last_activity_at: Date | string;
    }>(
      `SELECT
         t.kind,
         t.parent_task_id,
         t.created_by,
         t.team_id,
         t.project_id,
         GREATEST(
           CASE WHEN t.kind IN ('dm','group_chat','thread') THEN t.last_activity_at ELSE t.updated_at END,
           CASE WHEN t.kind IN ('dm','group_chat','thread') THEN COALESCE((SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.task_id = t.id AND cm.kind = 'message'),t.updated_at) ELSE t.updated_at END,
           t.updated_at,
           COALESCE((SELECT MAX(tm.created_at) FROM task_messages tm WHERE tm.task_id = t.id), t.updated_at),
           COALESCE((
             SELECT MAX(GREATEST(
               COALESCE(r.updated_at, t.updated_at),
               COALESCE(r.ended_at, t.updated_at),
               COALESCE(r.started_at, t.updated_at)
             ))
             FROM runs r
             WHERE r.task_id = t.id
           ), t.updated_at),
           COALESCE((
             SELECT MAX(GREATEST(
               COALESCE(s.updated_at, t.updated_at),
               COALESCE(s.last_message_at, t.updated_at),
               COALESCE(am.created_at, t.updated_at)
             ))
             FROM agent_sessions s
             LEFT JOIN agent_messages am ON am.session_id = s.id
             WHERE s.task_id = t.id AND s.status != 'archived'
           ), t.updated_at)
         ) AS last_activity_at
       FROM tasks t
       WHERE t.id = $1`,
      [taskId],
    );
    const task = taskResult.rows[0];
    if (!task) throw new NotFoundError("task", "not_found");
    if (!(await canReadReceipt(pool, task, taskId, ctx))) {
      throw new ForbiddenError("You do not have access to this task");
    }
    if (new Date(input.activityAt).getTime() > new Date(task.last_activity_at).getTime()) {
      throw new ValidationError("activity_at cannot be newer than the task's latest activity");
    }
    const userTaskLimited = await rateLimiters?.userTask.check(`${ctx.userId}:${taskId}`);
    if (userTaskLimited) return userTaskLimited;

    const chatOnly = task.kind === "dm" || task.kind === "group_chat" || task.kind === "thread";
    await pool.query(
      `INSERT INTO chat_read_receipts (user_id, task_id, last_read_activity_at, viewed_at)
       VALUES ($1, $2, $3, ${chatOnly ? "GREATEST(clock_timestamp(), $3::timestamptz)" : "now()"})
       ON CONFLICT (user_id, task_id) DO UPDATE
       SET last_read_activity_at = GREATEST(chat_read_receipts.last_read_activity_at, EXCLUDED.last_read_activity_at),
           viewed_at = ${chatOnly ? "GREATEST(chat_read_receipts.viewed_at, EXCLUDED.viewed_at)" : "now()"}`,
      [ctx.userId, taskId, input.activityAt],
    );
    await onChanged?.(ctx.userId);
    if (chatOnly) await onChatSeen?.([taskId]);
    return new Response(null, { status: 204 });
  }

  async function markUnread(_req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    if (!isValidUUID(taskId)) throw new ValidationError("task id must be a UUID");
    const userLimited = await rateLimiters?.user.check(ctx.userId);
    if (userLimited) return userLimited;
    const taskResult = await pool.query<{
      kind?: string;
      parent_task_id?: string | null;
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
    }>(`SELECT t.kind, t.parent_task_id, t.created_by, t.team_id, t.project_id FROM tasks t WHERE t.id = $1`, [taskId]);
    const task = taskResult.rows[0];
    if (!task) throw new NotFoundError("task", "not_found");
    if (!(await canReadReceipt(pool, task, taskId, ctx))) {
      throw new ForbiddenError("You do not have access to this task");
    }
    const userTaskLimited = await rateLimiters?.userTask.check(`${ctx.userId}:${taskId}`);
    if (userTaskLimited) return userTaskLimited;

    await pool.query(`DELETE FROM chat_read_receipts WHERE user_id = $1 AND task_id = $2`, [ctx.userId, taskId]);
    await onChanged?.(ctx.userId);
    return new Response(null, { status: 204 });
  }

  /**
   * "Mark all read" acknowledges a screenful of chats in one request. Sending
   * one POST per chat would spend the per-user receipt budget within a single
   * tap and leave the overflow rejected, so the whole batch travels together
   * and costs exactly one slot. Each row is still authorized on its own, and
   * the stored time is clamped to the task's real latest activity.
   */
  async function markManyRead(req: Request, ctx: AuthContext): Promise<Response> {
    const input = parseTaskReadReceiptBatchInput(
      await readJsonBody<unknown>(req, { maxBytes: TASK_READ_RECEIPT_BATCH_MAX_BYTES }),
    );
    const userLimited = await rateLimiters?.user.check(ctx.userId);
    if (userLimited) return userLimited;

    const taskIds = input.receipts.map((receipt) => receipt.taskId);
    const taskRows = await pool.query<{
      id: string;
      kind?: string;
      parent_task_id?: string | null;
      created_by: string | null;
      team_id: string | null;
      project_id: string | null;
      last_activity_at: Date | string;
    }>(
      `SELECT
         t.id,
         t.kind,
         t.parent_task_id,
         t.created_by,
         t.team_id,
         t.project_id,
         GREATEST(
           CASE WHEN t.kind IN ('dm','group_chat','thread') THEN t.last_activity_at ELSE t.updated_at END,
           CASE WHEN t.kind IN ('dm','group_chat','thread') THEN COALESCE((SELECT MAX(cm.created_at) FROM chat_messages cm WHERE cm.task_id = t.id AND cm.kind = 'message'),t.updated_at) ELSE t.updated_at END,
           t.updated_at,
           COALESCE((SELECT MAX(tm.created_at) FROM task_messages tm WHERE tm.task_id = t.id), t.updated_at),
           COALESCE((
             SELECT MAX(GREATEST(
               COALESCE(r.updated_at, t.updated_at),
               COALESCE(r.ended_at, t.updated_at),
               COALESCE(r.started_at, t.updated_at)
             ))
             FROM runs r
             WHERE r.task_id = t.id
           ), t.updated_at),
           COALESCE((
             SELECT MAX(GREATEST(
               COALESCE(s.updated_at, t.updated_at),
               COALESCE(s.last_message_at, t.updated_at),
               COALESCE(am.created_at, t.updated_at)
             ))
             FROM agent_sessions s
             LEFT JOIN agent_messages am ON am.session_id = s.id
             WHERE s.task_id = t.id AND s.status != 'archived'
           ), t.updated_at)
         ) AS last_activity_at
       FROM tasks t
       WHERE t.id = ANY($1::uuid[])`,
      [taskIds],
    );
    const byId = new Map(taskRows.rows.map((row) => [row.id, row]));

    // Legacy authorization can share a project/creator verdict. Chat-only kinds
    // require their own membership verdict, so key those by id. Resolve the
    // distinct checks concurrently to keep large batches bounded.
    const seedKey = (task: ReceiptTask) =>
      task.kind === "dm" || task.kind === "group_chat" || task.kind === "thread"
        ? `${task.kind}:${task.id}`
        : `${task.created_by ?? ""}|${task.team_id ?? ""}|${task.project_id ?? ""}`;
    const seeds = new Map<string, ReceiptTask>();
    for (const receipt of input.receipts) {
      const task = byId.get(receipt.taskId);
      if (task) seeds.set(seedKey(task), task);
    }
    // `id: null` asks about the project's chats in general; only a talent on the
    // Marketplace grant alone is refused that, and their chats are then checked one by one.
    const verdicts = await Promise.all(
      [...seeds].map(async ([key, task]) => {
        const allowed = await canReadReceipt(pool, task, task.id ?? "", ctx, null);
        return [key, allowed] as const;
      }),
    );
    const accessBySeed = new Map(verdicts);
    const perChat = new Map(
      await Promise.all(
        input.receipts.flatMap((receipt) => {
          const task = byId.get(receipt.taskId);
          // A chat-only kind already has its own per-id membership verdict.
          if (!task?.project_id || isChatOnlyKind(task) || accessBySeed.get(seedKey(task))) return [];
          return [
            (async () =>
              [
                receipt.taskId,
                await authorizeTaskAccess(
                  pool,
                  { id: receipt.taskId, createdBy: task.created_by, teamId: task.team_id, projectId: task.project_id },
                  ctx,
                ),
              ] as const)(),
          ];
        }),
      ),
    );

    const acceptedIds: string[] = [];
    const acceptedTimes: string[] = [];
    const chatOnlyIds: string[] = [];
    for (const receipt of input.receipts) {
      const task = byId.get(receipt.taskId);
      if (!task) continue;
      if (!accessBySeed.get(seedKey(task)) && !perChat.get(receipt.taskId)) continue;
      const latestMs = new Date(task.last_activity_at).getTime();
      const requestedMs = new Date(receipt.activityAt).getTime();
      acceptedIds.push(receipt.taskId);
      if (task.kind === "dm" || task.kind === "group_chat" || task.kind === "thread") chatOnlyIds.push(receipt.taskId);
      acceptedTimes.push(requestedMs > latestMs ? new Date(latestMs).toISOString() : receipt.activityAt);
    }

    if (acceptedIds.length > 0) {
      await pool.query(
        `INSERT INTO chat_read_receipts (user_id, task_id, last_read_activity_at, viewed_at)
         SELECT $1, entry.task_id, entry.activity_at, CASE WHEN entry.task_id=ANY($4::uuid[]) THEN GREATEST(clock_timestamp(), entry.activity_at) ELSE now() END
         FROM unnest($2::uuid[], $3::timestamptz[]) AS entry(task_id, activity_at)
         ON CONFLICT (user_id, task_id) DO UPDATE
         SET last_read_activity_at = GREATEST(chat_read_receipts.last_read_activity_at, EXCLUDED.last_read_activity_at),
             viewed_at = CASE WHEN EXCLUDED.task_id=ANY($4::uuid[]) THEN GREATEST(chat_read_receipts.viewed_at, EXCLUDED.viewed_at) ELSE now() END`,
        [ctx.userId, acceptedIds, acceptedTimes, chatOnlyIds],
      );
    }

    if (acceptedIds.length) await onChanged?.(ctx.userId);
    if (chatOnlyIds.length) await onChatSeen?.(chatOnlyIds);
    return new Response(
      JSON.stringify({ accepted: acceptedIds.length, skipped: input.receipts.length - acceptedIds.length }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  return { markRead, markUnread, markManyRead };
}
