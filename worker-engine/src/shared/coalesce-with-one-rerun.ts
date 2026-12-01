/**
 * Runs `scan` for a key unless one is already running; then it queues one
 * rerun that every later caller shares. So a key has at most one scan running
 * and one waiting, and a caller is always answered by a scan that started
 * after it asked — it never gets a result older than its own request.
 * Callers that share a key must want the same answer: check access before
 * calling, and keep the work itself independent of who asked.
 *
 * Every scan has a deadline of `timeoutMs`. A scan still running at its
 * deadline is abandoned: its callers get an error, `onTimeout` is told once,
 * and the key is freed — the queued rerun starts, or the next request starts a
 * fresh scan. The abandoned scan is not cancelled and whatever it returns later
 * is dropped, so pick a deadline well above the slowest real scan: below it,
 * coalescing holds (one scan per key). A key never runs more than two scans:
 * while an earlier abandoned scan is still running, a second abandoned one
 * holds the key until either of them ends, so a scan that never ends cannot
 * pile up one more scan per deadline.
 *
 * Each caller also stops waiting `timeoutMs` after it asked, so a caller queued
 * behind a stuck scan waits one deadline, not the stuck scan plus its own rerun.
 * Only a scan's own deadline frees the key; a caller giving up does not.
 */
export function coalesceWithOneRerun<T>(opts: {
  timeoutMs: number;
  onTimeout?: (key: string) => void;
}): (key: string, scan: () => Promise<T>) => Promise<T> {
  const slots = new Map<string, { running: Promise<T>; queued?: Promise<T>; startQueued?: () => void }>();
  const abandoned = new Map<string, Set<Promise<void>>>();
  const launch = (key: string, scan: () => Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(new Error(`gave up after ${opts.timeoutMs} ms`));
        opts.onTimeout?.(key);
      }, opts.timeoutMs);
      timer.unref?.();
    });
    // Started on a microtask so a scan that throws synchronously rejects
    // instead of escaping into whoever triggered the queued rerun.
    const work = Promise.resolve().then(scan);
    const running = Promise.race([work, deadline]).finally(() => clearTimeout(timer));
    slots.set(key, { running });
    const settle = () => {
      const slot = slots.get(key);
      if (slot?.running !== running) return;
      if (slot.startQueued) slot.startQueued();
      else slots.delete(key);
    };
    const settleAfterDeadline = () => {
      const live = abandoned.get(key) ?? new Set<Promise<void>>();
      const ended = work.then(
        () => {},
        () => {},
      );
      live.add(ended);
      abandoned.set(key, live);
      void ended.then(() => {
        live.delete(ended);
        if (live.size === 0) abandoned.delete(key);
      });
      // Two abandoned scans are running: free the key only when one of them ends.
      if (live.size > 1) void Promise.race(live).then(settle);
      else settle();
    };
    void running.then(settle, () => (timedOut ? settleAfterDeadline() : settle()));
    return running;
  };
  const join = (key: string, scan: () => Promise<T>): Promise<T> => {
    const slot = slots.get(key);
    if (!slot) return launch(key, scan);
    if (slot.queued) return slot.queued;
    const next = Promise.withResolvers<T>();
    slot.queued = next.promise;
    slot.startQueued = () => {
      launch(key, scan).then(next.resolve, next.reject);
    };
    return next.promise;
  };
  return (key, scan) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const gaveUp = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`gave up after ${opts.timeoutMs} ms`)), opts.timeoutMs);
      timer.unref?.();
    });
    return Promise.race([join(key, scan), gaveUp]).finally(() => clearTimeout(timer));
  };
}
