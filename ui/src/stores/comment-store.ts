import { create } from "zustand";
import * as commentsApi from "../api/comments";
import type { Comment, CreateCommentRequest, UpdateCommentRequest } from "../api/types";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import { useCommentSeenStore } from "./comment-seen-store";

const EMPTY: Comment[] = [];
const EMPTY_IDS: string[] = [];

/** Which threads the panel + board show: open (default) or resolved. */
export type CommentFilter = "open" | "resolved";

interface CommentStore {
  comments: Record<string, Comment[]>;
  isCommentMode: boolean;
  /** Task whose comments are currently replacing chat; null supports local playground mode. */
  commentModeTaskId: string | null;
  /** Drives both the panel list and the on-board pins so they stay mirrored. */
  commentFilter: CommentFilter;
  selectedCommentId: string | null;
  /** Thread the Comments panel asked to focus — scrolls + highlights its pin on
      the preview without opening the on-canvas popover (the panel shows it). */
  focusedCommentId: string | null;
  /** Bumped on every `focusComment` call (even re-focusing the same id) so the
      preview re-scrolls to the pin on a repeat request — e.g. clicking a
      composer chip whose comment is already the focused one. */
  focusTick: number;
  /** Comments tagged into the composer (per task) via "Add to message". The
      composer renders them as chips and sends them together with the prompt. */
  staged: Record<string, string[]>;
  /** The generation each task's preview is pinned to (null = latest). Comments are
      stamped with and filtered by it, and the chat and its preview can sit in
      different panes, so it lives here rather than in either page. */
  pinnedGeneration: Record<string, number | null>;
  /** Per task and document (`detachedQuoteKey`): the passage comments whose
      passage the document no longer holds. Written by the Markdown comment layer
      each time it re-finds the passages; the panel marks them instead of dropping
      them. Keyed by document, so two previews of different files never overwrite
      each other's. */
  detachedQuoteIds: Record<string, string[]>;
  revising: boolean;

  fetchComments: (threadId: string) => Promise<void>;
  addComment: (threadId: string, data: CreateCommentRequest) => Promise<Comment>;
  updateComment: (id: string, threadId: string, data: UpdateCommentRequest) => Promise<void>;
  removeComment: (id: string, threadId: string) => Promise<void>;
  setCommentMode: (on: boolean, threadId?: string) => void;
  setCommentFilter: (filter: CommentFilter) => void;
  selectComment: (id: string | null) => void;
  focusComment: (id: string | null) => void;
  stageComments: (threadId: string, ids: string[]) => void;
  unstageComment: (threadId: string, id: string) => void;
  clearStaged: (threadId: string) => void;
  getStaged: (threadId: string) => string[];
  getComments: (threadId: string) => Comment[];
  setPinnedGeneration: (threadId: string, generation: number | null) => void;
  setDetachedQuoteIds: (threadId: string, targetPath: string, ids: string[]) => void;
  setRevising: (revising: boolean) => void;
}

