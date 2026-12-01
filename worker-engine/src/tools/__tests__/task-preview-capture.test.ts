import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertTaskPreviewJpegSize,
  classifyLuminanceSamples,
  createCaptureSemaphore,
  createTaskPreviewRouteHandler,
  deriveContentKinds,
  hashTaskPreviewContent,
  MAX_TASK_PREVIEW_COLLAGE_IMAGES,
  MAX_TASK_PREVIEW_JPEG_BYTES,
  selectTaskPreviewImages,
  TASK_PREVIEW_ORIGIN,
} from "../task-preview-capture.ts";

describe("classifyLuminanceSamples", () => {
  test("classifies uniform white as blank", () => {
    expect(classifyLuminanceSamples(Array.from({ length: 32 }, () => 255))).toBe("blank");
  });

  test("does not classify a uniform black artifact as blank", () => {
    expect(classifyLuminanceSamples(Array.from({ length: 32 }, () => 0))).toBe("not_blank");
  });

  test("does not classify styled/high-variance output as blank", () => {
    expect(classifyLuminanceSamples([18, 74, 130, 198, 244, 91, 161, 38])).toBe("not_blank");
  });
});

describe("deriveContentKinds", () => {
  test("maps known MIME metadata, deduplicates, and keeps the contract order", () => {
    expect(
      deriveContentKinds([
        { path: "main.ts", mimeType: "application/typescript" },
        { path: "cover.png", mimeType: "image/png" },
        { path: "readme.md", mimeType: "text/markdown" },
        { path: "data.json", mimeType: "application/json" },
        { path: "deck.pdf", mimeType: "application/pdf" },
        { path: "movie.mp4", mimeType: "video/mp4" },
        { path: "page", previewKind: "page" },
        { path: "another.png", mimeType: "image/png" },
        { path: "unknown.bin", mimeType: "application/octet-stream" },
      ]),
    ).toEqual(["html", "image", "markdown", "data", "pdf", "video", "code"]);
  });
});

describe("selectTaskPreviewImages", () => {
  test("returns no cover when no task-owned image exists", () => {
    expect(selectTaskPreviewImages([{ path: "page.html", mimeType: "text/html" }])).toEqual({
      kind: "none",
      paths: [],
    });
  });

  test("selects one image for direct capture", () => {
    expect(selectTaskPreviewImages([{ path: "cover.png", mimeType: "image/png" }])).toEqual({
      kind: "direct",
      paths: ["cover.png"],
    });
  });

  test("selects two images for a collage", () => {
    expect(
      selectTaskPreviewImages([
        { path: "one.png", mimeType: "image/png" },
        { path: "two.jpg", mimeType: "image/jpeg" },
      ]),
    ).toEqual({ kind: "collage", paths: ["one.png", "two.jpg"] });
  });

  test("bounds five-image collage selection deterministically", () => {
    const images = Array.from({ length: MAX_TASK_PREVIEW_COLLAGE_IMAGES + 2 }, (_, index) => ({
      path: `image-${index}.png`,
      mimeType: "image/png",
    }));
    expect(selectTaskPreviewImages(images)).toEqual({
      kind: "collage",
      paths: ["image-0.png", "image-1.png", "image-2.png", "image-3.png", "image-4.png"],
    });
  });
});

describe("task preview request interception", () => {
  test("fulfills a same-origin disk asset without reading request credentials", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "task-preview-disk-"));
    await mkdir(join(cwd, "assets"));
    await writeFile(join(cwd, "assets", "site.css"), "body{color:green}");
    const route = fakeRoute(`${TASK_PREVIEW_ORIGIN}/assets/site.css`);

    await createTaskPreviewRouteHandler({ cwdPath: cwd })(route.value as never);

    expect(route.state.fulfilled?.body.toString()).toBe("body{color:green}");
    expect(route.state.fulfilled?.contentType).toBe("text/css");
    expect(route.state.headerReads).toBe(0);
  });

  test("rejects traversal instead of resolving it from disk or durable storage", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "task-preview-traversal-"));
    let durableReads = 0;
    const route = fakeRoute(`${TASK_PREVIEW_ORIGIN}/%2e%2e/secret.txt`);

    await createTaskPreviewRouteHandler({
      cwdPath: cwd,
      readDurableFile: async () => {
        durableReads += 1;
        return { bytes: Buffer.from("must-not-read") };
      },
    })(route.value as never);

    expect(route.state.aborted).toBe("blockedbyclient");
    expect(durableReads).toBe(0);
  });

  test("uses the injected durable fallback when the cwd disappeared", async () => {
    const missingCwd = join(tmpdir(), `task-preview-missing-${crypto.randomUUID()}`);
    const route = fakeRoute(`${TASK_PREVIEW_ORIGIN}/saved/index.html`);
    const seen: string[] = [];

    await createTaskPreviewRouteHandler({
      cwdPath: missingCwd,
      readDurableFile: async (safePath) => {
        seen.push(safePath);
        return { bytes: Buffer.from("<h1>durable</h1>"), mimeType: "text/html" };
      },
    })(route.value as never);

    expect(seen).toEqual(["saved/index.html"]);
    expect(route.state.fulfilled?.body.toString()).toBe("<h1>durable</h1>");
  });

  test("a tree in Files serves Files bytes even when the host folder holds an old copy", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "task-preview-stale-host-"));
    await writeFile(join(cwd, "index.html"), "<h1>old host copy</h1>");
    const route = fakeRoute(`${TASK_PREVIEW_ORIGIN}/index.html`);

    await createTaskPreviewRouteHandler({
      cwdPath: cwd,
      treeInFiles: true,
      readDurableFile: async () => ({ bytes: Buffer.from("<h1>drive</h1>"), mimeType: "text/html" }),
    })(route.value as never);

    expect(route.state.fulfilled?.body.toString()).toBe("<h1>drive</h1>");
  });

  test("falls through external URLs to the existing context egress guard", async () => {
    const route = fakeRoute("https://cdn.example.com/theme.css");
    await createTaskPreviewRouteHandler({ cwdPath: "/workspace" })(route.value as never);
    expect(route.state.fellBack).toBe(true);
  });
});

