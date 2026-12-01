/**
 * Run `work` over `items` with at most `lanes` in flight. The first failure (or
 * the abort) stops new items from starting; every lane settles before the first
 * failure is thrown, so nothing still runs when the caller lets go of a lock or
 * a lease.
 */
export async function runInLanes<T>(
  items: readonly T[],
  lanes: number,
  work: (item: T, index: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let next = 0;
  let stopped = false;
  const lane = async () => {
    while (!stopped && next < items.length) {
      signal?.throwIfAborted();
      const index = next++;
      await work(items[index] as T, index);
    }
  };
  const count = Math.min(Math.max(1, Math.floor(lanes)), items.length);
  const settled = await Promise.allSettled(
    Array.from({ length: count }, () =>
      lane().catch((error) => {
        stopped = true;
        throw error;
      }),
    ),
  );
  const rejected = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");
  if (rejected) throw rejected.reason;
}
