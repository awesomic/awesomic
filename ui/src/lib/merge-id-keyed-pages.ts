/** How an incoming cursor page combines with the pages already on screen. */
export type IdKeyedPageMode = "replace" | "append" | "refresh";

/**
 * Accumulate cursor pages of an id-keyed list.
 *
 * `replace` discards prior pages — the right mode after a filter or query
 * change, whose cursor chain is a different chain. `append` and `refresh`
 * upsert by id, so a row the server repeats across two pages (which keyset
 * paging does whenever `last_activity_at` ties) appears once, keeps the
 * position it already had, and takes the incoming object's fresher fields.
 *
 * It deliberately does NOT reorder: order comes from `existing`. A caller that
 * renders raw server order must therefore never use `refresh` — a refreshed
 * page whose activity order changed would keep the stale relative order until
 * the next `replace`. Callers that sort downstream (Inbox) are unaffected.
 */
export function mergeIdKeyedPages<T extends { id: string }>(
  existing: readonly T[],
  incoming: readonly T[],
  mode: IdKeyedPageMode,
): T[] {
  if (mode === "replace") return [...incoming];
  const byId = new Map(existing.map((task) => [task.id, task]));
  for (const task of incoming) byId.set(task.id, task);
  return [...byId.values()];
}