describe("capture semaphore", () => {
  test("acquires up to the cap without blocking", async () => {
    const semaphore = createCaptureSemaphore(2);
    await semaphore.acquire();
    await semaphore.acquire();
    expect(semaphore.active()).toBe(2);
    expect(semaphore.waiting()).toBe(0);
  });

  test("caps concurrency and releases a slot after a failed capture", async () => {
    const semaphore = createCaptureSemaphore(2);
    await semaphore.acquire();
    await semaphore.acquire();
    let thirdAcquired = false;
    const third = semaphore.acquire().then(() => {
      thirdAcquired = true;
    });
    expect(semaphore.active()).toBe(2);
    expect(semaphore.waiting()).toBe(1);

    try {
      throw new Error("capture failed");
    } catch {
      semaphore.release();
    }
    await third;
    expect(thirdAcquired).toBe(true);
    expect(semaphore.active()).toBe(2);
    semaphore.release();
    semaphore.release();
    expect(semaphore.active()).toBe(0);
  });

  test("releases queued captures in FIFO order", async () => {
    const semaphore = createCaptureSemaphore(1);
    await semaphore.acquire();
    const order: number[] = [];
    const first = semaphore.acquire().then(() => order.push(1));
    const second = semaphore.acquire().then(() => order.push(2));
    const third = semaphore.acquire().then(() => order.push(3));

    semaphore.release();
    semaphore.release();
    semaphore.release();
    await Promise.all([first, second, third]);
    expect(order).toEqual([1, 2, 3]);
  });

  test("never goes negative and factory instances stay independent", async () => {
    const first = createCaptureSemaphore(1);
    const second = createCaptureSemaphore(1);
    first.release();
    first.release();
    expect(first.active()).toBe(0);
    await first.acquire();
    await second.acquire();
    expect(first.active()).toBe(1);
    expect(second.active()).toBe(1);
  });
});

describe("task preview JPEG ceiling", () => {
  test("accepts a bounded JPEG and rejects a pathological capture", () => {
    expect(() => assertTaskPreviewJpegSize(Buffer.alloc(MAX_TASK_PREVIEW_JPEG_BYTES))).not.toThrow();
    expect(() => assertTaskPreviewJpegSize(Buffer.alloc(MAX_TASK_PREVIEW_JPEG_BYTES + 1))).toThrow("exceeded");
  });
});

describe("hashTaskPreviewContent", () => {
  test("changes for source identity or bytes, never timestamps", () => {
    const bytes = Buffer.from("artifact-v1");
    expect(hashTaskPreviewContent("index.html", bytes)).toBe(hashTaskPreviewContent("index.html", bytes));
    expect(hashTaskPreviewContent("index.html", bytes)).not.toBe(hashTaskPreviewContent("other.html", bytes));
    expect(hashTaskPreviewContent("index.html", bytes)).not.toBe(
      hashTaskPreviewContent("index.html", Buffer.from("artifact-v2")),
    );
  });
});

function fakeRoute(url: string): {
  value: {
    request: () => { url: () => string; headers: () => Record<string, string> };
    fulfill: (value: { body: string | Buffer; contentType?: string }) => Promise<void>;
    abort: (reason: string) => Promise<void>;
    fallback: () => Promise<void>;
  };
  state: {
    fulfilled?: { body: Buffer; contentType?: string };
    aborted?: string;
    fellBack: boolean;
    headerReads: number;
  };
} {
  const state: {
    fulfilled?: { body: Buffer; contentType?: string };
    aborted?: string;
    fellBack: boolean;
    headerReads: number;
  } = {
    fellBack: false,
    headerReads: 0,
  };
  return {
    value: {
      request: () => ({
        url: () => url,
        headers: () => {
          state.headerReads += 1;
          return {
            authorization: "not-for-capture",
            cookie: "not-for-capture",
            "x-api-token": "not-for-capture",
          };
        },
      }),
      fulfill: async (value) => {
        state.fulfilled = { body: Buffer.from(value.body), contentType: value.contentType };
      },
      abort: async (reason) => {
        state.aborted = reason;
      },
      fallback: async () => {
        state.fellBack = true;
      },
    },
    state,
  };
}

describe("task preview browser lifecycle", () => {
  test("bounds the artifact-controlled renderer call and the context close", async () => {
    // The luminance sample runs `page.evaluate` in a renderer that has just
    // executed generated artifact code, and the close that follows is the only
    // thing releasing the shared Chromium. Both were unbounded, so one wedged
    // preview could hold a worker and retain the browser process — the lifecycle
    // this change exists to remove.
    const source = await Bun.file(new URL("../task-preview-capture.ts", import.meta.url)).text();
    expect(source).toContain("runPageRealmCallWithDeadline({");
    expect(source).toContain("cleanupPlaywrightContext({");
    expect(source).toContain("sharedBrowser.invalidate(browser)");
    expect(source).not.toContain("await context.close().catch");
  });
});
