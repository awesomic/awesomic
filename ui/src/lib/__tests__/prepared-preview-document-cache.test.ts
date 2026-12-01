import { describe, expect, it } from "bun:test";
import {
  buildPreparedPreviewDocumentCacheKey,
  buildPreparedPreviewDocumentIdentity,
  isPreparedPreviewDocumentInteractive,
  PREPARED_PREVIEW_CACHE_MAX_ENTRIES,
  PREPARED_PREVIEW_CACHE_MAX_ENTRY_BYTES,
  PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS,
  PREPARED_PREVIEW_CACHE_MAX_TOTAL_BYTES,
  PreparedPreviewDocumentCache,
  PreparedPreviewDocumentCapacityError,
} from "../prepared-preview-document-cache";

describe("PreparedPreviewDocumentCache", () => {
  it("returns cached documents and promotes hits to the most-recently-used position", () => {
    const cache = new PreparedPreviewDocumentCache({ maxEntries: 2, maxTotalBytes: 100, maxEntryBytes: 100 });
    cache.set("a", "alpha");
    cache.set("b", "beta");

    expect(cache.get("a")).toBe("alpha");
    cache.set("c", "gamma");

    expect(cache.get("a")).toBe("alpha");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe("gamma");
  });

  it("enforces the production entry-count bound", () => {
    const cache = new PreparedPreviewDocumentCache();
    for (let index = 0; index <= PREPARED_PREVIEW_CACHE_MAX_ENTRIES; index += 1) {
      cache.set(`slide-${index}`, `<html>${index}</html>`);
    }

    expect(cache.size).toBe(PREPARED_PREVIEW_CACHE_MAX_ENTRIES);
    expect(cache.get("slide-0")).toBeUndefined();
    expect(cache.get(`slide-${PREPARED_PREVIEW_CACHE_MAX_ENTRIES}`)).toBe(
      `<html>${PREPARED_PREVIEW_CACHE_MAX_ENTRIES}</html>`,
    );
  });

  it("uses estimated UTF-16 bytes for total eviction and bypasses oversized entries", () => {
    const cache = new PreparedPreviewDocumentCache({ maxEntries: 12, maxTotalBytes: 12, maxEntryBytes: 8 });
    cache.set("a", "abc");
    cache.set("b", "def");
    cache.set("c", "g");

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("def");
    expect(cache.get("c")).toBe("g");
    expect(cache.set("oversized", "12345")).toBe(false);
    expect(cache.get("oversized")).toBeUndefined();
  });

  it("pins the reviewed production byte limits", () => {
    expect(PREPARED_PREVIEW_CACHE_MAX_ENTRY_BYTES).toBe(12 * 1024 * 1024);
    expect(PREPARED_PREVIEW_CACHE_MAX_TOTAL_BYTES).toBe(48 * 1024 * 1024);
    expect(PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS).toBe(12);
  });

  it("coalesces concurrent loads and caches the shared result", async () => {
    const cache = new PreparedPreviewDocumentCache();
    let loadCount = 0;
    let resolveLoad: ((html: string) => void) | undefined;
    const loader = () => {
      loadCount += 1;
      return new Promise<string>((resolve) => {
        resolveLoad = resolve;
      });
    };

    const thumbnailLoad = cache.getOrLoad("slide", loader);
    const mainPreviewLoad = cache.getOrLoad("slide", loader);

    expect(loadCount).toBe(1);
    expect(cache.pendingSize).toBe(1);
    resolveLoad?.("<html>shared</html>");
    expect(await thumbnailLoad).toBe("<html>shared</html>");
    expect(await mainPreviewLoad).toBe("<html>shared</html>");
    expect(cache.pendingSize).toBe(0);
    expect(await cache.getOrLoad("slide", loader)).toBe("<html>shared</html>");
    expect(loadCount).toBe(1);
  });

  it("coalesces lazy documents separately from eager thumbnail HTML", async () => {
    const cache = new PreparedPreviewDocumentCache();
    let loadCount = 0;
    const document = {
      html: "<html>lazy</html>",
      documentNonce: "nonce-1",
      source: "<html>lazy</html>",
      lazyAssets: new Map([
        ["asset-1", { url: "https://studio.test/api/agent/sessions/s/files/a.png", kind: "image" as const }],
      ]),
    };
    const loader = async () => {
      loadCount += 1;
      return document;
    };

    cache.set("slide", "<html>thumbnail</html>");
    const [first, second] = await Promise.all([
      cache.getOrLoadLazy("slide", loader),
      cache.getOrLoadLazy("slide", loader),
    ]);

    expect(first).toBe(document);
    expect(second).toBe(document);
    expect(loadCount).toBe(1);
    expect(cache.get("slide")).toBe("<html>thumbnail</html>");
    expect(cache.size).toBe(2);
  });

  it("evicts rejected work so a later caller can retry", async () => {
    const cache = new PreparedPreviewDocumentCache();
    let loadCount = 0;

    await expect(
      cache.getOrLoad("slide", async () => {
        loadCount += 1;
        throw new Error("first load failed");
      }),
    ).rejects.toThrow("first load failed");

    expect(
      await cache.getOrLoad("slide", async () => {
        loadCount += 1;
        return "<html>retry</html>";
      }),
    ).toBe("<html>retry</html>");
    expect(loadCount).toBe(2);
  });

  it("aborts shared work and clears resolved entries when disposed", async () => {
    const cache = new PreparedPreviewDocumentCache();
    cache.set("resolved", "<html>resolved</html>");
    let aborted = false;
    const pending = cache.getOrLoad(
      "pending",
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new Error("aborted"));
            },
            { once: true },
          );
        }),
    );

    cache.dispose();

    await expect(pending).rejects.toThrow("aborted");
    expect(aborted).toBe(true);
    expect(cache.size).toBe(0);
    expect(cache.pendingSize).toBe(0);
  });

  it("bounds pending work and protects only live active-subscriber leases", async () => {
    const cache = new PreparedPreviewDocumentCache({
      maxEntries: 2,
      maxTotalBytes: 100,
      maxEntryBytes: 100,
      maxPendingLoads: 2,
    });
    let firstAborted = false;
    const never = (onAbort?: () => void) => (signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => {
            onAbort?.();
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });

    const first = cache.getOrLoad(
      "first",
      never(() => (firstAborted = true)),
    );
    const second = cache.acquire("second", never());
    const secondSettled = second.promise.catch((error: unknown) => error);
    const third = cache.acquire("third", never());
    const thirdSettled = third.promise.catch((error: unknown) => error);

    await expect(first).rejects.toThrow("aborted");
    expect(firstAborted).toBe(true);
    expect(cache.pendingSize).toBe(2);
    await expect(cache.getOrLoad("fourth", never())).rejects.toBeInstanceOf(PreparedPreviewDocumentCapacityError);

    second.release();
    const fourth = cache.getOrLoad("fourth", never());
    expect(await secondSettled).toBeInstanceOf(Error);
    expect(cache.pendingSize).toBe(2);

    third.release();
    cache.dispose();
    await Promise.allSettled([thirdSettled, fourth]);
  });
});

