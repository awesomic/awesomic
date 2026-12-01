import { isStudioCredentialParameter } from "./agent-preview-assets";
import type { PreparedAgentPreviewDocument } from "./agent-preview-lazy-assets";

export const PREPARED_PREVIEW_CACHE_MAX_ENTRIES = 12;
export const PREPARED_PREVIEW_CACHE_MAX_TOTAL_BYTES = 48 * 1024 * 1024;
export const PREPARED_PREVIEW_CACHE_MAX_ENTRY_BYTES = 12 * 1024 * 1024;
export const PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS = 12;
export const PREPARED_PREVIEW_LOAD_TIMEOUT_MS = 30_000;

interface PreparedPreviewDocumentCacheLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
  maxPendingLoads?: number;
  loadTimeoutMs?: number;
}

interface PreparedPreviewDocumentCacheEntry {
  html: string;
  estimatedBytes: number;
}

interface PreparedLazyPreviewDocumentCacheEntry {
  document: PreparedAgentPreviewDocument;
  estimatedBytes: number;
}

const DEFAULT_LIMITS: PreparedPreviewDocumentCacheLimits = {
  maxEntries: PREPARED_PREVIEW_CACHE_MAX_ENTRIES,
  maxTotalBytes: PREPARED_PREVIEW_CACHE_MAX_TOTAL_BYTES,
  maxEntryBytes: PREPARED_PREVIEW_CACHE_MAX_ENTRY_BYTES,
  maxPendingLoads: PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS,
  loadTimeoutMs: PREPARED_PREVIEW_LOAD_TIMEOUT_MS,
};

interface PendingPreparedPreviewDocument {
  activeSubscribers: number;
  controller: AbortController;
  promise: Promise<string>;
}

interface PendingPreparedLazyPreviewDocument {
  activeSubscribers: number;
  controller: AbortController;
  promise: Promise<PreparedAgentPreviewDocument>;
}

interface PreparedPreviewDocumentLoadLease {
  promise: Promise<string>;
  release: () => void;
}

interface PreparedLazyPreviewDocumentLoadLease {
  promise: Promise<PreparedAgentPreviewDocument>;
  release: () => void;
}

export class PreparedPreviewDocumentLoadTimeoutError extends Error {
  constructor() {
    super("Preview took too long to load.");
    this.name = "PreparedPreviewDocumentLoadTimeoutError";
  }
}

export class PreparedPreviewDocumentCapacityError extends Error {
  constructor() {
    super("Prepared preview document load capacity reached.");
    this.name = "PreparedPreviewDocumentCapacityError";
  }
}

/**
 * Session-scoped LRU of fully prepared preview documents. In-flight work is
 * cache-owned and coalesced so a thumbnail and the main preview never repeat
 * the same fetch+inline pipeline. Callers only ignore stale results; disposing
 * the whole session/auth-scoped cache is what aborts shared work.
 */
export class PreparedPreviewDocumentCache {
  private readonly entries = new Map<string, PreparedPreviewDocumentCacheEntry>();
  private readonly pending = new Map<string, PendingPreparedPreviewDocument>();
  private readonly lazyEntries = new Map<string, PreparedLazyPreviewDocumentCacheEntry>();
  private readonly lazyPending = new Map<string, PendingPreparedLazyPreviewDocument>();
  private readonly limits: PreparedPreviewDocumentCacheLimits;
  private totalEstimatedBytes = 0;
  private generation = 0;

  constructor(limits: PreparedPreviewDocumentCacheLimits = DEFAULT_LIMITS) {
    this.limits = limits;
  }

  get size(): number {
    return this.entries.size + this.lazyEntries.size;
  }

  get pendingSize(): number {
    return this.pending.size + this.lazyPending.size;
  }

