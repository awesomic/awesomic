/**
 * Unit tests for the pure pieces of the presentation PDF export service:
 *   - pdfCacheFilename: stable, signature-based cache keys
 *   - readCachedPdfIfFresh: hit/miss/stale semantics + path-traversal rejection
 *   - writeCachedPdf: round-trip with the reader
 *   - createExportSemaphore: FIFO fairness + bounded concurrency
 *
 * The Chromium render path (`renderPresentationPdf`) is not unit-tested here —
 * it requires a live headless browser + HTTP origin and belongs in the e2e
 * suite. The service boundary is small enough that a render-failure smoke
 * test would just duplicate Playwright's own suite.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PresentationManifestSlide } from "@/shared/index.ts";
import {
  createExportSemaphore,
  pdfCacheFilename,
  presentationSlideSource,
  readCachedPdfIfFresh,
  writeCachedPdf,
} from "../pdf-export-service.ts";

const RUN_A = "11111111-1111-1111-1111-111111111111";
const RUN_B = "22222222-2222-2222-2222-222222222222";
const ARTIFACTS_DIR = join(process.cwd(), "artifacts");

function ready(index: number, path: string): PresentationManifestSlide {
  return { index, title: `Slide ${index}`, path, status: "ready" };
}

async function writeSlide(runId: string, rel: string, body = "<html></html>"): Promise<string> {
  const full = join(ARTIFACTS_DIR, runId, rel);
  await mkdir(dirname(full), { recursive: true });
  await writeFile(full, body, "utf8");
  return full;
}

async function cleanRun(runId: string): Promise<void> {
  await rm(join(ARTIFACTS_DIR, runId), { recursive: true, force: true });
}

describe("pdfCacheFilename", () => {
  test("empty slide list → deterministic sentinel filename", () => {
    expect(pdfCacheFilename([])).toBe("presentation-empty.pdf");
  });

  test("same slide set → same filename (idempotent cache key)", () => {
    const slides = [ready(1, "slide-01/index.html"), ready(2, "slide-02/index.html")];
    expect(pdfCacheFilename(slides)).toBe(pdfCacheFilename([...slides]));
  });

  test("adding a slide changes the filename (bug v26 — stale 1-slide PDF)", () => {
    const before = pdfCacheFilename([ready(1, "slide-01/index.html")]);
    const after = pdfCacheFilename([ready(1, "slide-01/index.html"), ready(2, "slide-02/index.html")]);
    expect(before).not.toBe(after);
    expect(before).toMatch(/^presentation-1-[a-f0-9]{16}\.pdf$/);
    expect(after).toMatch(/^presentation-2-[a-f0-9]{16}\.pdf$/);
  });

  test("changing a slide's path (revision) changes the filename", () => {
    const before = pdfCacheFilename([ready(1, "slide-01/v1.html")]);
    const after = pdfCacheFilename([ready(1, "slide-01/v2.html")]);
    expect(before).not.toBe(after);
  });

  test("changing a slide's status changes the filename", () => {
    const a = [ready(1, "slide-01/index.html")];
    const b: PresentationManifestSlide[] = [{ ...a[0]!, status: "pending" }];
    expect(pdfCacheFilename(a)).not.toBe(pdfCacheFilename(b));
  });

  test("reordering slides changes the filename (order is part of the signature)", () => {
    const a = [ready(1, "slide-01/index.html"), ready(2, "slide-02/index.html")];
    const b = [ready(2, "slide-02/index.html"), ready(1, "slide-01/index.html")];
    expect(pdfCacheFilename(a)).not.toBe(pdfCacheFilename(b));
  });
});

describe("readCachedPdfIfFresh", () => {
  beforeEach(async () => {
    await mkdir(join(ARTIFACTS_DIR, RUN_A), { recursive: true });
  });
  afterEach(async () => {
    await cleanRun(RUN_A);
    await cleanRun(RUN_B);
  });

  test("rejects non-UUID runId", async () => {
    const got = await readCachedPdfIfFresh("not-a-uuid", [ready(1, "x.html")]);
    expect(got).toBeNull();
  });

  test("returns null when no cache file exists (cold cache)", async () => {
    const got = await readCachedPdfIfFresh(RUN_A, [ready(1, "slide-01/index.html")]);
    expect(got).toBeNull();
  });

  test("round-trips: writeCachedPdf then readCachedPdfIfFresh returns bytes", async () => {
    await writeSlide(RUN_A, "slide-01/index.html");
    const slides = [ready(1, "slide-01/index.html")];
    const body = Buffer.from("fake-pdf-bytes-v1");
    await writeCachedPdf(RUN_A, slides, body);
    const got = await readCachedPdfIfFresh(RUN_A, slides);
    expect(got).not.toBeNull();
    expect(got!.equals(body)).toBe(true);
  });

  test("different slide set → cache miss (the v26 bug guard)", async () => {
    await writeSlide(RUN_A, "slide-01/index.html");
    const slides1 = [ready(1, "slide-01/index.html")];
    await writeCachedPdf(RUN_A, slides1, Buffer.from("only-slide-1"));

    await writeSlide(RUN_A, "slide-02/index.html");
    const slides2 = [ready(1, "slide-01/index.html"), ready(2, "slide-02/index.html")];
    const got = await readCachedPdfIfFresh(RUN_A, slides2);
    expect(got).toBeNull();
  });

  test("slide newer than PDF → cache miss (revision invalidation)", async () => {
    const slidePath = await writeSlide(RUN_A, "slide-01/index.html");
    const slides = [ready(1, "slide-01/index.html")];
    await writeCachedPdf(RUN_A, slides, Buffer.from("stale-cached-pdf"));

    // Bump slide mtime to 1s in the future so it post-dates the PDF.
    const future = new Date(Date.now() + 1000);
    await utimes(slidePath, future, future);

    const got = await readCachedPdfIfFresh(RUN_A, slides);
    expect(got).toBeNull();
  });

  test("missing slide HTML (manifest says ready but file gone) → cache miss", async () => {
    const slides = [ready(1, "slide-01/index.html")];
    await writeCachedPdf(RUN_A, slides, Buffer.from("pdf-body"));
    // No slide file on disk.
    const got = await readCachedPdfIfFresh(RUN_A, slides);
    expect(got).toBeNull();
  });

  test("absolute-path slide (cross-run parent-fallback) skips freshness check", async () => {
    const slides: PresentationManifestSlide[] = [
      { index: 1, title: "A", path: "/artifacts/other-run/slide-01/index.html", status: "ready" },
    ];
    await writeCachedPdf(RUN_A, slides, Buffer.from("absolute-cached"));
    const got = await readCachedPdfIfFresh(RUN_A, slides);
    expect(got).not.toBeNull();
    expect(got!.toString()).toBe("absolute-cached");
  });
});

describe("createExportSemaphore", () => {
  test("acquires up to the cap without blocking", async () => {
    const sem = createExportSemaphore(2);
    await sem.acquire();
    await sem.acquire();
    expect(sem.active()).toBe(2);
    expect(sem.waiting()).toBe(0);
  });

  test("queues additional acquires past the cap", async () => {
    const sem = createExportSemaphore(1);
    await sem.acquire();

    let third = false;
    const p = sem.acquire().then(() => {
      third = true;
    });

    // Yield once: the queued acquire must not have resolved yet.
    await Promise.resolve();
    expect(third).toBe(false);
    expect(sem.waiting()).toBeGreaterThanOrEqual(1);

    sem.release();
    await p;
    expect(third).toBe(true);
  });

  test("removes an aborted waiter without consuming a later release", async () => {
    const sem = createExportSemaphore(1);
    await sem.acquire();
    const controller = new AbortController();
    const waiting = sem.acquire(controller.signal);
    await Promise.resolve();
    expect(sem.waiting()).toBe(1);

    controller.abort(new DOMException("deadline", "TimeoutError"));
    await expect(waiting).rejects.toMatchObject({ name: "TimeoutError" });
    expect(sem.waiting()).toBe(0);
    expect(sem.active()).toBe(1);

    sem.release();
    expect(sem.active()).toBe(0);
  });

  test("releases in FIFO order", async () => {
    const sem = createExportSemaphore(1);
    await sem.acquire();

    const order: number[] = [];
    const p1 = sem.acquire().then(() => order.push(1));
    const p2 = sem.acquire().then(() => order.push(2));
    const p3 = sem.acquire().then(() => order.push(3));

    sem.release();
    sem.release();
    sem.release();
    await Promise.all([p1, p2, p3]);
    expect(order).toEqual([1, 2, 3]);
  });

  test("release() on an empty semaphore is a no-op (does not go negative)", () => {
    const sem = createExportSemaphore(2);
    sem.release();
    sem.release();
    sem.release();
    expect(sem.active()).toBe(0);
  });

  test("isolated semaphores don't share state (factory produces independent instances)", async () => {
    const a = createExportSemaphore(1);
    const b = createExportSemaphore(1);
    await a.acquire();
    // `b` must still be free — prior scope used module-level `activeExports`
    // which caused tests of one to bleed into the other.
    await b.acquire();
    expect(a.active()).toBe(1);
    expect(b.active()).toBe(1);
  });
});

describe("presentationSlideSource", () => {
  const run = "11111111-1111-4111-8111-111111111111";
  const parent = "22222222-2222-4222-8222-222222222222";
  const root = "/srv/artifacts";
  const origin = "http://127.0.0.1:4500";

  test("a run-relative slide reads from this run and resolves its assets there", () => {
    expect(presentationSlideSource(run, "slides/index.html", origin, root)).toEqual({
      diskPath: `${root}/${run}/slides/index.html`,
      baseUrl: `${origin}/artifacts/${run}/slides/index.html`,
    });
  });

  test("a slide borrowed from the parent run reads and resolves under the parent, in both manifest shapes", () => {
    for (const path of [`/api/artifacts/${parent}/slides/index.html`, `/artifacts/${parent}/slides/index.html`]) {
      expect(presentationSlideSource(run, path, origin, root)).toEqual({
        diskPath: `${root}/${parent}/slides/index.html`,
        baseUrl: `${origin}/artifacts/${parent}/slides/index.html`,
      });
    }
  });

  test("a path that would leave the artifacts root is refused", () => {
    expect(presentationSlideSource(run, "../../etc/passwd", origin, root)).toBeNull();
    expect(presentationSlideSource(run, "/api/artifacts/../../etc/passwd", origin, root)).toBeNull();
  });
});
