import { describe, expect, it } from "bun:test";
import type { PreparedAgentPreviewDocument } from "@/lib/agent-preview-lazy-assets";
import {
  PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS,
  PreparedPreviewDocumentCache,
  PreparedPreviewDocumentCapacityError,
} from "@/lib/prepared-preview-document-cache";
import { thumbnailLoadOutcome } from "../thumbnail-load-outcome";

describe("thumbnailLoadOutcome", () => {
  // A filmstrip's visibility buffer can mount more thumbnails than the cache's
  // pending-load cap. Every mounted thumbnail holds a lease, so nothing can be
  // evicted and the overflow rejects with a capacity error. Treating that as a
  // permanent failure would leave "Preview unavailable" on a slide that is fine.
  it("asks the caller to retry when the cache is momentarily at capacity", () => {
    expect(thumbnailLoadOutcome(new PreparedPreviewDocumentCapacityError())).toBe("retry");
  });

  it("reports a genuine load failure as failed", () => {
    expect(thumbnailLoadOutcome(new Error("404"))).toBe("failed");
  });

  it("ignores an abort, which is a teardown and not a failure", () => {
    expect(thumbnailLoadOutcome(new DOMException("aborted", "AbortError"))).toBe("ignore");
  });

  it("treats a non-Error rejection as a failure rather than silently blanking", () => {
    expect(thumbnailLoadOutcome("boom")).toBe("failed");
  });
});

describe("main slide preview against a filmstrip that fills the cache", () => {
  it("gets a slot by displacing a thumbnail, which then reloads through its capacity retry", async () => {
    const cache = new PreparedPreviewDocumentCache();
    const pendingThumbnail = () => (signal: AbortSignal) =>
      new Promise<string>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    // Every pending-load slot is held by a mounted, still-loading thumbnail.
    const thumbnails = Array.from({ length: PREPARED_PREVIEW_CACHE_MAX_PENDING_LOADS }, (_unused, index) =>
      cache.acquire(`slide-${index}`, pendingThumbnail()),
    );
    const settled = thumbnails.map((lease) => lease.promise.catch((error: unknown) => error));

    const slide: PreparedAgentPreviewDocument = {
      html: "<p>slide 13</p>",
      documentNonce: "n",
      lazyAssets: new Map(),
      documentUrl: "https://studio.test/api/agent/sessions/s/files/slides/13.html",
      source: "<p>slide 13</p>",
    };
    const main = cache.acquireLazy("slide-13", async () => slide);
    expect(await main.promise).toBe(slide);

    // The displaced thumbnail reads as a capacity wait, not a broken slide...
    const displaced = await settled[0];
    expect(displaced).toBeInstanceOf(PreparedPreviewDocumentCapacityError);
    expect(thumbnailLoadOutcome(displaced)).toBe("retry");
    // ...and asking again once the main preview has settled loads it.
    thumbnails[0]?.release();
    const retried = cache.acquire("slide-0", async () => "<p>slide 0</p>");
    expect(await retried.promise).toBe("<p>slide 0</p>");

    main.release();
    retried.release();
    for (const lease of thumbnails) lease.release();
    cache.dispose();
    await Promise.allSettled(settled);
  });
});
