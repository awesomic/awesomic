/**
 * Seq watermarks for SSE event deduplication.
 *
 * Each SSE event carries a monotonic `seq: number` per session. On reconnect
 * the browser resumes after the watermark and the server replays the tail —
 * without a watermark, replays are processed twice and dispatch handlers fire
 * duplicates (root of the "UI misses fast revision failures" SSE race
 * documented in AGENTS.md).
 *
 * A watermark belongs to ONE subscriber: the stream lifetime that applied the
 * events. It records what that subscriber dispatched, never what another one
 * did. Desktop tabs can mount the same chat twice at once (a chat tab and a
 * view tab beside it); a watermark shared between them let whichever stream
 * heard an event first advance it, and the other dropped the event as already
 * seen — so the visible chat could miss a lifecycle change. Every open
 * watermark therefore tracks its own progress, and two live subscribers each
 * apply every event.
 *
 * A subscriber that ends closes its watermark; its successor opens a fresh one
 * and receives the full server replay (the provider always reset the session's
 * watermark on unmount, so a remount never resumed mid-stream).
 *
 * The module keeps a registry of open watermarks only so `resetWatermark` can
 * reach every subscriber of a session: resetting a chat to an earlier message
 * deletes the later rows, so the server reuses their seqs and each open
 * watermark must accept them again.
 */

export interface SeqWatermark {
  /** Highest seq this subscriber has applied; 0 before the first. */
  current(): number;
  /**
   * Record `seq` as applied if it is newer. Returns true when it advanced,
   * false when the seq was already applied. An undefined / non-number seq is
   * accepted defensively (older backend payloads pre-seq) and leaves the
   * watermark unchanged.
   */
  advance(seq: number | undefined): boolean;
  /** Stop tracking: the subscriber's stream lifetime ended. */
  close(): void;
}

interface OpenWatermark {
  value: number;
}

const openWatermarks = new Map<string, Set<OpenWatermark>>();

/** Open a watermark for one subscriber of `key` (e.g. `chat:<sessionId>`), starting at 0. */
export function openSeqWatermark(key: string): SeqWatermark {
  const state: OpenWatermark = { value: 0 };
  let subscribers = openWatermarks.get(key);
  if (!subscribers) {
    subscribers = new Set();
    openWatermarks.set(key, subscribers);
  }
  subscribers.add(state);
  return {
    current: () => state.value,
    advance(seq) {
      if (typeof seq !== "number" || !Number.isFinite(seq)) return true;
      if (seq <= state.value) return false;
      state.value = seq;
      return true;
    },
    close() {
      const current = openWatermarks.get(key);
      if (!current) return;
      current.delete(state);
      if (current.size === 0) openWatermarks.delete(key);
    },
  };
}

/** Rewind every open watermark for `key` to 0, after the session's history was rewritten. */
export function resetWatermark(key: string): void {
  for (const state of openWatermarks.get(key) ?? []) state.value = 0;
}

/** Test-only: forget every open watermark between test cases. */
export function __resetAllWatermarksForTest(): void {
  openWatermarks.clear();
}
