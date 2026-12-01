/**
 * Move the item identified by `fromId` to the slot currently held by `overId`,
 * returning a NEW array (pure; safe for optimistic state). No-op (returns the
 * same reference) when ids are equal or either id is absent.
 */
export function moveItemTo<T>(items: T[], idOf: (x: T) => string, fromId: string, overId: string): T[] {
  if (fromId === overId) return items;
  const ids = items.map(idOf);
  const fromIdx = ids.indexOf(fromId);
  const toIdx = ids.indexOf(overId);
  if (fromIdx < 0 || toIdx < 0) return items;
  const next = [...items];
  const [moved] = next.splice(fromIdx, 1);
  if (moved === undefined) return items; // unreachable (fromIdx is in range) — satisfies noUncheckedIndexedAccess
  next.splice(toIdx, 0, moved);
  return next;
}
