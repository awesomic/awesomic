/**
 * v2 task-scoped comments.
 *
 * CRUD is task-owned (`/agent/tasks/:task_id/comments`,
 * `/agent/comments/:comment_id`) and comment → agent-message uses the same
 * session queue path as POST /agent/message.
 */

import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { recordAgentSeedFileUsage } from "@/agent/file-usage-provenance.ts";
import {
  type AgentSessionStore,
  type claimAgentSessionForTurn,
  releaseAgentSessionTurnClaim,
} from "@/agent/session.ts";
import { seedWorkspaceFromTask } from "@/agent/workspace-seed.ts";
import { type AgentMessageMentionHook, notifyUserMessageMentions } from "@/api/lib/agent-message-effects.ts";
import { findOutsiderCommentIds } from "@/api/lib/comment-outsiders.ts";
import {
  batchCommentMessageContent,
  commentMessageContent,
  commentMessageWithPrompt,
  commentTarget,
} from "@/api/lib/comment-prompt.ts";
import { startCommentAgentTurn } from "@/api/lib/comment-turn-start.ts";
import { authorizeStudioMediaPolicy } from "@/api/lib/studio-media-policy.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  requireCommentEditor,
  requireCommentResolver,
  requireCommentsEditor,
  requireCommentsResolver,
  requireTaskEditor,
  requireTaskViewer,
} from "@/api/middleware/require-owner.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import type { BillingService } from "@/billing/billing-service.ts";
import { resolveTurnPayerTeamId } from "@/billing/turn-payer-team.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { assertAgentTaskSource, type TaskSource } from "@/marketplace/source-guard.ts";
import { isProjectFilesWriteOnDrive } from "@/project-files/drive-write-through.ts";
import type { TaskAccessSeed } from "@/projects/collaboration.ts";
import { ARTIFACT_PATHS } from "@/shared/artifact-paths.ts";
import { isValidUUID, NotFoundError, normalizePageSlug, ValidationError } from "@/shared/index.ts";
import type {
  AgentEventEnvelope,
  AgentProviderId,
  CommentRefPayload,
  MessageAuthorPayload,
} from "@/shared/types/events.ts";
import type { AgentMessageQueue } from "./agent-message.ts";

type CommentStatus = "open" | "in_progress" | "resolved";
type CommentViewport = "desktop" | "tablet" | "mobile";
type CommentScope = "page" | "shared";

interface CommentTurnStartOptions {
  artifactsRoot?: string;
  seedWorkspace?: typeof seedWorkspaceFromTask;
  claimSession?: typeof claimAgentSessionForTurn;
  releaseClaim?: typeof releaseAgentSessionTurnClaim;
  billingService?: Pick<BillingService, "checkQuota">;
}

interface AgentCommentRow {
  id: string;
  task_id: string;
  session_id: string | null;
  source_comment_id: string | null;
  source_run_id: string | null;
  run_id: string | null;
  step_id: string;
  text: string;
  status: CommentStatus;
  node_id: string | null;
  x: number | null;
  y: number | null;
  viewport: CommentViewport;
  artifact_version: number | null;
  author: string | null;
  created_at: Date;
  updated_at: Date;
  target_path: string | null;
  target_artifact_run_id: string | null;
  target_artifact_phase: string | null;
  page_slug: string | null;
  scope: CommentScope;
  author_id: string | null;
  author_detached_reason: "account_deleted" | null;
  parent_comment_id: string | null;
  deleted_at: Date | null;
  anchor_quote: string | null;
  anchor_prefix: string | null;
  anchor_suffix: string | null;
}

interface CreateCommentBody {
  sessionId: string | null;
  stepId: string;
  text: string;
  artifactVersion: number | null;
  nodeId: string | null;
  x: number | null;
  y: number | null;
  author: string | null;
  viewport: CommentViewport;
  targetPath: string;
  targetArtifactRunId: string | null;
  targetArtifactPhase: string | null;
  pageSlug: string;
  scope: CommentScope;
  parentCommentId: string | null;
  /** The passage of a Markdown document the comment sits on; null for a pin. */
  anchor: TextQuoteAnchor | null;
}

interface TextQuoteAnchor {
  quote: string;
  prefix: string;
  suffix: string;
}

