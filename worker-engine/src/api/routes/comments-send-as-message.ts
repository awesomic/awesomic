import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import {
  type AgentSessionStore,
  type claimAgentSessionForTurn,
  releaseAgentSessionTurnClaim,
} from "@/agent/session.ts";
import { seedWorkspaceFromTask } from "@/agent/workspace-seed.ts";
import { startCommentAgentTurn } from "@/api/lib/comment-turn-start.ts";
import { authorizeStudioMediaPolicy } from "@/api/lib/studio-media-policy.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { requireRunAccess } from "@/api/middleware/require-owner.ts";
import { jsonResponse } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { isValidUUID, NotFoundError, ValidationError } from "@/shared/index.ts";
import type { AgentEventEnvelope, AgentProviderId, MessageAuthorPayload } from "@/shared/types/events.ts";
import type { AgentMessageQueue } from "./agent-message.ts";

interface CommentRow {
  id: string;
  run_id: string;
  task_id: string;
  text: string;
  x: number | null;
  y: number | null;
  viewport: string | null;
  target_artifact_phase: string | null;
  page_slug: string | null;
  agent_provider: AgentProviderId;
  team_id: string | null;
  project_id: string | null;
}

export function createCommentSendAsMessageHandler(
  pool: PgPool,
  store: AgentSessionStore,
  queue: AgentMessageQueue,
  bus: ChatEventBus,
  options: {
    artifactsRoot?: string;
    seedWorkspace?: typeof seedWorkspaceFromTask;
    claimSession?: typeof claimAgentSessionForTurn;
    releaseClaim?: typeof releaseAgentSessionTurnClaim;
    billingService?: Pick<BillingService, "checkQuota">;
  } = {},
) {
  return async function handleCommentSendAsMessage(
    req: Request,
    commentId: string,
    ctx: AuthContext,
  ): Promise<Response> {
    if (!isValidUUID(commentId)) throw new ValidationError("comment_id must be a valid UUID");
    const result = await pool.query<CommentRow>(
      `SELECT c.id, c.run_id, r.task_id, c.text, c.x, c.y, c.viewport, c.target_artifact_phase, c.page_slug,
              t.agent_provider, t.team_id, t.project_id
         FROM element_comments c
         JOIN runs r ON r.id = c.run_id
         JOIN tasks t ON t.id = r.task_id
        WHERE c.id = $1`,
      [commentId],
    );
    const comment = result.rows[0];
    if (!comment) throw new NotFoundError("Comment", commentId);
    await requireRunAccess(pool, comment.run_id, ctx, "edit");
    // The sender's paying team governs the turn: quota, media and model policy.
    const payerTeamId = await resolveTurnPayerTeamId(
      pool,
      { taskId: comment.task_id, teamId: comment.team_id },
      ctx.userId,
    );
    const studioMediaPolicy = await authorizeStudioMediaPolicy(
      options.billingService,
      ctx.userId,
      payerTeamId,
      comment.task_id,
    );

    const body = await req.json().catch(() => ({}));
    const requestedProvider =
      body &&
      typeof body === "object" &&
      ((body as Record<string, unknown>).provider === "claude" ||
        (body as Record<string, unknown>).provider === "codex" ||
        (body as Record<string, unknown>).provider === "opencode")
        ? ((body as Record<string, unknown>).provider as AgentProviderId)
        : comment.agent_provider;

    const artifactsRoot = options.artifactsRoot ?? resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
    const target = comment.page_slug ? `${comment.page_slug}.html` : "index.html";
    const coords =
      comment.x !== null && comment.y !== null ? `${Math.round(comment.x)},${Math.round(comment.y)}` : "unknown";
    const viewport = comment.viewport ? ` ${comment.viewport}` : "";
    const content = `[Comment at ${coords} on ${target}${viewport}]: "${comment.text}"`;
    // Admit first: a refused selection must not rewrite the task's stored
    // provider or claim a session on the way to being rejected.
    const turnId = randomUUID();
    const turn = await startCommentAgentTurn(pool, bus, {
      actor: ctx,
      taskId: comment.task_id,
      teamId: payerTeamId,
      projectId: comment.project_id,
      requestedProvider,
      prompt: content,
      artifactsRoot,
      studioMediaPolicy,
      ...(options.claimSession ? { claimSession: options.claimSession } : {}),
      turnId,
    });
    const session = turn.session;

    try {
      // Inside the claim's cleanup, because the claim is already committed: a
      // failure here without a release would leave the task queued forever and
      // every later send answering busy.
      if (requestedProvider !== comment.agent_provider) {
        // The user's ACTUAL selection, never the post-routing provider: Cursor-first
        // routing is per-turn and must not rewrite the task's stored default.
        await pool.query(`UPDATE tasks SET agent_provider = $1, updated_at = now() WHERE id = $2`, [
          requestedProvider,
          comment.task_id,
        ]);
      }
      await (options.seedWorkspace ?? seedWorkspaceFromTask)(pool, {
        taskId: comment.task_id,
        sessionId: session.id,
        cwdPath: session.cwd_path,
        artifactsRoot,
        fallbackBrief: comment.text,
        // A Drive project's host folder never reaches the Drive: seed no Files copy there.
        projectTreeOnDrive: comment.project_id ? await isProjectFilesWriteOnDrive(comment.project_id) : false,
      });
      const envelope: AgentEventEnvelope = {
        id: turnId,
        session_id: session.id,
        seq: (await store.latestSeq(session.id)) + 1,
        role: "user",
        message_type: "message",
        content: {
          type: "message",
          role: "user",
          text: content,
          author: authorFromContext(ctx),
          ...turn.messageExecutionContext,
        },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      };
      await store.appendMessage(envelope);
      bus.publish(envelope);
      await queue.enqueueAgentTurn({
        sessionId: session.id,
        taskId: comment.task_id,
        messageId: envelope.id,
        actorUserId: ctx.userId,
        requestedProvider,
        model: turn.model,
        ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
      });
      return jsonResponse({ sessionId: session.id, messageId: envelope.id, taskId: comment.task_id }, 202);
    } catch (err) {
      await (options.releaseClaim ?? releaseAgentSessionTurnClaim)(pool, turn.releaseToken).catch(() => {});
      throw err;
    }
  };
}

function authorFromContext(ctx: AuthContext): MessageAuthorPayload {
  return {
    id: ctx.userId,
    email: ctx.email,
    name: ctx.name,
    avatarUrl: ctx.avatarUrl ?? null,
  };
}
