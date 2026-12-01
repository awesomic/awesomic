import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
// Relative imports only: `bun test` does not resolve the `@/` alias reliably for
// zustand stores and their static imports (AGENTS.md § Conditional gotchas).
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { readCachedUser, storedDraftBelongsTo } from "./auth-session-state";
import { registerAuthenticatedStateReset, registerAuthenticatedStateRestore } from "./authenticated-state-registry";

/**
 * Unsent chat-composer text, per task. It exists nowhere else — not on the
 * server, not in a task row — so it is persisted: a manual refresh, a crash, a
 * closed tab, or a phone killing the app in the background runs no cleanup, and
 * only an already-written copy survives that. Logout clears it with every other
 * authenticated store.
 */

/** Long prose is the point, but a runaway paste must not exhaust the origin quota. */
export const MAX_DRAFT_CHARS = 100_000;
/** A draft nobody came back to within a week is abandoned, not in progress. */
export const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Every keystroke rewrites the whole map, so an unbounded map would eventually
 * fill the origin quota and silently stop saving new drafts. Keep the newest.
 */
export const MAX_DRAFTS = 20;

export interface AgentDraft {
  text: string;
  savedAt: number;
}

interface AgentDraftState {
  draftByTask: Record<string, AgentDraft>;
  /** Blank text retires the task's draft; anything else replaces it. */
  setDraft: (taskId: string, text: string) => void;
  readDraft: (taskId: string) => string;
}

function isLive(draft: AgentDraft | undefined, now: number): draft is AgentDraft {
  return draft !== undefined && now - draft.savedAt < DRAFT_TTL_MS;
}

/**
 * Stored drafts cross a boundary the app does not own — an older build, an
 * extension or a hand edit can leave valid JSON in another shape. Parse once
 * here and keep only well-formed entries, capped like a typed draft, so nothing
 * downstream can throw or carry an oversized draft back into storage.
 */
function parseStoredDrafts(value: unknown): Record<string, AgentDraft> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        (entry): entry is [string, AgentDraft] =>
          typeof entry[1]?.text === "string" && Number.isFinite(entry[1]?.savedAt),
      )
      .map(([taskId, draft]) => [
        taskId,
        // A future date (a clock set back, or another writer) would never expire.
        { text: draft.text.slice(0, MAX_DRAFT_CHARS), savedAt: Math.min(draft.savedAt, Date.now()) },
      ]),
  );
}

/** The `limit` most recently saved drafts. */
function newestDrafts(drafts: Record<string, AgentDraft>, limit: number): Record<string, AgentDraft> {
  return Object.fromEntries(
    Object.entries(drafts)
      .sort(([, left], [, right]) => right.savedAt - left.savedAt)
      .slice(0, limit),
  );
}

function liveDrafts(drafts: Record<string, AgentDraft>, now: number): Record<string, AgentDraft> {
  return Object.fromEntries(Object.entries(drafts).filter(([, draft]) => isLive(draft, now)));
}

export const useAgentDraftStore = create<AgentDraftState>()(
  persist(
    (set, get) => ({
      draftByTask: {},
      setDraft: (taskId, text) =>
        set((state) => {
          const now = Date.now();
          const { [taskId]: _replaced, ...others } = liveDrafts(state.draftByTask, now);
          if (!text.trim()) return { draftByTask: newestDrafts(others, MAX_DRAFTS) };
          // Make room first so the draft being typed is never the one evicted.
          return {
            draftByTask: {
              ...newestDrafts(others, MAX_DRAFTS - 1),
              [taskId]: { text: text.slice(0, MAX_DRAFT_CHARS), savedAt: now },
            },
          };
        }),
      readDraft: (taskId) => {
        // The drafts carry the id of the account they belong to. The account
        // that owns one reads it; anyone else does not — the admin who returns
        // from an impersonation keeps their own session, and the client's chat
        // draft is not theirs.
        if (!storedDraftBelongsTo(readCachedUser()?.id)) return "";
        const draft = get().draftByTask[taskId];
        return isLive(draft, Date.now()) ? draft.text : "";
      },
    }),
    {
      name: STORAGE_KEYS.agentDraftText,
      storage: createJSONStorage(() => localStateStorage),
      partialize: (state) => ({ draftByTask: state.draftByTask }),
      merge: (persisted, current) => ({
        ...current,
        draftByTask: parseStoredDrafts((persisted as { draftByTask?: unknown } | null)?.draftByTask),
      }),
    },
  ),
);

// Every write replaces the whole stored map, so a second browser tab that loaded
// before this one typed would overwrite this tab's draft with its stale copy.
// Re-reading on the cross-tab `storage` event keeps both tabs on the same map.
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("storage", (event) => {
    if (event.key === STORAGE_KEYS.agentDraftText) void useAgentDraftStore.persist.rehydrate();
  });
}

// Loading only reads the stored map, so expired prose would stay on disk until
// the next keystroke. Write the pruned map back after every load instead; the
// write happens only when something expired, so tabs cannot echo it forever.
function retireExpiredDrafts(): void {
  const { draftByTask } = useAgentDraftStore.getState();
  const live = liveDrafts(draftByTask, Date.now());
  if (Object.keys(live).length !== Object.keys(draftByTask).length) useAgentDraftStore.setState({ draftByTask: live });
}
retireExpiredDrafts();
useAgentDraftStore.persist.onFinishHydration(retireExpiredDrafts);

registerAuthenticatedStateReset("agent-draft-store", () => {
  useAgentDraftStore.setState({ draftByTask: {} });
});

/**
 * The stored map, read the way the store reads it back.
 *
 * The store keeps its own copy of the map in memory, and the ordinary key
 * holds the drafts of the account that is signed in now. A handoff moves those
 * drafts between accounts in storage, so the copy in memory is read again from
 * there: without it the store would still hold the drafts of the account that
 * just left, and the next keystroke would write them over the new account's.
 */
function readStoredDraftMap(): Record<string, AgentDraft> {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.agentDraftText);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as { state?: { draftByTask?: unknown } } | null;
    return parseStoredDrafts(parsed?.state?.draftByTask);
  } catch {
    return {};
  }
}

registerAuthenticatedStateRestore("agent-draft-store", () => {
  useAgentDraftStore.setState({ draftByTask: readStoredDraftMap() });
});
