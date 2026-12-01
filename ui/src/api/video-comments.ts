import * as v from "valibot";
import { request } from "./client";

export const VideoCommentStatusSchema = v.picklist(["open", "in_progress", "resolved"]);

export const VideoCommentSchema = v.object({
  id: v.string(),
  videoProjectId: v.string(),
  videoAssetId: v.string(),
  frameX: v.number(),
  frameY: v.number(),
  timecodeSeconds: v.number(),
  text: v.string(),
  status: VideoCommentStatusSchema,
  authorId: v.nullable(v.string()),
  authorName: v.nullable(v.string()),
  authorDetachedReason: v.nullable(v.literal("account_deleted")),
  createdAt: v.string(),
  resolvedAt: v.nullable(v.string()),
  updatedAt: v.string(),
});

const VideoCommentSingleSchema = v.object({ comment: VideoCommentSchema });

export type VideoCommentStatus = v.InferOutput<typeof VideoCommentStatusSchema>;
export type VideoComment = v.InferOutput<typeof VideoCommentSchema>;

export interface CreateVideoCommentInput {
  videoAssetId: string;
  frameX: number;
  frameY: number;
  timecodeSeconds: number;
  text: string;
}

export interface UpdateVideoCommentInput {
  text?: string;
  status?: VideoCommentStatus;
}

export async function createVideoComment(projectId: string, input: CreateVideoCommentInput): Promise<VideoComment> {
  const { comment } = await request<{ comment: VideoComment }>(`/video-projects/${projectId}/comments`, {
    method: "POST",
    body: { ...input },
    schema: VideoCommentSingleSchema,
  });
  return comment;
}

export async function updateVideoComment(
  projectId: string,
  commentId: string,
  patch: UpdateVideoCommentInput,
): Promise<VideoComment> {
  const { comment } = await request<{ comment: VideoComment }>(`/video-projects/${projectId}/comments/${commentId}`, {
    method: "PATCH",
    body: { ...patch },
    schema: VideoCommentSingleSchema,
  });
  return comment;
}

export async function deleteVideoComment(projectId: string, commentId: string): Promise<void> {
  await request<void>(`/video-projects/${projectId}/comments/${commentId}`, { method: "DELETE" });
}

const ReviseSceneResultSchema = v.object({ jobId: v.string(), nodeId: v.string(), status: v.string() });
export type ReviseSceneResult = v.InferOutput<typeof ReviseSceneResultSchema>;

/**
 * Starts a scene revision with `prompt` as its note. The note travels with the
 * job, so anyone on the project can revise without rewriting the comment, which
 * stays its author's.
 */
export async function reviseScene(projectId: string, commentId: string, prompt: string): Promise<ReviseSceneResult> {
  return await request<ReviseSceneResult>(`/video-projects/${projectId}/comments/${commentId}/revise`, {
    method: "POST",
    body: { prompt },
    schema: ReviseSceneResultSchema,
  });
}
