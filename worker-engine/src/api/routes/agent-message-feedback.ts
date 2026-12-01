/**
 * Thumbs up / down on an assistant reply that carries a result card.
 *
 * A vote is the voter's own: one per person and reply, replaced by the next
 * vote and removed by taking it back. It changes nothing for the chat; it only
 * lets the team see which results people like. The reply's result kind is read
 * from the stored message here, never from the request, and a reply with no
 * result card is not votable. Only someone who can edit the chat votes, as the
 * card hides the buttons from viewers.
 */

import { readTurnResult } from "@/agent/turn-result.ts";
import type { AuthContext, AuthHandler } from "@/api/middleware/auth.ts";
import { withErrorHandler } from "@/api/middleware/error-handler.ts";
import { requireAgentSessionEditor, requireTaskViewer } from "@/api/middleware/require-owner.ts";
import type { RouteEntry } from "@/api/route-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { PgPool } from "@/db/pool.ts";
import { ForbiddenError, NotFoundError, ValidationError } from "@/shared/errors.ts";

export const AGENT_MESSAGE_FEEDBACK_VOTES = ["up", "down"] as const;
export type AgentMessageFeedbackVote = (typeof AGENT_MESSAGE_FEEDBACK_VOTES)[number];

export const AGENT_MESSAGE_FEEDBACK_ROUTE_PATH = "/agent/messages/:id(uuid)/feedback";
export const AGENT_TASK_FEEDBACK_ROUTE_PATH = "/agent/tasks/:taskId(uuid)/feedback";

export function parseFeedbackVote(raw: Record<string, unknown>): AgentMessageFeedbackVote {
  const unknown = Object.keys(raw).find((key) => key !== "vote");
  if (unknown) throw new ValidationError(`Unknown field: ${unknown}`, { [unknown]: "unknown field" });
  const { vote } = raw;
  if (vote !== "up" && vote !== "down") throw new ValidationError("vote must be up or down", { vote: "invalid" });
  return vote;
}

interface VotableMessageRow {
  session_id: string;
  content: unknown;
}

export function createAgentMessageFeedbackHandlers(pool: PgPool) {
  /** The reply's session and result kind, after the voter is proven allowed to vote on it. */
  async function resolveVotableReply(messageId: string, ctx: AuthContext): Promise<{ kind: string }> {
    const row = (
      await pool.query<VotableMessageRow>(
        `SELECT session_id, content
           FROM agent_messages
          WHERE id = $1 AND role = 'assistant' AND message_type = 'message' AND subagent_id IS NULL`,
        [messageId],
      )
    ).rows[0];
    const result = row ? readTurnResult(typeof row.content === "string" ? safeParse(row.content) : row.content) : null;
    if (!row || !result) throw new NotFoundError("result", messageId);
    // A reply the voter may not edit is the same 404 as a missing one.
    await requireAgentSessionEditor(pool, row.session_id, ctx).catch((error: unknown) => {
      throw error instanceof ForbiddenError ? new NotFoundError("result", messageId) : error;
    });
    return { kind: result.kind };
  }

  async function put(req: Request, ctx: AuthContext, messageId: string): Promise<Response> {
    const vote = parseFeedbackVote(await readJsonBody(req, { maxBytes: 512 }));
    const { kind } = await resolveVotableReply(messageId, ctx);
    await pool.query(
      `INSERT INTO agent_message_feedback (message_id, user_id, vote, result_kind)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (message_id, user_id)
       DO UPDATE SET vote = EXCLUDED.vote, result_kind = EXCLUDED.result_kind, updated_at = NOW()`,
      [messageId, ctx.userId, vote, kind],
    );
    return jsonResponse({ message_id: messageId, vote });
  }

  async function remove(_req: Request, ctx: AuthContext, messageId: string): Promise<Response> {
    await resolveVotableReply(messageId, ctx);
    await pool.query(`DELETE FROM agent_message_feedback WHERE message_id = $1 AND user_id = $2`, [
      messageId,
      ctx.userId,
    ]);
    return jsonResponse({ message_id: messageId, vote: null });
  }

  /** The caller's own votes in one chat, so a reloaded card shows what they chose. */
  async function listForTask(_req: Request, ctx: AuthContext, taskId: string): Promise<Response> {
    await requireTaskViewer(pool, taskId, ctx);
    const result = await pool.query<{ message_id: string; vote: AgentMessageFeedbackVote }>(
      `SELECT f.message_id, f.vote
         FROM agent_message_feedback f
         JOIN agent_messages m ON m.id = f.message_id
         JOIN agent_sessions s ON s.id = m.session_id
        WHERE s.task_id = $1 AND f.user_id = $2`,
      [taskId, ctx.userId],
    );
    return jsonResponse({ votes: result.rows });
  }

  return { put, remove, listForTask };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createAgentMessageFeedbackRouteEntries(deps: {
  pool: PgPool;
  withAuth: (handler: AuthHandler) => (req: Request) => Promise<Response>;
}): RouteEntry<AuthContext>[] {
  const handlers = createAgentMessageFeedbackHandlers(deps.pool);
  const auth = (handler: AuthHandler) => withErrorHandler(deps.withAuth(handler));
  return [
    {
      id: "agent.message-feedback.put",
      method: "PUT",
      path: AGENT_MESSAGE_FEEDBACK_ROUTE_PATH,
      access: "auth",
      handler: (req, routeCtx) => auth((authedReq, ctx) => handlers.put(authedReq, ctx, routeCtx.params.id ?? ""))(req),
    },
    {
      id: "agent.message-feedback.delete",
      method: "DELETE",
      path: AGENT_MESSAGE_FEEDBACK_ROUTE_PATH,
      access: "auth",
      handler: (req, routeCtx) =>
        auth((authedReq, ctx) => handlers.remove(authedReq, ctx, routeCtx.params.id ?? ""))(req),
    },
    {
      id: "agent.task-feedback.list",
      method: "GET",
      path: AGENT_TASK_FEEDBACK_ROUTE_PATH,
      access: "auth",
      handler: (req, routeCtx) =>
        auth((authedReq, ctx) => handlers.listForTask(authedReq, ctx, routeCtx.params.taskId ?? ""))(req),
    },
  ];
}
