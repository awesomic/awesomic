/** In-memory pub/sub + list/BLPOP + string-key double for the cross-worker relays: several "workers" share one instance. */
type Listener = (channel: string, message: string) => void;

export class FakeRedis {
  private readonly listeners: Array<{ channels: Set<string>; listener: Listener }> = [];
  private readonly lists = new Map<string, string[]>();
  private readonly waiters = new Map<string, Array<(value: string) => void>>();

  async publish(channel: string, message: string): Promise<number> {
    const receivers = this.listeners.filter((entry) => entry.channels.has(channel));
    for (const entry of receivers) queueMicrotask(() => entry.listener(channel, message));
    return receivers.length;
  }

  async rpush(key: string, value: string): Promise<number> {
    const waiting = this.waiters.get(key)?.shift();
    if (waiting) {
      waiting(value);
      return 1;
    }
    const list = this.lists.get(key) ?? [];
    list.push(value);
    this.lists.set(key, list);
    return list.length;
  }

  async expire(): Promise<number> {
    return 1;
  }

  private readonly values = new Map<string, { value: string; expiresAt: number }>();

  async set(key: string, value: string, _mode: "PX", ttlMs: number): Promise<"OK"> {
    this.values.set(key, { value, expiresAt: Date.now() + ttlMs });
    return "OK";
  }

  async get(key: string): Promise<string | null> {
    const entry = this.values.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.values.delete(key);
      return null;
    }
    return entry.value;
  }

  /**
   * The two scripts the live-turn relay sends, recognised by what they call: delete `key` only
   * while it holds `value`; set `key` to `value` for `ttlMs` only while it is absent or holds `value`.
   * Any other script is refused, so a changed script cannot pass against this double unnoticed.
   */
  async eval(script: string, _numKeys: number, key: string, value: string, ttlMs?: string): Promise<number | "OK"> {
    const current = await this.get(key);
    if (script.includes("redis.call('del', KEYS[1])") && !script.includes("'set'")) {
      if (current !== value) return 0;
      return this.values.delete(key) ? 1 : 0;
    }
    if (script.includes("owner == false or owner == ARGV[1]") && script.includes("'PX'") && ttlMs !== undefined) {
      if (current !== null && current !== value) return 0;
      return this.set(key, value, "PX", Number(ttlMs));
    }
    throw new Error(`FakeRedis does not implement this script: ${script}`);
  }

  /** One subscriber connection (one worker). */
  subscriber() {
    const channels = new Set<string>();
    const entry = { channels, listener: (() => undefined) as Listener };
    const self = this;
    return {
      on(_event: "message", listener: Listener) {
        entry.listener = listener;
        if (!self.listeners.includes(entry)) self.listeners.push(entry);
        return this;
      },
      async subscribe(channel: string) {
        channels.add(channel);
        return channels.size;
      },
      /** The worker goes away: it stops hearing requests. */
      close() {
        const index = self.listeners.indexOf(entry);
        if (index >= 0) self.listeners.splice(index, 1);
      },
    };
  }

  /** One dedicated blocking connection. Timeouts are in seconds, fractions allowed. */
  blocking() {
    let reject: ((error: Error) => void) | null = null;
    const self = this;
    return {
      blpop(key: string, timeoutSec: number): Promise<[string, string] | null> {
        const queued = self.lists.get(key)?.shift();
        if (queued !== undefined) return Promise.resolve([key, queued]);
        return new Promise((resolve, rejectPop) => {
          reject = rejectPop;
          const waiters = self.waiters.get(key) ?? [];
          const waiter = (value: string) => {
            clearTimeout(timer);
            resolve([key, value]);
          };
          const timer = setTimeout(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            resolve(null);
          }, timeoutSec * 1000);
          waiters.push(waiter);
          self.waiters.set(key, waiters);
        });
      },
      disconnect() {
        reject?.(new Error("Connection is closed."));
      },
    };
  }
}