interface UpdateCommentBody {
  status?: CommentStatus;
  text?: string;
}

interface CommentSendRow {
  id: string;
  task_id: string;
  author_id: string | null;
  guest_id: string | null;
  text: string;
  x: number | null;
  y: number | null;
  viewport: string | null;
  target_path: string | null;
  page_slug: string | null;
  anchor_quote: string | null;
  agent_provider: AgentProviderId;
  created_by: string | null;
  team_id: string | null;
  project_id: string | null;
  source: TaskSource;
}

const TASK_COMMENTS_RE = /^\/agent\/tasks\/([^/]+)\/comments$/i;
const TASK_COMMENTS_BULK_RE = /^\/agent\/tasks\/([^/]+)\/comments\/bulk$/i;
const COMMENT_RE = /^\/agent\/comments\/([^/]+)$/i;
const VALID_BULK_ACTIONS: ReadonlySet<string> = new Set(["resolve", "delete"]);
const VALID_COMMENT_STATUSES: ReadonlySet<string> = new Set(["open", "in_progress", "resolved"]);
const VALID_VIEWPORTS: ReadonlySet<string> = new Set(["desktop", "tablet", "mobile"]);
const VALID_SCOPES: ReadonlySet<string> = new Set(["page", "shared"]);

export function createAgentCommentsHandler(pool: PgPool, projectEvents?: ProjectEventBus) {
  // Push a lightweight "comments changed" ping on the task's project SSE channel
  // so other viewers' awareness (unread dot, feedback cards, pins) updates live
  // without a reload. Carries only the task id — clients refetch through the
  // authed list route, so no comment content rides the (project-broad) channel.
  async function notifyCommentChange(taskId: string): Promise<void> {
    if (!projectEvents) return;
    const r = await pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [taskId]);
    const projectId = r.rows[0]?.project_id;
    if (projectId) await projectEvents.publish(projectId, { type: "comment", payload: { task_id: taskId } });
  }

  async function handle(req: Request, ctx: AuthContext): Promise<Response> {
    const path = new URL(req.url).pathname;
    const bulkMatch = TASK_COMMENTS_BULK_RE.exec(path);
    if (bulkMatch) {
      const taskId = validateUuid(bulkMatch[1] ?? "", "task_id");
      if (req.method === "POST") return bulkComments(req, taskId, ctx);
    }
    const taskMatch = TASK_COMMENTS_RE.exec(path);
    if (taskMatch) {
      const taskId = validateUuid(taskMatch[1] ?? "", "task_id");
      if (req.method === "GET") return listComments(req, taskId, ctx);
      if (req.method === "POST") return createComment(req, taskId, ctx);
    }
    const commentMatch = COMMENT_RE.exec(path);
    if (commentMatch) {
      const commentId = validateUuid(commentMatch[1] ?? "", "comment_id");
      if (req.method === "PATCH") return updateComment(req, commentId, ctx);
      if (req.method === "DELETE") return deleteComment(commentId, ctx);
    }
    throw new NotFoundError("Route", path);
  }

  async function listComments(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    const url = new URL(req.url);
    const sessionId = optionalUuid(url.searchParams.get("session_id"), "session_id");
    await requireTaskViewer(pool, taskId, ctx);
    if (sessionId) await requireSessionBelongsToTask(pool, taskId, sessionId);

    const result = await pool.query<AgentCommentRow>(
      `${COMMENT_SELECT}
       WHERE c.task_id = $1
         AND c.deleted_at IS NULL
         AND ($2::uuid IS NULL OR c.session_id = $2::uuid)
       ORDER BY c.created_at ASC, c.id ASC`,
      [taskId, sessionId],
    );
    return jsonResponse(result.rows);
  }

  async function createComment(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    // Feedback is a view-level action: viewers comment, editors send comments to the agent.
    await requireTaskViewer(pool, taskId, ctx);
    const body = validateCreateBody(await readJsonBody<unknown>(req), ctx);
    if (body.sessionId) await requireSessionBelongsToTask(pool, taskId, body.sessionId);
    if (body.parentCommentId) await requireParentBelongsToTask(pool, taskId, body.parentCommentId);

    const result = await pool.query<AgentCommentRow>(
      `INSERT INTO agent_task_comments (
         task_id,
         session_id,
         step_id,
         artifact_version,
         node_id,
         x,
         y,
         text,
         author,
         author_id,
         parent_comment_id,
         viewport,
         target_path,
         target_artifact_run_id,
         target_artifact_phase,
         page_slug,
         scope,
         anchor_quote,
         anchor_prefix,
         anchor_suffix
       )
       VALUES ($1, $2, $3, COALESCE($4, 1), $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       RETURNING ${RETURNING_COLUMNS}`,
      [
        taskId,
        body.sessionId,
        body.stepId,
        body.artifactVersion,
        body.nodeId,
        body.x,
        body.y,
        body.text,
        body.author,
        ctx.userId || null,
        body.parentCommentId,
        body.viewport,
        body.targetPath,
        body.targetArtifactRunId,
        body.targetArtifactPhase,
        body.pageSlug,
        body.scope,
        body.anchor?.quote ?? null,
        body.anchor?.prefix ?? null,
        body.anchor?.suffix ?? null,
      ],
    );
    await notifyCommentChange(taskId);
    return jsonResponse(result.rows[0], 201);
  }

  async function updateComment(req: Request, commentId: string, ctx: AuthContext): Promise<Response> {
    const body = validateUpdateBody(await readJsonBody<unknown>(req));
    // Editing text is author/admin-only; changing status (resolve / reopen) also
    // allows the generation owner. A request carrying both must satisfy both.
    if (body.text !== undefined) await requireCommentEditor(pool, commentId, ctx);
    if (body.status !== undefined) await requireCommentResolver(pool, commentId, ctx);

    const result = await pool.query<AgentCommentRow>(
      `UPDATE agent_task_comments
          SET text = COALESCE($2, text),
              status = COALESCE($3, status),
              resolved_at = CASE
                WHEN $3 = 'resolved' THEN COALESCE(resolved_at, now())
                WHEN $3 IS NOT NULL THEN NULL
                ELSE resolved_at
              END
        WHERE id = $1 AND deleted_at IS NULL
        RETURNING ${RETURNING_COLUMNS}`,
      [commentId, body.text ?? null, body.status ?? null],
    );
    if (!result.rows[0]) throw new NotFoundError("Comment", commentId);
    await notifyCommentChange(result.rows[0].task_id);
    return jsonResponse(result.rows[0]);
  }

  async function deleteComment(commentId: string, ctx: AuthContext): Promise<Response> {
    await requireCommentEditor(pool, commentId, ctx);
    // Soft-delete: keep the row (and any threaded replies) for history; the list
    // query filters `deleted_at IS NULL`.
    const result = await pool.query<{ task_id: string }>(
      `UPDATE agent_task_comments SET deleted_at = now() WHERE id = $1 AND deleted_at IS NULL RETURNING task_id`,
      [commentId],
    );
    if (result.rows[0]) await notifyCommentChange(result.rows[0].task_id);
    return jsonResponse({ deleted: true });
  }

  async function bulkComments(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    // Same task access as commenting; the per-comment author checks below decide the rest.
    await requireTaskViewer(pool, taskId, ctx);
    const { ids, action } = validateBulkBody(await readJsonBody<unknown>(req));
    await requireCommentsBelongToTask(pool, taskId, ids);

    // Authorize the whole set in one query (membership already verified above),
    // then apply the action in one statement — not 2N round-trips per id.
    let affected = 0;
    if (action === "resolve") {
      await requireCommentsResolver(pool, ids, ctx);
      const r = await pool.query(
        `UPDATE agent_task_comments
            SET status = 'resolved', resolved_at = COALESCE(resolved_at, now())
          WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
        [ids],
      );
      affected = r.rowCount ?? 0;
    } else {
      await requireCommentsEditor(pool, ids, ctx);
      const r = await pool.query(
        `UPDATE agent_task_comments SET deleted_at = now() WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`,
        [ids],
      );
      affected = r.rowCount ?? 0;
    }
    if (affected > 0) await notifyCommentChange(taskId);
    return jsonResponse({ action, affected });
  }

  return { handle };
}

export function createAgentCommentSendAsMessageHandler(
  pool: PgPool,
  store: AgentSessionStore,
  queue: AgentMessageQueue,
  bus: ChatEventBus,
  options: CommentTurnStartOptions = {},
) {
  return async function handleCommentSendAsMessage(
    req: Request,
    commentId: string,
    ctx: AuthContext,
  ): Promise<Response> {
    validateUuid(commentId, "comment_id");
    const result = await pool.query<CommentSendRow>(
      `SELECT c.id, c.task_id, c.author_id, c.guest_id, c.text, c.x, c.y, c.viewport, c.target_path, c.page_slug,
              c.anchor_quote, t.agent_provider, t.created_by, t.team_id, t.project_id, t.source
         FROM agent_task_comments c
         JOIN tasks t ON t.id = c.task_id
        WHERE c.id = $1`,
      [commentId],
    );
    const comment = result.rows[0];
    if (!comment) throw new NotFoundError("Comment", commentId);
    await requireTaskEditor(pool, comment.task_id, ctx);
    assertAgentTaskSource(comment.source, "start an AI agent session");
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
    const requestedProvider = readProvider(body) ?? comment.agent_provider ?? "claude";
    const artifactsRoot = options.artifactsRoot ?? resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
    const outsiders = await findOutsiderCommentIds(pool, taskAccessSeed(comment), [comment]);
    const text = commentMessageContent(comment, outsiders);
    // Admit first: a refused selection must not rewrite the task's stored
    // provider or claim a session on the way to being rejected.
    const turnId = randomUUID();
    const turn = await startCommentAgentTurn(pool, bus, {
      actor: ctx,
      taskId: comment.task_id,
      teamId: payerTeamId,
      projectId: comment.project_id,
      requestedProvider,
      prompt: text,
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
      const workspace = await (options.seedWorkspace ?? seedWorkspaceFromTask)(pool, {
        taskId: comment.task_id,
        sessionId: session.id,
        cwdPath: session.cwd_path,
        artifactsRoot,
        fallbackBrief: comment.text,
        // A Drive project's host folder never reaches the Drive: seed no Files copy there.
        projectTreeOnDrive: comment.project_id ? await isProjectFilesWriteOnDrive(comment.project_id) : false,
      });
      await recordAgentSeedFileUsage(pool, {
        taskId: comment.task_id,
        sessionId: session.id,
        provenance: workspace.provenance,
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
          text,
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

/**
 * Batched Send-to-AI: one agent turn that addresses N pins together. Marks every
 * targeted comment `in_progress`, embeds the pin refs in the message envelope
 * (so the chat renders clickable tag-chips and the agent prompt sees each pin's
 * coordinates/context), and enqueues a single turn. A single-element array is
 * just the degenerate batch.
 */
export function createAgentCommentsBatchSendHandler(
  pool: PgPool,
  store: AgentSessionStore,
  queue: AgentMessageQueue,
  bus: ChatEventBus,
  options: CommentTurnStartOptions & { onUserMessageMentions?: AgentMessageMentionHook } = {},
) {
  return async function handleBatchSend(req: Request, taskId: string, ctx: AuthContext): Promise<Response> {
    await requireTaskEditor(pool, taskId, ctx);
    const { commentIds, provider: bodyProvider, message } = validateBatchSendBody(await readJsonBody<unknown>(req));

    const result = await pool.query<CommentSendRow>(
      `SELECT c.id, c.task_id, c.author_id, c.guest_id, c.text, c.x, c.y, c.viewport, c.target_path, c.page_slug,
              c.anchor_quote, t.agent_provider, t.created_by, t.team_id, t.project_id, t.source
         FROM agent_task_comments c
         JOIN tasks t ON t.id = c.task_id
        WHERE c.task_id = $1 AND c.deleted_at IS NULL AND c.id = ANY($2::uuid[])
        ORDER BY c.created_at ASC, c.id ASC`,
      [taskId, commentIds],
    );
    const comments = result.rows;
    if (comments.length !== commentIds.length) {
      throw new ValidationError("All comment_ids must reference live comments on this task");
    }
    const taskSource = comments[0]?.source;
    if (taskSource) assertAgentTaskSource(taskSource, "start an AI agent session");
    // The sender's paying team governs the turn: quota, media and model policy.
    const first = comments[0];
    const payerTeamId = first
      ? await resolveTurnPayerTeamId(pool, { taskId: first.task_id, teamId: first.team_id }, ctx.userId)
      : null;
    const studioMediaPolicy = await authorizeStudioMediaPolicy(options.billingService, ctx.userId, payerTeamId, taskId);

    const taskProvider = comments[0]?.agent_provider ?? "claude";
    const requestedProvider = bodyProvider ?? taskProvider;
    const artifactsRoot = options.artifactsRoot ?? resolve(process.cwd(), ARTIFACT_PATHS.ROOT_DIR);
    const outsiders = comments[0]
      ? await findOutsiderCommentIds(pool, taskAccessSeed(comments[0]), comments)
      : new Set<string>();
    const text = message
      ? commentMessageWithPrompt(message, comments, outsiders)
      : batchCommentMessageContent(comments, outsiders);
    // Admit first: a refused selection must not rewrite the task's stored
    // provider or claim a session on the way to being rejected.
    const turnId = randomUUID();
    const turn = await startCommentAgentTurn(pool, bus, {
      actor: ctx,
      taskId,
      teamId: payerTeamId,
      projectId: comments[0]?.project_id ?? null,
      requestedProvider,
      prompt: text,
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
      if (requestedProvider !== taskProvider) {
        // The user's ACTUAL selection, never the post-routing provider: Cursor-first
        // routing is per-turn and must not rewrite the task's stored default.
        await pool.query(`UPDATE tasks SET agent_provider = $1, updated_at = now() WHERE id = $2`, [
          requestedProvider,
          taskId,
        ]);
      }
      const workspace = await (options.seedWorkspace ?? seedWorkspaceFromTask)(pool, {
        taskId,
        sessionId: session.id,
        cwdPath: session.cwd_path,
        artifactsRoot,
        fallbackBrief: comments[0]?.text ?? "",
        projectTreeOnDrive: comments[0]?.project_id ? await isProjectFilesWriteOnDrive(comments[0].project_id) : false,
      });
      await recordAgentSeedFileUsage(pool, { taskId, sessionId: session.id, provenance: workspace.provenance });
      const envelope: AgentEventEnvelope = {
        id: turnId,
        session_id: session.id,
        seq: (await store.latestSeq(session.id)) + 1,
        role: "user",
        message_type: "message",
        content: {
          type: "message",
          role: "user",
          text,
          author: authorFromContext(ctx),
          comments: comments.map(toCommentRefPayload),
          ...turn.messageExecutionContext,
        },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      };
      await store.appendMessage(envelope);
      bus.publish(envelope);
      await pool.query(
        `UPDATE agent_task_comments
            SET status = 'in_progress'
          WHERE id = ANY($1::uuid[]) AND status <> 'resolved' AND deleted_at IS NULL`,
        [commentIds],
      );
      await queue.enqueueAgentTurn({
        sessionId: session.id,
        taskId,
        messageId: envelope.id,
        actorUserId: ctx.userId,
        requestedProvider,
        model: turn.model,
        ...(turn.reasoningEffort ? { reasoningEffort: turn.reasoningEffort } : {}),
      });
      // Only the sender's own typed prompt can tag people: the pinned comments'
      // text was written earlier, often by someone else. This route has no
      // replay path, so every accepted send is a new message.
      if (message) {
        notifyUserMessageMentions(options.onUserMessageMentions, {
          taskId,
          messageId: envelope.id,
          authorUserId: ctx.userId,
          text: message,
        });
      }
      return jsonResponse({ sessionId: session.id, messageId: envelope.id, taskId, commentIds }, 202);
    } catch (err) {
      await (options.releaseClaim ?? releaseAgentSessionTurnClaim)(pool, turn.releaseToken).catch(() => {});
      throw err;
    }
  };
}

const MAX_BATCH_SEND_MESSAGE_CHARS = 100_000;

function validateBatchSendBody(raw: unknown): {
  commentIds: string[];
  provider: AgentProviderId | null;
  message: string | null;
} {
  if (!raw || typeof raw !== "object") throw new ValidationError("Request body must be a JSON object");
  const obj = raw as Record<string, unknown>;
  const rawIds = obj.comment_ids ?? obj.commentIds;
  if (!Array.isArray(rawIds) || rawIds.length === 0) {
    throw new ValidationError("comment_ids must be a non-empty array of UUIDs");
  }
  const commentIds = rawIds.map((id, i) => {
    if (typeof id !== "string" || !isValidUUID(id)) {
      throw new ValidationError(`comment_ids[${i}] must be a valid UUID`, { comment_ids: `got ${String(id)}` });
    }
    return id;
  });
  const rawMessage = obj.message;
  let message: string | null = null;
  if (rawMessage !== undefined && rawMessage !== null) {
    if (typeof rawMessage !== "string") {
      throw new ValidationError("message must be a string", { message: "must be a string" });
    }
    if (rawMessage.length > MAX_BATCH_SEND_MESSAGE_CHARS) {
      throw new ValidationError(`message is too long (max ${MAX_BATCH_SEND_MESSAGE_CHARS} chars)`, {
        message: `max ${MAX_BATCH_SEND_MESSAGE_CHARS} chars`,
      });
    }
    const trimmed = rawMessage.trim();
    message = trimmed.length > 0 ? trimmed : null;
  }
  return { commentIds: [...new Set(commentIds)], provider: readProvider(obj), message };
}

const COMMENT_SELECT = `SELECT
  c.id,
  c.task_id,
  c.session_id,
  c.source_comment_id,
  c.source_run_id,
  c.source_run_id AS run_id,
  c.step_id,
  c.text,
  c.status,
  c.node_id,
  c.x,
  c.y,
  c.viewport,
  c.artifact_version,
  c.author,
  c.created_at,
  c.updated_at,
  c.target_path,
  c.target_artifact_run_id,
  c.target_artifact_phase,
  c.page_slug,
  c.scope,
  c.author_id,
  c.author_detached_reason,
  c.parent_comment_id,
  c.deleted_at,
  c.anchor_quote,
  c.anchor_prefix,
  c.anchor_suffix
FROM agent_task_comments c`;

const RETURNING_COLUMNS = `id, task_id, session_id, source_comment_id, source_run_id, source_run_id AS run_id,
  step_id, text, status, node_id, x, y, viewport, artifact_version, author, author_id, author_detached_reason,
  parent_comment_id, created_at, updated_at, target_path, target_artifact_run_id,
  target_artifact_phase, page_slug, scope, deleted_at, anchor_quote, anchor_prefix, anchor_suffix`;

function validateCreateBody(raw: unknown, ctx: AuthContext): CreateCommentBody {
  if (!raw || typeof raw !== "object") throw new ValidationError("Request body must be a JSON object");
  const obj = raw as Record<string, unknown>;
  const text = readString(obj, "text")?.trim();
  if (!text) throw new ValidationError("text is required", { text: "must be a non-empty string" });

  const stepId = readString(obj, "step_id", "stepId")?.trim() || "index";
  const viewport = readEnum(obj, ["viewport"], VALID_VIEWPORTS, "viewport", "desktop") as CommentViewport;
  const scope = readEnum(obj, ["scope"], VALID_SCOPES, "scope", "page") as CommentScope;
  const targetArtifactRunId = optionalUuid(
    readString(obj, "target_artifact_run_id", "targetArtifactRunId"),
    "target_artifact_run_id",
  );
  const sessionId = optionalUuid(readString(obj, "session_id", "sessionId"), "session_id");
  const rawPageSlug = readString(obj, "page_slug", "pageSlug");
  const targetPath = normalizeTargetPath(readString(obj, "target_path", "targetPath"), rawPageSlug);
  const nodeId = readString(obj, "node_id", "nodeId");
  const x = readNumber(obj, "x");
  const y = readNumber(obj, "y");
  const parentCommentId = optionalUuid(readString(obj, "parent_comment_id", "parentCommentId"), "parent_comment_id");
  const anchor = readTextQuoteAnchor(obj);
  if (anchor && (nodeId !== null || x !== null || y !== null || parentCommentId !== null)) {
    throw new ValidationError("A comment on a passage carries no point and is never a reply", {
      anchor_quote: "not allowed with node_id, x, y, or parent_comment_id",
    });
  }

  return {
    sessionId,
    stepId,
    text,
    artifactVersion: readNumber(obj, "artifact_version", "artifactVersion"),
    nodeId,
    x,
    y,
    // Who is signed in, never a client-chosen label or an email address.
    author: ctx.name || null,
    viewport,
    targetPath,
    targetArtifactRunId,
    targetArtifactPhase: readString(obj, "target_artifact_phase", "targetArtifactPhase"),
    pageSlug: normalizePageSlug(rawPageSlug ?? targetPath.replace(/\.html$/i, "")),
    scope,
    parentCommentId,
    anchor,
  };
}

/** The longest passage a comment can quote; the table's CHECK holds the same limit. */
const MAX_ANCHOR_QUOTE_CHARS = 2000;
/** The most text kept on either side of a quoted passage; the table's CHECK holds the same limit. */
const MAX_ANCHOR_CONTEXT_CHARS = 64;

/**
 * The passage a Markdown comment quotes, or null for a pin. The quote comes with
 * the text just before and after it (either may be empty at the document's
 * edges), which is how the app finds the passage again in an edited document.
 */
function readTextQuoteAnchor(obj: Record<string, unknown>): TextQuoteAnchor | null {
  const quote = readString(obj, "anchor_quote", "anchorQuote");
  const prefix = readString(obj, "anchor_prefix", "anchorPrefix");
  const suffix = readString(obj, "anchor_suffix", "anchorSuffix");
  if (quote === null) {
    if (prefix !== null || suffix !== null) {
      throw new ValidationError("anchor_prefix and anchor_suffix need anchor_quote", {
        anchor_quote: "required with anchor_prefix or anchor_suffix",
      });
    }
    return null;
  }
  if (!quote.trim()) {
    throw new ValidationError("anchor_quote must be a non-empty string", { anchor_quote: "must not be blank" });
  }
  if (quote.length > MAX_ANCHOR_QUOTE_CHARS) {
    throw new ValidationError(`anchor_quote is too long (max ${MAX_ANCHOR_QUOTE_CHARS} chars)`, {
      anchor_quote: `max ${MAX_ANCHOR_QUOTE_CHARS} chars`,
    });
  }
  if (prefix === null || suffix === null) {
    throw new ValidationError("anchor_quote needs anchor_prefix and anchor_suffix", {
      anchor_quote: "anchor_prefix and anchor_suffix are required",
    });
  }
  for (const [field, value] of [
    ["anchor_prefix", prefix],
    ["anchor_suffix", suffix],
  ] as const) {
    if (value.length > MAX_ANCHOR_CONTEXT_CHARS) {
      throw new ValidationError(`${field} is too long (max ${MAX_ANCHOR_CONTEXT_CHARS} chars)`, {
        [field]: `max ${MAX_ANCHOR_CONTEXT_CHARS} chars`,
      });
    }
  }
  return { quote, prefix, suffix };
}

interface BulkCommentsBody {
  ids: string[];
  action: "resolve" | "delete";
}

function validateBulkBody(raw: unknown): BulkCommentsBody {
  if (!raw || typeof raw !== "object") throw new ValidationError("Request body must be a JSON object");
  const obj = raw as Record<string, unknown>;
  const action = obj.action;
  if (typeof action !== "string" || !VALID_BULK_ACTIONS.has(action)) {
    throw new ValidationError("action must be 'resolve' or 'delete'", { action: `got ${String(action)}` });
  }
  if (!Array.isArray(obj.ids) || obj.ids.length === 0) {
    throw new ValidationError("ids must be a non-empty array of comment UUIDs");
  }
  const ids = obj.ids.map((id, i) => {
    if (typeof id !== "string" || !isValidUUID(id)) {
      throw new ValidationError(`ids[${i}] must be a valid UUID`, { ids: `got ${String(id)}` });
    }
    return id;
  });
  return { ids: [...new Set(ids)], action: action as "resolve" | "delete" };
}

async function requireParentBelongsToTask(pool: PgPool, taskId: string, parentId: string): Promise<void> {
  const result = await pool.query<{ task_id: string; parent_comment_id: string | null }>(
    `SELECT task_id, parent_comment_id FROM agent_task_comments WHERE id = $1 AND deleted_at IS NULL`,
    [parentId],
  );
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Comment", parentId);
  if (row.task_id !== taskId) {
    throw new ValidationError("parent_comment_id must belong to the same task", { parent_comment_id: "wrong task" });
  }
  if (row.parent_comment_id !== null) {
    throw new ValidationError("Replies cannot be nested under another reply", { parent_comment_id: "not a root" });
  }
}

async function requireCommentsBelongToTask(pool: PgPool, taskId: string, ids: string[]): Promise<void> {
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM agent_task_comments WHERE task_id = $1 AND id = ANY($2::uuid[])`,
    [taskId, ids],
  );
  if (result.rows.length !== ids.length) {
    throw new ValidationError("All ids must reference comments on this task");
  }
}

function validateUpdateBody(raw: unknown): UpdateCommentBody {
  if (!raw || typeof raw !== "object") throw new ValidationError("Request body must be a JSON object");
  const obj = raw as Record<string, unknown>;
  const result: UpdateCommentBody = {};
  const text = readString(obj, "text")?.trim();
  if (text !== undefined) {
    if (!text) throw new ValidationError("text must be a non-empty string", { text: "must be a non-empty string" });
    result.text = text;
  }
  const status = readString(obj, "status");
  if (status !== null) {
    if (!VALID_COMMENT_STATUSES.has(status)) {
      throw new ValidationError("status must be open, in_progress, or resolved", { status: `got ${status}` });
    }
    result.status = status as CommentStatus;
  }
  if (result.text === undefined && result.status === undefined) {
    throw new ValidationError("At least one of status or text must be provided");
  }
  return result;
}

async function requireSessionBelongsToTask(pool: PgPool, taskId: string, sessionId: string): Promise<void> {
  const result = await pool.query<{ task_id: string }>(`SELECT task_id FROM agent_sessions WHERE id = $1`, [sessionId]);
  const row = result.rows[0];
  if (!row) throw new NotFoundError("Session", sessionId);
  if (row.task_id !== taskId) {
    throw new ValidationError("session_id must belong to task_id", { session_id: "wrong task" });
  }
}

function validateUuid(value: string, field: string): string {
  if (!isValidUUID(value))
    throw new ValidationError(`${field} must be a valid UUID`, { [field]: "must be a valid UUID" });
  return value;
}

function optionalUuid(value: string | null, field: string): string | null {
  if (value === null) return null;
  return validateUuid(value, field);
}

function readString(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string")
      throw new ValidationError(`${key} must be a string`, { [key]: `got ${typeof value}` });
    return value;
  }
  return null;
}

