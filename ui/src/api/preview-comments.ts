import * as v from "valibot";
import { request } from "./client";

export const SessionCommentSchema = v.object({
  id: v.string(),
  taskId: v.string(),
  sessionId: v.nullable(v.string()),
  text: v.string(),
  status: v.picklist(["open", "in_progress", "resolved"]),
  nodeId: v.nullable(v.string()),
  x: v.nullable(v.number()),
  y: v.nullable(v.number()),
  viewport: v.picklist(["desktop", "tablet", "mobile"]),
  artifactVersion: v.nullable(v.number()),
  author: v.nullable(v.string()),
  authorId: v.nullable(v.string()),
  authorDetachedReason: v.nullable(v.literal("account_deleted")),
  parentCommentId: v.nullable(v.string()),
  targetPath: v.nullable(v.string()),
  pageSlug: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export type SessionComment = v.InferOutput<typeof SessionCommentSchema>;

const SessionCommentListSchema = v.array(SessionCommentSchema);

export interface CreateSessionCommentRequest {
  file: string;
  text: string;
  x?: number;
  y?: number;
  nodeId?: string;
  artifactVersion?: number;
  viewport?: "desktop" | "tablet" | "mobile";
  parentCommentId?: string;
}

function basePath(sessionId: string): string {
  return `/agent/sessions/${sessionId}/comments`;
}

export async function listSessionComments(sessionId: string, file: string): Promise<SessionComment[]> {
  const query = new URLSearchParams({ file });
  return request<SessionComment[]>(`${basePath(sessionId)}?${query.toString()}`, {
    schema: SessionCommentListSchema,
  });
}

export async function createSessionComment(
  sessionId: string,
  data: CreateSessionCommentRequest,
): Promise<SessionComment> {
  return request<SessionComment>(basePath(sessionId), {
    method: "POST",
    body: data as unknown as Record<string, unknown>,
    schema: SessionCommentSchema,
  });
}