describe("buildPreparedPreviewDocumentCacheKey", () => {
  it("misses when refresh or historical-version source URLs change", () => {
    const live = buildPreparedPreviewDocumentCacheKey(
      "https://studio.test/api/agent/sessions/s1/files/slides/slide-01/index.html",
      "https://studio.test/api/agent/sessions/s1/files/slides/slide-01/index.html",
    );
    const refreshed = buildPreparedPreviewDocumentCacheKey(
      "https://studio.test/api/agent/sessions/s1/files/slides/slide-01/index.html?k=1",
      "https://studio.test/api/agent/sessions/s1/files/slides/slide-01/index.html?k=1",
    );
    const historical = buildPreparedPreviewDocumentCacheKey(
      "https://studio.test/api/agent/sessions/s1/files/slides/slide-01/index.html",
      "https://studio.test/api/files/file-1/versions/3/content",
    );

    expect(refreshed).not.toBe(live);
    expect(historical).not.toBe(live);
  });

  it("never stores bearer, capability, or authorization credentials in keys", () => {
    const key = buildPreparedPreviewDocumentCacheKey(
      "https://studio.test/slide.html?k=2&access_token=top-secret&capability=cap-secret&credentials=creds-secret",
      "https://studio.test/slide.html?authorization=auth-secret&bearer_token=bear-secret&auth-token=token-secret&k=2",
    );

    expect(key).not.toContain("top-secret");
    expect(key).not.toContain("access_token");
    expect(key).not.toContain("cap-secret");
    expect(key).not.toContain("auth-secret");
    expect(key).not.toContain("bear-secret");
    expect(key).not.toContain("creds-secret");
    expect(key).not.toContain("token-secret");
    expect(key).toContain("k=2");
  });
});

describe("buildPreparedPreviewDocumentIdentity", () => {
  it("changes across sessions, paths, and historical versions", () => {
    const live = buildPreparedPreviewDocumentIdentity("session-1", "slides/slide-01/index.html");

    expect(buildPreparedPreviewDocumentIdentity("session-2", "slides/slide-01/index.html")).not.toBe(live);
    expect(buildPreparedPreviewDocumentIdentity("session-1", "slides/slide-02/index.html")).not.toBe(live);
    expect(
      buildPreparedPreviewDocumentIdentity("session-1", "slides/slide-01/index.html", {
        fileId: "file-1",
        versionNumber: 2,
      }),
    ).not.toBe(live);
  });

  it("enables overlays only for the document identity actually rendered", () => {
    const slideOne = buildPreparedPreviewDocumentIdentity("session-1", "slides/slide-01/index.html");
    const slideTwo = buildPreparedPreviewDocumentIdentity("session-1", "slides/slide-02/index.html");

    expect(isPreparedPreviewDocumentInteractive(slideTwo, slideOne)).toBe(false);
    expect(isPreparedPreviewDocumentInteractive(slideTwo, null)).toBe(false);
    expect(isPreparedPreviewDocumentInteractive(null, slideOne)).toBe(false);
    expect(isPreparedPreviewDocumentInteractive(slideTwo, slideTwo)).toBe(true);
  });
});
