import {
  isModelAllowedForTeam,
  readTeamModelAllowlistForTeam,
} from "@/agent/model-capabilities/team-model-allowlist.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/turn-start.ts";
import type { AgentMessageAttachmentInput } from "@/api/lib/agent-message-attachments.ts";
import {
  type SubmitAgentTurnDeps,
  type SubmitAgentTurnResult,
  submitAgentTurnCore,
} from "@/api/lib/agent-turn-submit.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import { authorFromContext } from "@/api/routes/agent-message.ts";
import {
  attachableChatFiles,
  chatAttachmentProjectId,
  storedChatMessageAttachmentIds,
  storedChatMessageAttachmentProjectIds,
} from "@/chat/message-attachments.ts";
import { type ChatAccessSeed, canEditChat, canOpenChat, liveGroupProjectId } from "@/projects/chat-access.ts";
import { NotFoundError, ValidationError, WorkerError } from "@/shared/errors.ts";
import type { AgentProviderId } from "@/shared/types/events.ts";
import { isValidUUID } from "@/shared/validation.ts";

export interface ChatTurnInput {
  message_id: string;
  provider?: AgentProviderId;
  model?: string;
  effort?: AgentReasoningEffort;
}
export interface ChatTurnResult {
  thread_id: string;
  turn_id: string;
  queued: boolean;
  replay: boolean;
}
/** Keep the full production admission path injectable for deterministic boundary tests. */
export type SubmitChatTurn = typeof submitAgentTurnCore;
export async function startChatTurn(
  deps: SubmitAgentTurnDeps,
  ctx: AuthContext,
  chatId: string,
  input: ChatTurnInput,
  submit: SubmitChatTurn = submitAgentTurnCore,
): Promise<ChatTurnResult> {
  if (!input || typeof input !== "object" || !isValidUUID(chatId) || !isValidUUID(input.message_id))
    throw new ValidationError("Chat and message UUIDs are required");
  if (input.provider !== undefined && !["claude", "codex", "opencode", "cursor"].includes(input.provider))
    throw new ValidationError("Unknown agent provider");
  if (input.model !== undefined && (typeof input.model !== "string" || !input.model || input.model.length > 80))
    throw new ValidationError("Invalid agent model");
  if (input.effort !== undefined && !["low", "medium", "high", "xhigh"].includes(input.effort))
    throw new ValidationError("Invalid reasoning effort");
  const client = await deps.pool.connect();
  let threadId: string, prompt: string, provider: AgentProviderId, model: string;
  let attachments: AgentMessageAttachmentInput[] = [];
  try {
    await client.query("BEGIN");
    const chat = (
      await client.query<ChatAccessSeed & { agent_provider: AgentProviderId | null }>(
        `SELECT id,kind,project_id AS "projectId",team_id AS "teamId",created_by AS "createdBy",parent_task_id AS "parentTaskId",agent_provider
         FROM tasks WHERE id=$1 AND archived_at IS NULL FOR UPDATE`,
        [chatId],
      )
    ).rows[0];
    if (!chat || !["group_chat", "thread"].includes(chat.kind)) throw new NotFoundError("chat", "not_found");
    if (!(await canOpenChat(client, chat, ctx)))
      throw new WorkerError("You are not a member of this chat", "NOT_A_MEMBER", 403);
    if (chat.kind === "group_chat" && !(await liveGroupProjectId(client, chat)))
      throw new WorkerError("Connect a project before calling an agent in this group", "PROJECT_REQUIRED", 409);
    if (!(await canEditChat(client, chat, ctx))) throw new WorkerError("This chat is view only", "VIEW_ONLY", 403);
    if (
      chat.kind === "thread" &&
      !(await client.query("SELECT id FROM tasks WHERE id=$1 AND archived_at IS NULL", [chat.parentTaskId])).rows.length
    )
      throw new NotFoundError("chat", "not_found");
    const message = (
      await client.query<{ body: string; author_user_id: string; metadata: unknown }>(
        "SELECT body,author_user_id,metadata FROM chat_messages WHERE id=$1 AND task_id=$2 AND kind='message' AND deleted_at IS NULL",
        [input.message_id, chatId],
      )
    ).rows[0];
    if (!message || message.author_user_id !== ctx.userId)
      throw new WorkerError("The root message must be yours", "INVALID_ROOT_MESSAGE", 422);
    if (!message.body.trim()) throw new WorkerError("Write a message for the agent", "EMPTY_AGENT_PROMPT", 422);
    prompt = message.body;
    // Files come from the stored message, never from the turn request; the turn
    // admission re-validates them against the thread's project.
    // Same project and file rule as sending the message.
    const fileIds = storedChatMessageAttachmentIds(message.metadata);
    const projectId = fileIds.length ? await chatAttachmentProjectId(client, chat) : null;
    if (projectId) {
      // Files sent under another project (the group switched since) are not quietly dropped
      // from the run: the call fails and says why.
      if (storedChatMessageAttachmentProjectIds(message.metadata).some((id) => id !== projectId))
        throw new WorkerError(
          "These files were attached under another project. Attach them again in a new message.",
          "INVALID_ATTACHMENT",
          422,
        );
      const files = await attachableChatFiles(client, projectId, fileIds);
      const byId = new Map(files.map((row) => [row.id, row]));
      attachments = fileIds.flatMap((fileId) => {
        const file = byId.get(fileId);
        return file ? [{ type: file.mime_type?.startsWith("image/") ? "image" : "file", fileId } as const] : [];
      });
    }
    const previous =
      chat.kind === "thread"
        ? (
            await client.query<{ agent_provider: AgentProviderId; agent_model: string | null }>(
              "SELECT agent_provider,agent_model FROM chat_run_summaries WHERE task_id=$1",
              [chatId],
            )
          ).rows[0]
        : undefined;
    provider = input.provider ?? previous?.agent_provider ?? chat.agent_provider ?? "claude";
    model =
      input.model ??
      (previous?.agent_provider === provider ? previous.agent_model : null) ??
      DEFAULT_MODEL_BY_PROVIDER[provider];
    const allowlist = chat.teamId ? await readTeamModelAllowlistForTeam(client, chat.teamId, ctx.userId) : null;
    if (!isModelAllowedForTeam(allowlist, model))
      throw new WorkerError("This agent model is not allowed", "AGENT_NOT_ALLOWED", 403);
    if (chat.kind === "group_chat") {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO tasks(kind,parent_task_id,root_message_id,project_id,team_id,created_by,title,agent_provider)
         VALUES('thread',$1,$2,$3,$4,$5,left($6,80),$7)
         ON CONFLICT(parent_task_id,root_message_id) WHERE kind='thread' DO NOTHING RETURNING id`,
        [chatId, input.message_id, chat.projectId, chat.teamId, ctx.userId, prompt, provider],
      );
      const thread =
        inserted.rows[0] ??
        (
          await client.query<{ id: string }>(
            "SELECT id FROM tasks WHERE parent_task_id=$1 AND root_message_id=$2 AND kind='thread'",
            [chatId, input.message_id],
          )
        ).rows[0];
      if (!thread) throw new NotFoundError("thread", "not_found");
      threadId = thread.id;
    } else threadId = chatId;
    await client.query(
      `INSERT INTO task_notification_followers(user_id,task_id,following,source) VALUES($1,$2,true,'explicit')
      ON CONFLICT(user_id,task_id) DO UPDATE SET following=true,source='explicit'`,
      [ctx.userId, threadId],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
  // Creating a thread is not evidence of admitted work: failed admission stays retryable.
  const result: SubmitAgentTurnResult = await submit(deps, {
    ctx,
    taskId: threadId,
    content: prompt,
    provider,
    model,
    reasoningEffort: input.effort,
    idempotencyKey: `chat-root:${input.message_id.toLowerCase()}`,
    author: authorFromContext(ctx),
    skillIds: [],
    skillPlacements: [],
    appIds: [],
    attachments,
  });
  if (result.kind !== "accepted" && result.kind !== "replay") {
    if (result.kind === "held")
      throw new WorkerError("A plan is required to run this turn", "BILLING_QUOTA_EXCEEDED", 402);
    throw result.error;
  }
  if (!result.replay)
    await deps.pool.query(
      `INSERT INTO chat_run_summaries(task_id,session_id,agent_provider,agent_model,status,turn_author_id,started_at)
    VALUES($1,$2,$3,$4,'working',$5,clock_timestamp())
    ON CONFLICT(task_id) DO NOTHING`,
      [threadId, result.sessionId, provider, model, ctx.userId],
    );
  return { thread_id: threadId, turn_id: result.messageId, queued: result.queued, replay: result.replay };
}