function readNumber(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new ValidationError(`${key} must be a finite number`, { [key]: `got ${typeof value}` });
    }
    return value;
  }
  return null;
}

function readEnum(
  obj: Record<string, unknown>,
  keys: string[],
  valid: ReadonlySet<string>,
  field: string,
  fallback: string,
): string {
  const value = readString(obj, ...keys);
  if (value === null) return fallback;
  if (!valid.has(value)) throw new ValidationError(`${field} has an invalid value`, { [field]: `got ${value}` });
  return value;
}

function normalizeTargetPath(value: string | null, pageSlug: string | null): string {
  const path = value?.trim().replace(/^\/+/, "");
  if (path) return path;
  const slug = normalizePageSlug(pageSlug ?? "index");
  return slug === "index" ? "index.html" : `${slug}.html`;
}

function readProvider(body: unknown): AgentProviderId | null {
  if (!body || typeof body !== "object") return null;
  const provider = (body as Record<string, unknown>).provider;
  return provider === "claude" || provider === "codex" || provider === "opencode" ? provider : null;
}

function taskAccessSeed(comment: CommentSendRow): TaskAccessSeed {
  return { id: comment.task_id, createdBy: comment.created_by, teamId: comment.team_id, projectId: comment.project_id };
}

function toCommentRefPayload(comment: CommentSendRow): CommentRefPayload {
  return {
    id: comment.id,
    text: comment.text,
    x: comment.x,
    y: comment.y,
    page: commentTarget(comment),
    viewport: comment.viewport,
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
