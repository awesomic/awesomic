import * as v from "valibot";
import { request } from "./client";

/**
 * Guest comments on a public preview. Hits the optional-auth backend routes
 * `/agent/sessions/:sessionId/guest-comments` (PR-S1). The browser identifies a
 * guest by an opaque `guest_id`; the list endpoint returns only that guest's
 * own comments on the given file.
 */

export const GuestCommentSchema = v.object({
  id: v.string(),
  text: v.string(),
  status: v.picklist(["open", "in_progress", "resolved"]),
  nodeId: v.nullable(v.string()),
  x: v.nullable(v.number()),
  y: v.nullable(v.number()),
  viewport: v.picklist(["desktop", "tablet", "mobile"]),
  artifactVersion: v.nullable(v.number()),
  author: v.nullable(v.string()),
  guestId: v.nullable(v.string()),
  parentCommentId: v.nullable(v.string()),
  targetPath: v.nullable(v.string()),
  createdAt: v.string(),
});

export type GuestComment = v.InferOutput<typeof GuestCommentSchema>;

const GuestCommentListSchema = v.array(GuestCommentSchema);

export interface CreateGuestCommentRequest {
  file: string;
  text: string;
  name: string;
  guestId: string;
  x?: number;
  y?: number;
  nodeId?: string;
  artifactVersion?: number;
  viewport?: "desktop" | "tablet" | "mobile";
  parentCommentId?: string;
}

function basePath(sessionId: string): string {
  return `/agent/sessions/${sessionId}/guest-comments`;
}

export async function listGuestComments(sessionId: string, file: string, guestId: string): Promise<GuestComment[]> {
  const query = new URLSearchParams({ file, guest_id: guestId });
  return request<GuestComment[]>(`${basePath(sessionId)}?${query.toString()}`, {
    schema: GuestCommentListSchema,
  });
}

export async function createGuestComment(sessionId: string, data: CreateGuestCommentRequest): Promise<GuestComment> {
  return request<GuestComment>(basePath(sessionId), {
    method: "POST",
    body: data as unknown as Record<string, unknown>,
    schema: GuestCommentSchema,
  });
}

export async function updateGuestComment(
  sessionId: string,
  commentId: string,
  guestId: string,
  text: string,
): Promise<GuestComment> {
  return request<GuestComment>(`${basePath(sessionId)}/${commentId}`, {
    method: "PATCH",
    body: { guestId, text },
    schema: GuestCommentSchema,
  });
}

export async function deleteGuestComment(sessionId: string, commentId: string, guestId: string): Promise<void> {
  const query = new URLSearchParams({ guest_id: guestId });
  return request<void>(`${basePath(sessionId)}/${commentId}?${query.toString()}`, { method: "DELETE" });
}
