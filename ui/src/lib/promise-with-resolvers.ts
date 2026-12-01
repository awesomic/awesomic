/**
 * `Promise.withResolvers` for browsers that ship everything else we use.
 *
 * The vendored Editor Starter tree calls it directly — `editor/caching/indexeddb.ts`
 * opens the cache with it and `editor/utils/upload.ts` awaits an upload with it —
 * and the API only reached Safari in 17.4. On Safari 17.1 the video editor died
 * on its first IndexedDB open with `Promise.withResolvers is not a function`,
 * taking the whole editor route with it.
 *
 * This is a missing runtime global, not syntax, so no `build.target` can produce
 * it: esbuild rewrites syntax and leaves globals alone. The install therefore
 * happens at the app entry, before any lazily imported editor chunk is
 * evaluated, rather than as one more deviation inside the vendored tree that has
 * to stay mergeable with upstream.
 */

interface PromiseWithResolvers<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

/**
 * Installs the polyfill on `target` unless it already has a working one.
 *
 * Takes the constructor as an argument rather than reaching for the global so
 * the behaviour is testable without mutating the test runner's own `Promise`.
 * A native implementation always wins: this only fills a gap.
 */
export function installPromiseWithResolvers(target: PromiseConstructor): void {
  if (typeof (target as { withResolvers?: unknown }).withResolvers === "function") return;
  Object.defineProperty(target, "withResolvers", {
    // The spec defines `withResolvers` as generic on `this`, so a subclass gets
    // its own promise back. `new this(...)` preserves that; `new Promise(...)`
    // would quietly hand every subclass a base promise.
    value: function withResolvers<T>(this: PromiseConstructor): PromiseWithResolvers<T> {
      let resolve!: (value: T | PromiseLike<T>) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new this<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    },
    // Matches the native property attributes, so feature detection and any
    // later native implementation behave the same as on a browser that has it.
    writable: true,
    enumerable: false,
    configurable: true,
  });
}
