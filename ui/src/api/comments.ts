import * as v from "valibot";
import type { AgentProvider } from "./agent-session";
import { request } from "./client";
import { CommentSchema } from "./schemas";
import type { Comment, CreateCommentRequest, UpdateCommentRequest } from "./types";

const CommentListSchema = v.array(CommentSchema);

export function buildTaskCommentsPath(taskId: string): string {
  return `/agent/tasks/${taskId}/comments`;
}

export function buildAgentCommentPath(commentId: string): string {
  return `/agent/comments/${commentId}`;
}

export async function listComments(taskId: string): Promise<Comment[]> {
  return request<Comment[]>(buildTaskCommentsPath(taskId), { schema: CommentListSchema });
}

export async function createComment(taskId: string, data: CreateCommentRequest): Promise<Comment> {
  return request<Comment>(buildTaskCommentsPath(taskId), {
    method: "POST",
    body: data as unknown as Record<string, unknown>,
    schema: CommentSchema,
  });
}

export async function updateComment(id: string, data: UpdateCommentRequest): Promise<Comment> {
  return request<Comment>(buildAgentCommentPath(id), {
    method: "PATCH",
    body: data as unknown as Record<string, unknown>,
    schema: CommentSchema,
  });
}

export async function deleteComment(id: string): Promise<void> {
  return request<void>(buildAgentCommentPath(id), {
    method: "DELETE",
  });
}

export interface SendCommentAsMessageResponse {
  sessionId: string;
  messageId: string;
  taskId: string;
}

export async function sendCommentAsMessage(
  commentId: string,
  provider: AgentProvider = "claude",
): Promise<SendCommentAsMessageResponse> {
  return request<SendCommentAsMessageResponse>(`${buildAgentCommentPath(commentId)}/send-as-message`, {
    method: "POST",
    body: { provider } as unknown as Record<string, unknown>,
  });
}

export interface SendCommentsToAIResponse extends SendCommentAsMessageResponse {
  commentIds: string[];
}

/**
 * Batched Solve/Send-to-AI: one agent turn that addresses all of `commentIds`
 * together (single id = the degenerate batch). Hits the PR-1 task-scoped route.
 */
export async function sendCommentsToAI(
  taskId: string,
  commentIds: string[],
  options: { provider?: AgentProvider; message?: string } = {},
): Promise<SendCommentsToAIResponse> {
  const { provider, message } = options;
  return request<SendCommentsToAIResponse>(`${buildTaskCommentsPath(taskId)}/send-to-ai`, {
    method: "POST",
    body: {
      commentIds,
      ...(provider ? { provider } : {}),
      ...(message ? { message } : {}),
    } as unknown as Record<string, unknown>,
  });
}
