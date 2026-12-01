export class PollUserLimiter {
  private readonly counts = new Map<string, number>();
  constructor(private readonly max: number) {}
  tryAcquire(userId: string): (() => void) | null {
    const current = this.counts.get(userId) ?? 0;
    if (current >= this.max) return null;
    this.counts.set(userId, current + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.counts.get(userId) ?? 1) - 1;
      if (next === 0) this.counts.delete(userId);
      else this.counts.set(userId, next);
    };
  }
}
export const connectPollUsers = new PollUserLimiter(2);
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return Bun.sleep(ms);
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", aborted, { once: true });
    function done() {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    }
  });
}
