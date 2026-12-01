import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
// Relative imports only: `bun test` does not resolve the `@/` alias reliably for
// zustand stores and their static imports (AGENTS.md § Conditional gotchas).
import type { Comment } from "../api/types";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Client-side "I've seen the comments" receipts, per task. Mirrors the inbox
 * read-receipt pattern (no server schema): when the user opens comment mode we
 * record the time, and a teammate's later comment surfaces as unseen until they
 * look again. Keyed by task id → ISO seen time. Per-device by design.
 */
export type CommentSeenAtMap = Record<string, string>;

function parseTime(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** A comment authored by the current user (id first, name as legacy fallback). */
function isOwnComment(comment: Comment, userId: string | null, userName: string | null): boolean {
  if (comment.authorDetachedReason === "account_deleted") return false;
  if (userId && comment.authorId) return comment.authorId === userId;
  if (userName && comment.author) return comment.author === userName;
  return false;
}

/**
 * True when another user left a comment the current user hasn't seen yet — i.e.
 * newer than their last seen time (or any such comment exists when they've never
 * opened comment mode). Own comments never count. Task-global (any version), so
 * the dot never hides news that lives on a generation the user isn't viewing.
 */
export function hasUnseenComments(
  comments: readonly Comment[],
  userId: string | null,
  userName: string | null,
  seenIso: string | null | undefined,
): boolean {
  const seenMs = parseTime(seenIso);
  for (const comment of comments) {
    if (isOwnComment(comment, userId, userName)) continue;
    const createdMs = parseTime(comment.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    if (!Number.isFinite(seenMs)) return true; // never looked, but others have commented
    if (createdMs > seenMs) return true;
  }
  return false;
}

export interface CommentChatSetAuthor {
  /** Stable per-author key (id first, name fallback). */
  key: string;
  name: string;
  detached: boolean;
}

export interface CommentChatSet {
  /** Stable id for React keys: version + earliest comment. */
  key: string;
  /** Generation the comments belong to — clicking the set jumps the preview here. */
  version: number;
  /** Authors who left comments in this burst, in first-seen order (stacked avatars). */
  authors: CommentChatSetAuthor[];
  count: number;
  /** Earliest comment in the burst — where the jump focuses. */
  firstCommentId: string;
  /** Latest comment time (ms) — the set sits in the timeline after the gen it comments on. */
  sortMs: number;
  /** At least one comment in the set is newer than the user's last seen time. */
  hasUnseen: boolean;
}

const DEFAULT_BURST_WINDOW_MS = 60 * 60 * 1000; // 1h — one "sitting" of feedback.

/**
 * Persistent feedback markers for the chat timeline. Comments from OTHER users
 * (own excluded — you know what you left) are grouped per generation, then split
 * into time bursts so each sitting reads as one "{names} left N comments" entry
 * that lives in the chat history. Clicking jumps the preview to that version, so
 * you can travel back to an older feedback set across regenerations.
 */
export function buildCommentChatSets(
  comments: readonly Comment[],
  userId: string | null,
  userName: string | null,
  seenIso: string | null | undefined,
  windowMs: number = DEFAULT_BURST_WINDOW_MS,
): CommentChatSet[] {
  const seenMs = parseTime(seenIso);
  const byVersion = new Map<number, { comment: Comment; createdMs: number }[]>();
  for (const comment of comments) {
    if (isOwnComment(comment, userId, userName)) continue;
    const createdMs = parseTime(comment.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    const version = comment.artifactVersion ?? 1;
    const list = byVersion.get(version);
    if (list) list.push({ comment, createdMs });
    else byVersion.set(version, [{ comment, createdMs }]);
  }

  const sets: CommentChatSet[] = [];
  for (const [version, list] of byVersion) {
    list.sort((a, b) => a.createdMs - b.createdMs);
    let burst: typeof list = [];
    const flush = () => {
      if (burst.length === 0) return;
      const authors: CommentChatSetAuthor[] = [];
      let hasUnseen = false;
      for (const { comment, createdMs } of burst) {
        const detached = comment.authorDetachedReason === "account_deleted";
        const key = detached ? "former-teammate" : (comment.authorId ?? comment.author ?? "unknown");
        if (!authors.some((a) => a.key === key)) {
          authors.push({ key, name: detached ? "Former teammate" : (comment.author ?? "Someone"), detached });
        }
        if (!Number.isFinite(seenMs) || createdMs > seenMs) hasUnseen = true;
      }
      const first = burst[0];
      const last = burst[burst.length - 1];
      if (first && last) {
        sets.push({
          key: `${version}:${first.comment.id}`,
          version,
          authors,
          count: burst.length,
          firstCommentId: first.comment.id,
          sortMs: last.createdMs,
          hasUnseen,
        });
      }
      burst = [];
    };
    let prevMs: number | null = null;
    for (const item of list) {
      if (prevMs !== null && item.createdMs - prevMs > windowMs) flush();
      burst.push(item);
      prevMs = item.createdMs;
    }
    flush();
  }
  return sets.sort((a, b) => a.sortMs - b.sortMs);
}

interface CommentSeenState {
  /** taskId → ISO time the user last viewed this task's comments. */
  seenAt: CommentSeenAtMap;
  /** Mark this task's comments seen up to now (or an explicit ISO). */
  markSeen: (taskId: string, iso?: string) => void;
  /**
   * Seed the seen baseline to now on the FIRST time we load a task's comments,
   * but only if it has never been set. Without this, a fresh device (or the
   * moment this feature ships) has no seen time, so every pre-existing teammate
   * comment would surface as "new" (dot + feedback cards). Baselining on first
   * load means only comments left after the user's first look count as new.
   */
  ensureSeenBaseline: (taskId: string, iso?: string) => void;
}

export const useCommentSeenStore = create<CommentSeenState>()(
  persist(
    (set) => ({
      seenAt: {},
      markSeen: (taskId, iso) =>
        set((state) => ({ seenAt: { ...state.seenAt, [taskId]: iso ?? new Date().toISOString() } })),
      ensureSeenBaseline: (taskId, iso) =>
        set((state) =>
          state.seenAt[taskId] !== undefined
            ? state
            : { seenAt: { ...state.seenAt, [taskId]: iso ?? new Date().toISOString() } },
        ),
    }),
    {
      name: STORAGE_KEYS.commentSeenState,
      storage: createJSONStorage(() => localStateStorage),
    },
  ),
);

registerAuthenticatedStateReset("comment-seen-store", () => {
  useCommentSeenStore.setState({ seenAt: {} });
});
