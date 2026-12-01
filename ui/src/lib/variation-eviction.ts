import type { VariantHead } from "../stores/variation-store";

/**
 * Pure helpers for bounding the variation store's persisted footprint.
 *
 * The variation store persists `completedVariations` (keyed by runId) to
 * localStorage and would otherwise grow forever. When the keyspace exceeds
 * `maxSize`, the oldest insertion-order entries are evicted; any dependent
 * maps (`variationsRunByTask`, `variantHeads`) are cleaned up so stale keys
 * do not point at dropped runIds.
 *
 * All functions are pure — no side effects, no store reads. Extracted from
 * `variation-store.saveCompletedVariation` so the eviction policy can be unit
 * tested independently of zustand.
 */

export interface EvictionResult<T> {
  /** New map with oldest entries removed if `map` exceeded `maxSize`. */
  next: Record<string, T>;
  /** IDs that were evicted (insertion-order oldest first). Empty if no eviction happened. */
  evicted: string[];
}

/**
 * Cap `map`'s keyspace at `maxSize`, evicting oldest-first. `Object.keys`
 * iteration order for string keys preserves insertion order (ES2015+), which
 * matches the "oldest completion wins the boot" policy callers expect.
 */
export function evictOldestEntries<T>(map: Record<string, T>, maxSize: number): EvictionResult<T> {
  const keys = Object.keys(map);
  if (keys.length <= maxSize) {
    return { next: map, evicted: [] };
  }
  const toRemove = keys.slice(0, keys.length - maxSize);
  const next = { ...map };
  for (const k of toRemove) delete next[k];
  return { next, evicted: toRemove };
}

/** Drop entries from a taskId → runId map whose runId is in `evictedRunIds`. */
export function pruneRunMapByEvictedIds(map: Record<string, string>, evictedRunIds: string[]): Record<string, string> {
  if (evictedRunIds.length === 0) return map;
  const evictedSet = new Set(evictedRunIds);
  const next = { ...map };
  for (const [tid, rid] of Object.entries(next)) {
    if (evictedSet.has(rid)) delete next[tid];
  }
  return next;
}

/**
 * Drop variant heads whose runId points at an evicted run. Empty task entries
 * collapse out entirely so the outer map doesn't accrete dead taskIds.
 *
 * Returns the original reference when nothing changed — consumers can use
 * referential equality to skip a store write.
 */
export function pruneVariantHeadsByEvictedIds(
  variantHeads: Record<string, Record<string, VariantHead>>,
  evictedRunIds: string[],
): Record<string, Record<string, VariantHead>> {
  if (evictedRunIds.length === 0) return variantHeads;
  const evictedSet = new Set(evictedRunIds);
  const next = { ...variantHeads };
  let mutated = false;
  for (const [tid, heads] of Object.entries(next)) {
    const filtered: Record<string, VariantHead> = {};
    let hadChange = false;
    for (const [variantPhase, head] of Object.entries(heads)) {
      if (evictedSet.has(head.runId)) {
        hadChange = true;
        continue;
      }
      filtered[variantPhase] = head;
    }
    if (!hadChange) continue;
    mutated = true;
    if (Object.keys(filtered).length === 0) {
      delete next[tid];
    } else {
      next[tid] = filtered;
    }
  }
  return mutated ? next : variantHeads;
}
