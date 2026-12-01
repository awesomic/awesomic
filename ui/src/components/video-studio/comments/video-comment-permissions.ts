import type { AuthUser } from "../../../api/auth";
import type { VideoComment } from "../../../api/video-comments";

/**
 * Mirrors the worker rule for video comments: only the author or a platform
 * admin may rewrite or delete one. Anyone on the project may still change its
 * status or start a scene revision from it.
 */
export function canModifyVideoComment(
  comment: Pick<VideoComment, "authorId">,
  user: Pick<AuthUser, "id" | "role"> | null,
): boolean {
  if (!user) return false;
  if (user.role === "admin") return true;
  return comment.authorId !== null && comment.authorId === user.id;
}
