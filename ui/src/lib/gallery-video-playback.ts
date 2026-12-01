export type GalleryVideoOperationKind = "load" | "start";

interface QueuedOperation {
  key: string;
  token: symbol;
  ownerId: string;
  kind: GalleryVideoOperationKind;
  run: () => Promise<void>;
  onStop?: (() => void) | undefined;
}

/**
 * Page-global admission for expensive gallery video work. Loads and starts run
 * at most `maxConcurrentOperations` at a time; there is no cap on how many
 * covers play at once (every visible cover plays, off-screen ones are released
 * by their card).
 */
export class GalleryVideoPlaybackCoordinator {
  private readonly maxConcurrentOperations: number;
  private activeOperations = 0;
  private readonly playing = new Map<string, { token: symbol; onStop?: (() => void) | undefined }>();
  private readonly pendingTokens = new Map<string, symbol>();
  private queue: QueuedOperation[] = [];

  constructor(maxConcurrentOperations = 2) {
    this.maxConcurrentOperations = maxConcurrentOperations;
  }

  schedule(
    ownerId: string,
    kind: GalleryVideoOperationKind,
    run: () => Promise<void>,
    onStop?: () => void,
  ): () => void {
    const key = `${ownerId}:${kind}`;
    if (this.pendingTokens.has(key) || (kind === "start" && this.playing.has(ownerId))) return () => {};
    const token = Symbol(key);
    this.pendingTokens.set(key, token);
    this.queue.push({ key, token, ownerId, kind, run, onStop });
    this.pump();
    return () => this.cancel(ownerId, key, token);
  }

  /** Invoke play synchronously inside a live user gesture, when an operation slot is free. */
  startNow(ownerId: string, run: () => Promise<void>, onStop?: () => void): boolean {
    const current = this.playing.get(ownerId);
    if (current) {
      void run().catch(() => {
        if (this.playing.get(ownerId)?.token === current.token) this.stop(ownerId);
      });
      return true;
    }
    if (this.activeOperations >= this.maxConcurrentOperations) return false;
    const token = Symbol(`${ownerId}:start-now`);
    this.playing.set(ownerId, { token, onStop });
    this.activeOperations += 1;
    let result: Promise<void>;
    try {
      result = run();
    } catch (error) {
      result = Promise.reject(error);
    }
    void result
      .catch(() => {
        if (this.playing.get(ownerId)?.token === token) this.playing.delete(ownerId);
      })
      .finally(() => {
        this.activeOperations -= 1;
        this.pump();
      });
    return true;
  }

  stop(ownerId: string): void {
    const onStop = this.playing.get(ownerId)?.onStop;
    this.playing.delete(ownerId);
    this.pendingTokens.delete(`${ownerId}:start`);
    onStop?.();
    this.queue = this.queue.filter((operation) => {
      if (operation.ownerId !== ownerId || operation.kind !== "start") return true;
      if (this.pendingTokens.get(operation.key) === operation.token) this.pendingTokens.delete(operation.key);
      return false;
    });
    this.pump();
  }

  release(ownerId: string): void {
    this.stop(ownerId);
    this.pendingTokens.delete(`${ownerId}:load`);
    this.pendingTokens.delete(`${ownerId}:start`);
    this.queue = this.queue.filter((operation) => {
      if (operation.ownerId !== ownerId) return true;
      if (this.pendingTokens.get(operation.key) === operation.token) this.pendingTokens.delete(operation.key);
      return false;
    });
  }

  snapshot(): { activeOperations: number; queuedOperations: number; playing: number } {
    return {
      activeOperations: this.activeOperations,
      queuedOperations: this.queue.length,
      playing: this.playing.size,
    };
  }

  private cancel(ownerId: string, key: string, token: symbol): void {
    const index = this.queue.findIndex((operation) => operation.key === key && operation.token === token);
    if (index >= 0) this.queue.splice(index, 1);
    if (this.pendingTokens.get(key) === token) this.pendingTokens.delete(key);
    if (this.playing.get(ownerId)?.token === token) this.stop(ownerId);
  }

  private pump(): void {
    while (this.activeOperations < this.maxConcurrentOperations) {
      const operation = this.queue.shift();
      if (!operation) return;
      this.activeOperations += 1;
      if (operation.kind === "start") {
        this.playing.set(operation.ownerId, { token: operation.token, onStop: operation.onStop });
      }

      void Promise.resolve()
        .then(() => {
          if (this.pendingTokens.get(operation.key) === operation.token) return operation.run();
        })
        .catch(() => {
          if (operation.kind === "start" && this.playing.get(operation.ownerId)?.token === operation.token) {
            this.playing.delete(operation.ownerId);
          }
        })
        .finally(() => {
          this.activeOperations -= 1;
          if (this.pendingTokens.get(operation.key) === operation.token) {
            this.pendingTokens.delete(operation.key);
          }
          this.pump();
        });
    }
  }
}

export const galleryVideoPlaybackCoordinator = new GalleryVideoPlaybackCoordinator(2);
