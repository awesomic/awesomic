/**
 * Runs one message's thumb saves in the order the person tapped them. Two quick taps (up, then
 * down) would otherwise be two requests in flight at once, and whichever the server handled last
 * would win: the saved vote could contradict the thumb on screen.
 */
export function createVoteQueue() {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(messageId: string, save: () => Promise<T>): Promise<T> {
      const run = (tails.get(messageId) ?? Promise.resolve()).catch(() => undefined).then(save);
      const tail = run.catch(() => undefined);
      tails.set(messageId, tail);
      // Drop the entry once nothing newer queued behind it.
      void tail.then(() => {
        if (tails.get(messageId) === tail) tails.delete(messageId);
      });
      return run;
    },
  };
}

interface LedgerEntry<V> {
  /** Taps so far on this card; the newest one is the vote the person sees. */
  revision: number;
  /** The vote the server is known to hold. */
  confirmed: V | null;
  /** Saves not yet answered. */
  pending: number;
}

/**
 * What the server holds for one card while taps are still being saved. A save that fails puts
 * the card back to the server's vote only when no later tap has changed it since: comparing
 * vote values is not enough (up, down, up looks the same as up).
 */
export function createVoteLedger<V extends string>() {
  const entries = new Map<string, LedgerEntry<V>>();
  const settle = (messageId: string, entry: LedgerEntry<V>) => {
    entry.pending -= 1;
    if (entry.pending === 0) entries.delete(messageId);
  };
  return {
    /** A tap, with the vote shown just before it. Returns the tap's revision. */
    begin(messageId: string, shown: V | null): number {
      const entry = entries.get(messageId) ?? { revision: 0, confirmed: shown, pending: 0 };
      // Nothing in flight: what is on screen is what the server holds.
      if (entry.pending === 0) entry.confirmed = shown;
      entry.revision += 1;
      entry.pending += 1;
      entries.set(messageId, entry);
      return entry.revision;
    },
    /** The save for tap `revision` went through. */
    saved(messageId: string, vote: V | null): void {
      const entry = entries.get(messageId);
      if (!entry) return;
      entry.confirmed = vote;
      settle(messageId, entry);
    },
    /** The save failed. Returns the vote to show again, or `undefined` when a later tap owns the card now. */
    failed(messageId: string, revision: number): { vote: V | null } | undefined {
      const entry = entries.get(messageId);
      if (!entry) return undefined;
      const restore = entry.revision === revision ? { vote: entry.confirmed } : undefined;
      settle(messageId, entry);
      return restore;
    },
  };
}
