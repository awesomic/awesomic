/**
 * Coalesce concurrent export requests for the same (run_id, format, hash).
 *
 * v1 (this commit): single-process in-memory coalesce. Concurrent callers in
 * the SAME process share the in-flight Promise — first caller does the work,
 * subsequent callers await the same result.
 *
 * Cross-process coalesce (multiple worker replicas hitting the same key) is
 * deferred to commit 6 where SSE wiring lands; until then the DB UNIQUE
 * constraint on (run_id, format, artifact_hash) is the cross-process safety
 * net — second writer's INSERT fails 23505 and the route falls back to
 * polling the existing row. Spec Req 8.3.
 */

const inflight = new Map<string, Promise<unknown>>();

/**
 * Run `worker` keyed by `key`. Concurrent callers with the same key share
 * the original Promise. The map entry clears once the worker settles.
 */
export async function withExportLock<T>(key: string, worker: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;

  const p = worker().finally(() => {
    if (inflight.get(key) === p) inflight.delete(key);
  });
  inflight.set(key, p);
  return p;
}

/** Test helper — clears the in-flight map between tests. */
export function clearInflightForTesting(): void {
  inflight.clear();
}