  get(key: string): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.html;
  }

  set(key: string, html: string): boolean {
    const estimatedBytes = html.length * 2;
    if (estimatedBytes > this.limits.maxEntryBytes) return false;

    const previous = this.entries.get(key);
    if (previous) {
      this.entries.delete(key);
      this.totalEstimatedBytes -= previous.estimatedBytes;
    }

    this.entries.set(key, { html, estimatedBytes });
    this.totalEstimatedBytes += estimatedBytes;
    this.evictToLimits();
    return this.entries.has(key);
  }

  getOrLoad(key: string, loader: (signal: AbortSignal) => Promise<string>): Promise<string> {
    const cached = this.get(key);
    if (cached !== undefined) return Promise.resolve(cached);

    const existing = this.pending.get(key);
    if (existing) return existing.promise;

    if (!this.makeRoomForPendingLoad()) {
      return Promise.reject(new PreparedPreviewDocumentCapacityError());
    }
    const controller = new AbortController();
    const loadGeneration = this.generation;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let pendingPromise: Promise<string>;
    const loaded = new Promise<string>((resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () =>
          reject(
            // A leased load displaced for the main preview settles as a capacity
            // wait, so its holder asks again instead of treating it as teardown.
            controller.signal.reason instanceof PreparedPreviewDocumentCapacityError
              ? controller.signal.reason
              : new DOMException("Prepared preview document load aborted.", "AbortError"),
          ),
        { once: true },
      );
      timeoutId = setTimeout(() => {
        reject(new PreparedPreviewDocumentLoadTimeoutError());
        controller.abort();
      }, this.limits.loadTimeoutMs ?? PREPARED_PREVIEW_LOAD_TIMEOUT_MS);
      void loader(controller.signal).then(resolve, reject);
    });
    pendingPromise = loaded
      .then((html) => {
        if (this.generation === loadGeneration) this.set(key, html);
        return html;
      })
      .finally(() => {
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (this.pending.get(key)?.promise === pendingPromise) this.pending.delete(key);
      });
    this.pending.set(key, { activeSubscribers: 0, controller, promise: pendingPromise });
    return pendingPromise;
  }

  acquire(key: string, loader: (signal: AbortSignal) => Promise<string>): PreparedPreviewDocumentLoadLease {
    const promise = this.getOrLoad(key, loader);
    const pending = this.pending.get(key);
    if (!pending) return { promise, release: () => {} };

    pending.activeSubscribers += 1;
    let released = false;
    return {
      promise,
      release: () => {
        if (released) return;
        released = true;
        pending.activeSubscribers = Math.max(0, pending.activeSubscribers - 1);
      },
    };
  }

  getOrLoadLazy(
    key: string,
    loader: (signal: AbortSignal) => Promise<PreparedAgentPreviewDocument>,
  ): Promise<PreparedAgentPreviewDocument> {
    const cached = this.getLazy(key);
    if (cached) return Promise.resolve(cached);

    const existing = this.lazyPending.get(key);
    if (existing) return existing.promise;
    if (!this.makeRoomForPendingLoad({ mainPreview: true })) {
      return Promise.reject(new PreparedPreviewDocumentCapacityError());
    }

    const controller = new AbortController();
    const loadGeneration = this.generation;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let pendingPromise: Promise<PreparedAgentPreviewDocument>;
    const loaded = new Promise<PreparedAgentPreviewDocument>((resolve, reject) => {
      controller.signal.addEventListener(
        "abort",
        () => reject(new DOMException("Prepared preview document load aborted.", "AbortError")),
        { once: true },
      );
      timeoutId = setTimeout(() => {
        reject(new PreparedPreviewDocumentLoadTimeoutError());
        controller.abort();
      }, this.limits.loadTimeoutMs ?? PREPARED_PREVIEW_LOAD_TIMEOUT_MS);
      void loader(controller.signal).then(resolve, reject);
    });
    pendingPromise = loaded
      .then((document) => {
        if (this.generation === loadGeneration) this.setLazy(key, document);
        return document;
      })
      .finally(() => {
        if (timeoutId !== null) clearTimeout(timeoutId);
        if (this.lazyPending.get(key)?.promise === pendingPromise) this.lazyPending.delete(key);
      });
    this.lazyPending.set(key, { activeSubscribers: 0, controller, promise: pendingPromise });
    return pendingPromise;
  }

  acquireLazy(
    key: string,
    loader: (signal: AbortSignal) => Promise<PreparedAgentPreviewDocument>,
  ): PreparedLazyPreviewDocumentLoadLease {
    const promise = this.getOrLoadLazy(key, loader);
    const pending = this.lazyPending.get(key);
    if (!pending) return { promise, release: () => {} };
    pending.activeSubscribers += 1;
    let released = false;
    return {
      promise,
      release: () => {
        if (released) return;
        released = true;
        pending.activeSubscribers = Math.max(0, pending.activeSubscribers - 1);
      },
    };
  }

  dispose(): void {
    this.generation += 1;
    for (const { controller } of this.pending.values()) controller.abort();
    for (const { controller } of this.lazyPending.values()) controller.abort();
    this.pending.clear();
    this.lazyPending.clear();
    this.entries.clear();
    this.lazyEntries.clear();
    this.totalEstimatedBytes = 0;
  }

  private evictToLimits(): void {
    while (
      this.entries.size + this.lazyEntries.size > this.limits.maxEntries ||
      this.totalEstimatedBytes > this.limits.maxTotalBytes
    ) {
      const oldestKey = this.entries.keys().next().value;
      const oldestLazyKey = this.lazyEntries.keys().next().value;
      if (typeof oldestKey !== "string" && typeof oldestLazyKey !== "string") return;
      const oldest =
        typeof oldestKey === "string"
          ? this.entries.get(oldestKey)
          : typeof oldestLazyKey === "string"
            ? this.lazyEntries.get(oldestLazyKey)
            : undefined;
      if (typeof oldestKey === "string") this.entries.delete(oldestKey);
      else if (typeof oldestLazyKey === "string") this.lazyEntries.delete(oldestLazyKey);
      if (oldest) this.totalEstimatedBytes -= oldest.estimatedBytes;
    }
  }

  /**
   * Free a pending-load slot. Unleased work goes first. The main preview may
   * also displace a leased thumbnail load: the slide the user opened must never
   * fail for capacity, while a displaced thumbnail settles with a capacity error
   * and loads again once a slot frees.
   */
  private makeRoomForPendingLoad({ mainPreview = false }: { mainPreview?: boolean } = {}): boolean {
    const maxPendingLoads = this.limits.maxPendingLoads ?? PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS;
    if (this.pending.size + this.lazyPending.size < maxPendingLoads) return true;

    for (const [key, pending] of this.pending) {
      if (pending.activeSubscribers > 0) continue;
      this.pending.delete(key);
      pending.controller.abort();
      return true;
    }
    for (const [key, pending] of this.lazyPending) {
      if (pending.activeSubscribers > 0) continue;
      this.lazyPending.delete(key);
      pending.controller.abort();
      return true;
    }
    if (!mainPreview) return false;
    const [thumbnailKey, thumbnail] = this.pending.entries().next().value ?? [];
    if (thumbnailKey === undefined || !thumbnail) return false;
    this.pending.delete(thumbnailKey);
    thumbnail.controller.abort(new PreparedPreviewDocumentCapacityError());
    return true;
  }

  private getLazy(key: string): PreparedAgentPreviewDocument | undefined {
    const entry = this.lazyEntries.get(key);
    if (!entry) return undefined;
    this.lazyEntries.delete(key);
    this.lazyEntries.set(key, entry);
    return entry.document;
  }

  private setLazy(key: string, document: PreparedAgentPreviewDocument): boolean {
    const manifestBytes = [...document.lazyAssets.entries()].reduce(
      (total, [id, asset]) => total + (id.length + asset.url.length + asset.kind.length) * 2,
      0,
    );
    const estimatedBytes = (document.html.length + document.source.length) * 2 + manifestBytes;
    if (estimatedBytes > this.limits.maxEntryBytes) return false;
    const previous = this.lazyEntries.get(key);
    if (previous) {
      this.lazyEntries.delete(key);
      this.totalEstimatedBytes -= previous.estimatedBytes;
    }
    this.lazyEntries.set(key, { document, estimatedBytes });
    this.totalEstimatedBytes += estimatedBytes;
    this.evictToLimits();
    return this.lazyEntries.has(key);
  }
}