export const useCommentStore = create<CommentStore>()((set, get) => ({
  comments: {},
  isCommentMode: false,
  commentModeTaskId: null,
  commentFilter: "open",
  selectedCommentId: null,
  focusedCommentId: null,
  focusTick: 0,
  staged: {},
  pinnedGeneration: {},
  detachedQuoteIds: {},
  revising: false,

  fetchComments: async (threadId) => {
    const list = await commentsApi.listComments(threadId);
    set((state) => ({
      comments: { ...state.comments, [threadId]: list },
    }));
    // First load of this task's comments seeds the "seen" baseline so existing
    // teammate comments aren't flagged as new (dot + feedback cards). No-op once
    // set, so a real markSeen (opening comment mode) still wins afterwards.
    useCommentSeenStore.getState().ensureSeenBaseline(threadId);
  },

  addComment: async (threadId, data) => {
    const comment = await commentsApi.createComment(threadId, data);
    set((state) => {
      const existing = state.comments[threadId] ?? EMPTY;
      return {
        comments: { ...state.comments, [threadId]: [...existing, comment] },
      };
    });
    return comment;
  },

  updateComment: async (id, threadId, data) => {
    const updated = await commentsApi.updateComment(id, data);
    set((state) => {
      const existing = state.comments[threadId] ?? EMPTY;
      return {
        comments: {
          ...state.comments,
          [threadId]: existing.map((c) => (c.id === id ? updated : c)),
        },
      };
    });
  },

  removeComment: async (id, threadId) => {
    await commentsApi.deleteComment(id);
    set((state) => {
      const existing = state.comments[threadId] ?? EMPTY;
      const stagedForThread = state.staged[threadId];
      return {
        comments: {
          ...state.comments,
          [threadId]: existing.filter((c) => c.id !== id),
        },
        selectedCommentId: state.selectedCommentId === id ? null : state.selectedCommentId,
        // A deleted comment can't ride along in the composer — drop its chip.
        staged: stagedForThread?.includes(id)
          ? { ...state.staged, [threadId]: stagedForThread.filter((sid) => sid !== id) }
          : state.staged,
      };
    });
  },

  // Always (re)enter comment mode on the open list — resolved is an opt-in view.
  setCommentMode: (on, threadId) =>
    set({
      isCommentMode: on,
      commentModeTaskId: on ? (threadId ?? null) : null,
      commentFilter: "open",
      selectedCommentId: null,
      focusedCommentId: null,
    }),

  setCommentFilter: (filter) => set({ commentFilter: filter, selectedCommentId: null, focusedCommentId: null }),

  // Selecting via a canvas pin clears any panel focus so the two don't fight.
  selectComment: (id) => set({ selectedCommentId: id, focusedCommentId: null }),

  focusComment: (id) => set((s) => ({ focusedCommentId: id, selectedCommentId: null, focusTick: s.focusTick + 1 })),

  stageComments: (threadId, ids) =>
    set((state) => {
      const existing = state.staged[threadId] ?? [];
      const merged = [...existing];
      for (const id of ids) if (!merged.includes(id)) merged.push(id);
      return merged.length === existing.length ? {} : { staged: { ...state.staged, [threadId]: merged } };
    }),

  unstageComment: (threadId, id) =>
    set((state) => {
      const existing = state.staged[threadId];
      if (!existing?.includes(id)) return {};
      return { staged: { ...state.staged, [threadId]: existing.filter((sid) => sid !== id) } };
    }),

  clearStaged: (threadId) =>
    set((state) => {
      if (!state.staged[threadId]) return {};
      const next = { ...state.staged };
      delete next[threadId];
      return { staged: next };
    }),

  getStaged: (threadId) => get().staged[threadId] ?? EMPTY_IDS,

  getComments: (threadId) => get().comments[threadId] ?? EMPTY,

  setPinnedGeneration: (threadId, generation) =>
    set((state) =>
      (state.pinnedGeneration[threadId] ?? null) === generation
        ? state
        : { pinnedGeneration: { ...state.pinnedGeneration, [threadId]: generation } },
    ),

  setDetachedQuoteIds: (threadId, targetPath, ids) =>
    set((state) => {
      const key = detachedQuoteKey(threadId, targetPath);
      const current = state.detachedQuoteIds[key] ?? EMPTY_IDS;
      if (current.length === ids.length && current.every((id, i) => id === ids[i])) return state;
      return { detachedQuoteIds: { ...state.detachedQuoteIds, [key]: ids.length > 0 ? ids : EMPTY_IDS } };
    }),

  setRevising: (revising) => set({ revising }),
}));

/** The `detachedQuoteIds` key for one task's document. */
export function detachedQuoteKey(threadId: string, targetPath: string): string {
  return `${threadId}\n${targetPath}`;
}

const pinHolders = new Map<string, number>();

/**
 * Keeps `taskId`'s pinned generation while a page of that chat is live. The
 * returned release drops the pin once the chat's last page lets go and
 * `stillOpen()` reports nothing keeps the chat around (a kept-alive tab that is
 * merely hidden still does), so a reopened chat starts on the latest generation
 * instead of stamping new comments with an old one.
 */
export function holdPinnedGeneration(taskId: string, stillOpen: () => boolean): () => void {
  pinHolders.set(taskId, (pinHolders.get(taskId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (pinHolders.get(taskId) ?? 1) - 1;
    if (left > 0) {
      pinHolders.set(taskId, left);
      return;
    }
    pinHolders.delete(taskId);
    if (!stillOpen()) useCommentStore.getState().setPinnedGeneration(taskId, null);
  };
}

registerAuthenticatedStateReset("comment-store", () => {
  useCommentStore.setState({
    comments: {},
    isCommentMode: false,
    commentModeTaskId: null,
    commentFilter: "open",
    selectedCommentId: null,
    focusedCommentId: null,
    focusTick: 0,
    staged: {},
    pinnedGeneration: {},
    detachedQuoteIds: {},
    revising: false,
  });
});
