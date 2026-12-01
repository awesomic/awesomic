/**
 * Generic forum API.
 *
 * Forum-agnostic API for product/community posts, comments, attachments, and votes.
 */

import * as v from "valibot";
import { request } from "./client";

export type ForumPostKind = "issue" | "request" | "showcase" | "question";
export type ForumPostStatus = "open" | "planned" | "done";
export type ForumSort = "new" | "popular";

const ForumPostKindSchema = v.picklist(["issue", "request", "showcase", "question"]);
const ForumPostStatusSchema = v.picklist(["open", "planned", "done"]);

export const ForumAttachmentSchema = v.object({
  id: v.string(),
  postId: v.nullable(v.string()),
  commentId: v.nullable(v.string()),
  uploadedBy: v.nullable(v.string()),
  fileName: v.string(),
  mimeType: v.string(),
  sizeBytes: v.number(),
  createdAt: v.string(),
  url: v.string(),
});
export type ForumAttachment = v.InferOutput<typeof ForumAttachmentSchema>;

export const ForumCommentSchema = v.object({
  id: v.string(),
  postId: v.string(),
  body: v.string(),
  createdBy: v.nullable(v.string()),
  authorName: v.nullable(v.string()),
  authorAvatarUrl: v.nullable(v.string()),
  createdAt: v.string(),
  upvoteCount: v.number(),
  upvotedByMe: v.boolean(),
  attachments: v.array(ForumAttachmentSchema),
});
export type ForumComment = v.InferOutput<typeof ForumCommentSchema>;

export const ForumPostSchema = v.object({
  id: v.string(),
  title: v.string(),
  body: v.string(),
  kind: ForumPostKindSchema,
  status: ForumPostStatusSchema,
  createdBy: v.nullable(v.string()),
  authorName: v.nullable(v.string()),
  authorAvatarUrl: v.nullable(v.string()),
  createdAt: v.string(),
  updatedAt: v.string(),
  upvoteCount: v.number(),
  commentCount: v.number(),
  upvotedByMe: v.boolean(),
  latestCommentAt: v.nullable(v.string()),
  comments: v.array(ForumCommentSchema),
  attachments: v.array(ForumAttachmentSchema),
});
export type ForumPost = v.InferOutput<typeof ForumPostSchema>;

const ForumListResponseSchema = v.object({ posts: v.array(ForumPostSchema) });
const ForumPostResponseSchema = v.object({ post: ForumPostSchema });
const ForumDeletePostResponseSchema = v.object({
  deleted: v.boolean(),
  postId: v.string(),
});

export interface CreateForumPostInput {
  title: string;
  body: string;
  kind: ForumPostKind;
}

export interface UpdateForumPostInput {
  title: string;
  body: string;
  kind: ForumPostKind;
}

export interface CreateForumCommentInput {
  body: string;
}

export interface UpdateForumCommentInput {
  body: string;
}

export function buildForumPostsPath(params?: { sort?: ForumSort }): string {
  const qs = new URLSearchParams();
  if (params?.sort) qs.set("sort", params.sort);
  const query = qs.toString();
  return query ? `/forum/posts?${query}` : "/forum/posts";
}

function forumPostPath(postId: string, suffix = ""): string {
  return `/forum/posts/${encodeURIComponent(postId)}${suffix}`;
}

export async function listForumPosts(params?: { sort?: ForumSort }): Promise<{ posts: ForumPost[] }> {
  return request<{ posts: ForumPost[] }>(buildForumPostsPath(params), {
    retry: false,
    schema: ForumListResponseSchema,
  });
}

export async function createForumPost(input: CreateForumPostInput): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>("/forum/posts", {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function updateForumPost(postId: string, input: UpdateForumPostInput): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumPostPath(postId), {
    method: "PATCH",
    body: input as unknown as Record<string, unknown>,
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function deleteForumPost(postId: string): Promise<{ deleted: boolean; postId: string }> {
  return request<{ deleted: boolean; postId: string }>(forumPostPath(postId), {
    method: "DELETE",
    schema: ForumDeletePostResponseSchema,
  });
}

export async function updateForumPostStatus(postId: string, status: ForumPostStatus): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumPostPath(postId, "/status"), {
    method: "PATCH",
    body: { status },
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function createForumComment(postId: string, input: CreateForumCommentInput): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumPostPath(postId, "/comments"), {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function uploadForumAttachment(postId: string, file: File): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumPostPath(postId, "/attachments"), {
    method: "POST",
    body: file,
    headers: {
      "Content-Type": file.type || "application/octet-stream",
      "X-File-Name": file.name || "attachment",
    },
    retry: false,
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function upvoteForumPost(postId: string): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumPostPath(postId, "/upvote"), {
    method: "POST",
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function removeForumUpvote(postId: string): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumPostPath(postId, "/upvote"), {
    method: "DELETE",
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

function forumCommentPath(commentId: string, suffix = ""): string {
  return `/forum/comments/${encodeURIComponent(commentId)}${suffix}`;
}

export async function updateForumComment(commentId: string, input: UpdateForumCommentInput): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumCommentPath(commentId), {
    method: "PATCH",
    body: input as unknown as Record<string, unknown>,
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function deleteForumComment(commentId: string): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumCommentPath(commentId), {
    method: "DELETE",
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function uploadForumCommentAttachment(commentId: string, file: File): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(
    forumCommentPath(commentId, "/attachments"),
    {
      method: "POST",
      body: file,
      headers: {
        "Content-Type": file.type || "application/octet-stream",
        "X-File-Name": file.name || "attachment",
      },
      retry: false,
      schema: ForumPostResponseSchema,
    },
  );
  return res.post;
}

export async function upvoteForumComment(commentId: string): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumCommentPath(commentId, "/upvote"), {
    method: "POST",
    schema: ForumPostResponseSchema,
  });
  return res.post;
}

export async function removeForumCommentUpvote(commentId: string): Promise<ForumPost> {
  const res = await request<v.InferOutput<typeof ForumPostResponseSchema>>(forumCommentPath(commentId, "/upvote"), {
    method: "DELETE",
    schema: ForumPostResponseSchema,
  });
  return res.post;
}