/**
 * Keys the prepared source document by content-affecting, token-free URLs.
 * The cache instance itself is recreated when auth changes, so access tokens
 * never need to enter key material.
 */
export function buildPreparedPreviewDocumentCacheKey(previewUrl: string, sourceUrl: string): string {
  return JSON.stringify([withoutPreviewCredentials(previewUrl), withoutPreviewCredentials(sourceUrl)]);
}

export function buildPreparedPreviewDocumentIdentity(
  sessionId: string,
  path: string,
  versionSource?: { fileId: string; versionNumber: number } | null,
): string {
  return JSON.stringify([
    sessionId,
    path,
    versionSource ? { fileId: versionSource.fileId, versionNumber: versionSource.versionNumber } : null,
  ]);
}

export function isPreparedPreviewDocumentInteractive(
  requestedIdentity: string | null,
  renderedIdentity: string | null,
): boolean {
  return requestedIdentity !== null && requestedIdentity === renderedIdentity;
}

function decodedQueryKey(entry: string): string {
  const raw = entry.split("=", 1)[0] ?? "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function withoutPreviewCredentials(value: string): string {
  try {
    const parsed = new URL(value);
    for (const key of [...parsed.searchParams.keys()])
      if (isStudioCredentialParameter(key)) parsed.searchParams.delete(key);
    return parsed.toString();
  } catch {
    const [splitPath, query = ""] = value.split("?", 2);
    const path = splitPath ?? value;
    if (!query) return value;
    const kept = query
      .split("&")
      .filter(Boolean)
      .filter((entry) => !isStudioCredentialParameter(decodedQueryKey(entry)));
    return kept.length ? `${path}?${kept.join("&")}` : path;
  }
}
