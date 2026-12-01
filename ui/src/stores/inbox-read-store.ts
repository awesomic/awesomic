import { toast } from "sonner";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
// Relative imports only: `bun test` does not resolve the `@/` alias reliably for
// zustand stores and their static imports (AGENTS.md § Conditional gotchas).
import { clearTaskReadReceipt, markTaskReadReceipt, markTaskReadReceipts } from "../api/task-read-receipts";
import { localStateStorage, STORAGE_KEYS } from "../lib/storage-keys";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";

/**
 * Gmail-style read receipts for inbox chats, keyed by task id → ISO activity
 * time. The server owns the truth so a chat read on one device reads as read on
 * the next; this map mirrors it, absorbs optimistic writes while a request is in
 * flight, and keeps the UI answerable offline.
 */
export type InboxReadAtMap = Record<string, string>;

/** Parse an ISO timestamp to epoch ms; `NaN` for missing/malformed input. */
export function parseTime(iso: string | null | undefined): number {
  if (!iso) return Number.NaN;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function shouldUpdateReceipt(current: string | undefined, next: string): boolean {
  if (current === next) return false;
  const currentMs = parseTime(current);
  const nextMs = parseTime(next);
  return !(Number.isFinite(currentMs) && Number.isFinite(nextMs) && nextMs <= currentMs);
}

/**
 * Pick the newest parseable ISO among candidates. Returns `null` when none are
 * valid.
 */
export function newestActivityIso(...candidates: ReadonlyArray<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Number.NEGATIVE_INFINITY;
  for (const candidate of candidates) {
    const ms = parseTime(candidate);
    if (!Number.isFinite(ms)) continue;
    if (ms >= bestMs) {
      bestMs = ms;
      best = candidate as string;
    }
  }
  return best;
}

export interface InboxReadTask {
  id: string;
  lastActivityAt?: string | null;
  createdAt: string;
  /**
   * When the chat last held something new to read. Absent only for a row from a
   * cache written before the server sent it, which falls back to the old
   * behaviour for one poll.
   */
  contentAt?: string | null;
}

/**
 * A chat is UNREAD when it was never acknowledged, or something new to read
 * arrived after the acknowledged time. Fail-open to UNREAD on missing/malformed
 * timestamps so genuinely new work is never silently hidden.
 *
 * The comparison is against `contentAt` — the newest message — and not against
 * `lastActivityAt`, which is when the chat was last *touched*. The two differ
 * whenever bookkeeping writes a chat's row without adding a line: a status
 * change, a preview capture, a rename. Comparing against the touch lit the dot
 * over a chat whose transcript had not changed, and no amount of reopening it
 * helped, because reopening acknowledged the same instant it was already at.
 *
 * Callers that render the *currently open* chat should suppress the unread
 * marker for that row (`active ? false : isTaskUnread(...)`) — the open chat
 * is definitionally being read, even when live activity has not yet been
 * written into the sidebar/task poll projection.
 */
export function isTaskUnread(task: InboxReadTask, readAt: InboxReadAtMap): boolean {
  const seen = readAt[task.id];
  if (!seen) return true; // never acknowledged → unread (Gmail-faithful default)
  const seenMs = parseTime(seen);
  if (!Number.isFinite(seenMs)) return true; // malformed receipt → fail open
  const contentMs = parseTime(task.contentAt ?? task.lastActivityAt ?? task.createdAt);
  if (!Number.isFinite(contentMs)) return true; // malformed activity → fail open
  return contentMs > seenMs;
}

interface InboxReadState {
  /** taskId → acknowledged activity ISO. Absent key = unread. */
  readAt: InboxReadAtMap;
  /**
   * taskId → number of unsettled server writes. A count, not a flag: a quick
   * read/unread double-tap has two writes in flight, and the first to settle
   * must not reopen the chat to a `hydrateFromServer` poll while the second is
   * still travelling.
   */
  pending: Record<string, number>;
  /** Adopt the server's receipts, leaving in-flight optimistic writes alone. */
  hydrateFromServer: (entries: ReadonlyArray<{ id: string; readActivityAt: string | null | undefined }>) => void;
  /** Acknowledge a chat up to `activityIso` (its lastActivityAt ?? createdAt). */
  markRead: (taskId: string, activityIso: string | null | undefined) => void;
  /**
   * Acknowledge a chat the user never opened — a swipe, not a visit — so the
   * receipt has to reach the server itself. Opening a chat keeps using the
   * heartbeat in the sidebar controller, which owns its own cadence.
   */
  markReadEverywhere: (taskId: string, activityIso: string | null | undefined) => Promise<void>;
  /** Drop the receipt so the chat shows unread again, here and on every device. */
  markUnread: (taskId: string) => Promise<void>;
  /** Acknowledge a batch (only the currently-visible chats, each at its own activity). */
  markAllRead: (
    entries: ReadonlyArray<{ id: string; activityAt: string | null | undefined }>,
    options?: { force?: boolean },
  ) => Promise<void>;
}

type ReadStoreSet = (
  partial: Partial<InboxReadState> | ((state: InboxReadState) => Partial<InboxReadState> | InboxReadState),
) => void;

/**
 * Opening a chat writes the receipt locally while the sidebar heartbeat posts
 * it outside this store, so there is no `pending` entry to protect it. Hold the
 * local value for one poll cycle instead, or the chat flips back to unread
 * until the next poll.
 */
const LOCAL_RECEIPT_GRACE_MS = 30_000;
const localWriteAt = new Map<string, number>();

let writeSequence = 0;
const latestWrite = new Map<string, number>();

function beginWrite(set: ReadStoreSet, taskId: string): number {
  const token = ++writeSequence;
  latestWrite.set(taskId, token);
  set((state) => ({ pending: { ...state.pending, [taskId]: (state.pending[taskId] ?? 0) + 1 } }));
  return token;
}

function endWrite(set: ReadStoreSet, taskId: string): void {
  set((state) => {
    const remaining = (state.pending[taskId] ?? 0) - 1;
    const pending = { ...state.pending };
    if (remaining > 0) pending[taskId] = remaining;
    else delete pending[taskId];
    return { pending };
  });
}

/**
 * Per-task write queue. A read and an unread issued back to back are opposite
 * mutations on the same row, and HTTP gives no ordering guarantee: the earlier
 * POST can land after the later DELETE and resurrect a receipt the user just
 * cleared. Chaining the requests per task makes the server see them in the
 * order the user made them.
 */
const writeQueues = new Map<string, Promise<unknown>>();

/** The server refuses a batch above this, so the client never builds one. */
export const READ_RECEIPT_BATCH_LIMIT = 100;

function enqueueWrite(taskId: string, run: () => Promise<void>): Promise<void> {
  const previous = writeQueues.get(taskId) ?? Promise.resolve();
  const next = previous.then(run, run);
  writeQueues.set(taskId, next);
  void next
    .catch(() => {})
    .finally(() => {
      if (writeQueues.get(taskId) === next) writeQueues.delete(taskId);
    });
  return next;
}

/** Only the newest write may undo itself; an older failure must not win. */
function isLatestWrite(taskId: string, token: number): boolean {
  return latestWrite.get(taskId) === token;
}

/**
 * A batch reserves a slot in EVERY affected chat's queue for its whole flight,
 * not just for a tick: a single-chat toggle made mid-batch must land after it,
 * or the batch's write would resurrect a receipt the user just cleared.
 */
function enqueueBatchWrite(taskIds: readonly string[], run: () => Promise<void>): Promise<void> {
  const pendingBefore = taskIds.map((taskId) => writeQueues.get(taskId) ?? Promise.resolve());
  const gate = Promise.allSettled(pendingBefore).then(run);
  for (const taskId of taskIds) {
    const reservation = gate.catch(() => {});
    writeQueues.set(taskId, reservation);
    void reservation.finally(() => {
      if (writeQueues.get(taskId) === reservation) writeQueues.delete(taskId);
    });
  }
  return gate;
}

function writeReceiptThrough(set: ReadStoreSet, get: () => InboxReadState, taskId: string, iso: string): Promise<void> {
  const previous = get().readAt[taskId];
  const token = beginWrite(set, taskId);
  set((state) => ({ readAt: { ...state.readAt, [taskId]: iso } }));
  const write = enqueueWrite(taskId, () => markTaskReadReceipt(taskId, iso))
    .catch((error) => {
      if (!isLatestWrite(taskId, token)) throw error;
      set((state) => {
        const next = { ...state.readAt };
        if (previous === undefined) delete next[taskId];
        else next[taskId] = previous;
        return { readAt: next };
      });
      throw error;
    })
    .finally(() => endWrite(set, taskId));
  // Legacy callers fire and forget; explicit actions still receive this same rejecting promise.
  void write.catch(() => {});
  return write;
}

export const useInboxReadStore = create<InboxReadState>()(
  persist(
    (set, get) => ({
      readAt: {},
      pending: {},
      hydrateFromServer: (entries) =>
        set((state) => {
          let changed = false;
          const next = { ...state.readAt };
          const now = Date.now();
          for (const entry of entries) {
            if (state.pending[entry.id]) continue;
            const localAt = localWriteAt.get(entry.id);
            if (localAt !== undefined) {
              if (now - localAt < LOCAL_RECEIPT_GRACE_MS) continue;
              localWriteAt.delete(entry.id);
            }
            const server = entry.readActivityAt ?? null;
            if (server === null) {
              if (entry.id in next) {
                delete next[entry.id];
                changed = true;
              }
              continue;
            }
            if (next[entry.id] === server) continue;
            next[entry.id] = server;
            changed = true;
          }
          return changed ? { readAt: next } : state;
        }),
      markRead: (taskId, activityIso) =>
        set((state) => {
          const iso = activityIso ?? new Date().toISOString();
          const current = state.readAt[taskId];
          if (!shouldUpdateReceipt(current, iso)) return state;
          localWriteAt.set(taskId, Date.now());
          return { readAt: { ...state.readAt, [taskId]: iso } };
        }),
      markReadEverywhere: (taskId, activityIso) => {
        return writeReceiptThrough(set, get, taskId, activityIso ?? new Date().toISOString());
      },
      markUnread: (taskId) => {
        const previous = get().readAt[taskId];
        const token = beginWrite(set, taskId);
        set((state) => {
          if (!(taskId in state.readAt)) return state;
          const next = { ...state.readAt };
          delete next[taskId];
          return { readAt: next };
        });
        const write = enqueueWrite(taskId, () => clearTaskReadReceipt(taskId))
          .catch((error) => {
            if (!isLatestWrite(taskId, token)) throw error;
            set((state) => {
              const next = { ...state.readAt };
              if (previous === undefined) delete next[taskId];
              else next[taskId] = previous;
              return { readAt: next };
            });
            throw error;
          })
          .finally(() => endWrite(set, taskId));
        void write.catch(() => {});
        return write;
      },
      markAllRead: (entries, options) => {
        // Marking the whole list read never opens those chats, so nothing else
        // will post the receipts. They travel as ONE request: a per-chat POST
        // each would spend the per-user receipt budget inside a single tap and
        // leave every chat past the twentieth rejected and rolled back.
        const changed: Array<{ taskId: string; activityAt: string }> = [];
        for (const { id, activityAt } of entries) {
          const iso = activityAt ?? new Date().toISOString();
          // `force` writes receipts this device already holds: the server may have lost one (marked unread elsewhere).
          if (!options?.force && !shouldUpdateReceipt(get().readAt[id], iso)) continue;
          changed.push({ taskId: id, activityAt: iso });
        }
        if (changed.length === 0) return Promise.resolve();

        const previous = new Map(changed.map(({ taskId }) => [taskId, get().readAt[taskId]]));
        const tokens = new Map(changed.map(({ taskId }) => [taskId, beginWrite(set, taskId)]));
        set((state) => {
          const next = { ...state.readAt };
          // A forced entry may be older than what this device already holds: never move the local receipt back.
          for (const { taskId, activityAt } of changed) {
            const held = next[taskId];
            next[taskId] = held && held > activityAt ? held : activityAt;
          }
          return { readAt: next };
        });
        // Sent in server-sized chunks — one oversized request would be refused
        // outright and roll the whole tap back. Every affected chat is reserved
        // up front, for the whole multi-chunk flight: reserving per chunk would
        // let a chat in a later chunk be toggled unread and then overwritten
        // when its chunk finally goes out.
        const chunks: Array<typeof changed> = [];
        for (let index = 0; index < changed.length; index += READ_RECEIPT_BATCH_LIMIT) {
          chunks.push(changed.slice(index, index + READ_RECEIPT_BATCH_LIMIT));
        }
        // A chunk that already reached the server is durable: rolling it back
        // locally would only be undone by the next poll, which turns a failed
        // tap into a silent partial success.
        const persisted = new Set<string>();
        // Settles when the receipts are on the server (or rolled back), so a caller can refresh after it.
        return enqueueBatchWrite(
          changed.map((entry) => entry.taskId),
          async () => {
            for (const chunk of chunks) {
              await markTaskReadReceipts(chunk);
              for (const { taskId } of chunk) persisted.add(taskId);
            }
          },
        )
          .catch(() => {
            set((state) => {
              const next = { ...state.readAt };
              for (const { taskId } of changed) {
                if (persisted.has(taskId)) continue;
                if (!isLatestWrite(taskId, tokens.get(taskId) ?? -1)) continue;
                const before = previous.get(taskId);
                if (before === undefined) delete next[taskId];
                else next[taskId] = before;
              }
              return { readAt: next };
            });
            // The marks just came back; say so rather than undo the tap silently.
            toast.error("Couldn't mark chats as read. Try again.");
          })
          .finally(() => {
            for (const { taskId } of changed) endWrite(set, taskId);
          });
      },
    }),
    {
      name: STORAGE_KEYS.inboxReadState,
      storage: createJSONStorage(() => localStateStorage),
      // `pending` counts requests in flight in THIS tab. Persisting it would
      // restore a count no request is left to settle, and every later poll
      // would skip that chat forever — the receipts would stop mirroring.
      partialize: (state) => ({ readAt: state.readAt }),
    },
  ),
);

registerAuthenticatedStateReset("inbox-read-store", () => {
  localWriteAt.clear();
  latestWrite.clear();
  writeQueues.clear();
  useInboxReadStore.setState({ readAt: {}, pending: {} });
});
