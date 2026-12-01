/** Tag chips shown in the Made with Awesomic chip row. */
const MAX_TAG_CHIPS = 10;

interface TaggedTrend {
  tags?: readonly string[] | null | undefined;
}

/** Values by how many trends carry them, ties in first-seen order. */
function byFrequency(lists: ReadonlyArray<readonly string[] | null | undefined>): string[] {
  const counts = new Map<string, number>();
  for (const list of lists) {
    for (const raw of list ?? []) {
      const value = raw.trim();
      if (value) counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([value]) => value);
}

/**
 * The tag chips for the loaded trends: the most used first, capped, with the
 * active tag always present even when no loaded trend carries it. Agent and
 * model chips live in the Agents tab, not here; an active `model` filter shows
 * as its own removable chip.
 */
export function trendsFilterTagOptions(items: readonly TaggedTrend[], activeTag: string): string[] {
  const top = byFrequency(items.map((item) => item.tags)).slice(0, MAX_TAG_CHIPS);
  if (!activeTag || top.includes(activeTag)) return top;
  return [activeTag, ...top.slice(0, MAX_TAG_CHIPS - 1)];
}
