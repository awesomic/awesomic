/**
 * How many hidden tabs keep a live page. Every tab on screen does, plus this
 * many of the most recently used hidden ones: switching back to one of those
 * shows its page exactly as it was left — scroll, composer, open session —
 * instead of rebuilding it. Each kept page holds its whole DOM and transcript,
 * so a long chat costs hundreds of MB per hidden tab; two covers flipping
 * between a few tabs. An evicted tab unmounts; its draft, attachments and
 * reading position survive in their stores and come back when it is shown.
 */
export const KEEP_ALIVE_HIDDEN_TAB_LIMIT = 2;

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/**
 * The tabs to keep mounted, most recently used first: the active tab, the other
 * tabs on screen, then the previously mounted ones in the order they were left.
 * Hidden tabs past `hiddenCap` drop off the end; tabs on screen never do.
 * Returns `previous` itself when nothing changed.
 */
export function mountedTabIds(
  previous: readonly string[],
  layoutTabIds: readonly string[],
  activeTabId: string | null,
  liveTabIds: ReadonlySet<string>,
  hiddenCap: number,
): readonly string[] {
  const front: string[] = [];
  for (const id of [activeTabId, ...layoutTabIds]) {
    if (id && liveTabIds.has(id) && !front.includes(id)) front.push(id);
  }
  const rest = previous.filter((id) => liveTabIds.has(id) && !front.includes(id));
  const next = [...front, ...rest.slice(0, Math.max(0, hiddenCap))];
  return sameIds(next, previous) ? previous : next;
}

/**
 * The order mounted tabs render in: where each already was, new ones appended.
 * Recency must not reorder siblings, or React would move their DOM nodes and an
 * embedded frame reloads whenever its node moves.
 */
export function stableMountOrder(previous: readonly string[], ids: readonly string[]): readonly string[] {
  const wanted = new Set(ids);
  const kept = previous.filter((id) => wanted.has(id));
  const next = [...kept, ...ids.filter((id) => !kept.includes(id))];
  return sameIds(next, previous) ? previous : next;
}
