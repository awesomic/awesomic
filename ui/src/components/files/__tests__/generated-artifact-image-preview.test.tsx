import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { DOMParser, parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";

// GeneratedArtifactPreview must render generated image artifacts (images/img-*.png|jpg)
// as a real <img>, with protected streams fetched through the authenticated
// data-URL path. HTML/markdown artifacts must keep going through the iframe pipeline.

// `bun test` mock.module is global state — provide the full export surface the
// files/* suite touches so this mock and FileInspector.test's are interchangeable
// regardless of file order (AGENTS.md § Conditional gotchas cascade avoidance).
mock.module("@/api/files", () => ({
  buildStreamUrl: (fileId: string) => `/api/files/${fileId}/stream`,
  buildDownloadUrl: (fileId: string) => `/api/files/${fileId}/download`,
  updateFile: () => Promise.reject(new Error("not used in this test")),
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
// `@/` alias flakes under `bun test` until cached (AGENTS.md § Conditional gotchas) — mock the
// Raster mold with a faithful <img> so the image branch's contract (src/alt/
// loading wired through) is still asserted without the alias-resolution race.
mock.module("@/components/files/preview-molds/Raster", () => ({
  Raster: ({ src, alt, fit }: { src: string; alt: string; fit?: string }) => (
    <img src={src} alt={alt} loading="lazy" data-fit={fit} />
  ),
}));
mock.module("@/lib/artifact-preview-html", () => ({
  buildArtifactPreviewFetchInit: () => ({}),
  buildArtifactPreviewSrcDoc: (html: string, url: string) => `<!-- ${url} -->${html}`,
}));
mock.module("@/lib/blob-to-data-url", () => ({
  blobToDataUrl: async (blob: Blob, mimeType = blob.type || "application/octet-stream") =>
    `data:${mimeType};base64,${Buffer.from(await blob.text()).toString("base64")}`,
}));
mock.module("@/lib/generated-artifact-url", () => ({
  resolveGeneratedArtifactPreviewUrl: (file: ProjectFile) =>
    file.sourceRunId ? `/api/artifacts/${file.sourceRunId}/ui_design/index.html` : null,
}));
// Faithful re-implementation of the real predicates (canvas-layout.ts) — kept
// trivial and identical so the branch decision under test stays real. Full
// surface so the global mock coexists with sibling files/* test mocks.
mock.module("@/lib/canvas-layout", () => ({
  isImageProjectFile: (file: ProjectFile) => (file.mimeType ?? "").toLowerCase().startsWith("image/"),
  isSvgProjectFile: (file: ProjectFile) =>
    (file.mimeType ?? "").toLowerCase() === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg"),
  isHtmlProjectFile: () => false,
  isMarkdownProjectFile: () => false,
}));
mock.module("@/lib/markdown", () => ({
  MARKDOWN_TABLE_SCROLL_CLASS: "markdown-table-scroll",
  renderMarkdown: (src: string) => src,
}));
mock.module("@/lib/storage-keys", () => ({ STORAGE_KEYS: { authToken: "authToken" } }));
let shouldMeasureDocument = false;
mock.module("@/lib/generated-artifact-preview-metrics", () => ({
  getGeneratedArtifactViewportMetrics: () => ({
    iframeHeight: 900,
    reportedHeight: null,
    shouldMeasureDocument,
  }),
}));

const { GeneratedArtifactPreview } = await import("../GeneratedArtifactPreview");
const { fetchBoundedArtifactImageDataUrl, useGeneratedArtifactPreviewContent } = await import(
  "../use-generated-artifact-preview-content"
);

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "gen-img-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: "images/img-hero.png",
    mimeType: "image/png",
    sizeBytes: "1800000",
    storagePath: "run-1/ui_design/images/img-hero.png",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    sourceTaskId: null,
    sourceTaskTitle: null,
    sourceTaskBrief: null,
    sourceTaskCreatedByName: null,
    sourceTaskCreatedByEmail: null,
    uploadedBy: "user-1",
    uploadedByName: "Alex",
    uploadedByEmail: "alex@example.com",
    createdAt: "2026-05-26T00:00:00Z",
    updatedAt: "2026-05-26T00:00:00Z",
    deletedAt: null,
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    DOMParser,
    HTMLElement: window.HTMLElement,
    HTMLIFrameElement: window.HTMLIFrameElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    MessageEvent: window.MessageEvent,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.btoa = (input: string) => Buffer.from(input, "binary").toString("base64");
  globalThis.fetch = (() => Promise.reject(new Error("network disabled in test"))) as unknown as typeof fetch;
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

beforeEach(() => {
  shouldMeasureDocument = false;
});

afterEach(() => {
  // Drop the per-test fetch stub so later files don't inherit the rejecting one.
  (globalThis as { fetch?: typeof fetch }).fetch = undefined;
});

describe("GeneratedArtifactPreview audio artifacts", () => {
  it("streams an mp3 into a native audio player instead of loading it as a document", async () => {
    const { root, container } = setupDom();
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response(new Blob([new Uint8Array(8)], { type: "audio/mpeg" }));
    }) as typeof fetch;
    await act(async () => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({ id: "gen-audio-1", name: "music/04-rising-forest.mp3", mimeType: "audio/mpeg" })}
          desktopViewport
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();
    expect(audio?.hasAttribute("controls")).toBe(true);
    expect(container.querySelector("audio source")?.getAttribute("src")).toBe("/api/files/gen-audio-1/stream");
    // The player streams the file itself; nothing downloads the bytes to build a document.
    expect(fetchCalls).toEqual([]);
    expect(container.textContent ?? "").not.toContain("too large");

    act(() => root.unmount());
  });
});

describe("GeneratedArtifactPreview image artifacts", () => {
  it("loads preview content through the extracted hook boundary", () => {
    expect(typeof useGeneratedArtifactPreviewContent).toBe("function");
  });

  it("rejects an image whose declared size exceeds the preview memory bound", async () => {
    globalThis.fetch = (async () =>
      new Response("small body", { headers: { "content-length": "11" } })) as typeof fetch;
    await expect(fetchBoundedArtifactImageDataUrl("/large.png", {}, undefined, { maxBytes: 10 })).rejects.toThrow(
      "preview_image_too_large",
    );
  });

  it("aborts an image request that exceeds the preview deadline", async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), {
          once: true,
        });
      })) as typeof fetch;
    await expect(fetchBoundedArtifactImageDataUrl("/slow.png", {}, undefined, { timeoutMs: 5 })).rejects.toThrow();
  });
  it("renders image-mime artifacts as authenticated data URLs (no Preview unavailable)", async () => {
    const { root, container } = setupDom();
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response(new Blob(["hero"], { type: "image/png" }));
    }) as typeof fetch;
    await act(async () => {
      root.render(<GeneratedArtifactPreview file={makeFile()} assetFiles={[]} desktopViewport />);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const img = container.querySelector("img");
    expect(img).not.toBeNull();
    expect(fetchCalls).toEqual(["/api/files/gen-img-1/stream"]);
    expect(img?.getAttribute("src")).toBe("data:image/png;base64,aGVybw==");
    expect(img?.getAttribute("alt")).toBe("images/img-hero.png");
    expect(img?.getAttribute("loading")).toBe("lazy");
    expect(container.textContent ?? "").not.toContain("Preview unavailable");

    act(() => root.unmount());
  });

  it("renders jpeg artifacts via the image branch too", async () => {
    const { root, container } = setupDom();
    globalThis.fetch = (async () => new Response(new Blob(["jpeg"], { type: "image/jpeg" }))) as typeof fetch;
    await act(async () => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({ id: "gen-img-2", name: "images/img-2.jpg", mimeType: "image/jpeg" })}
          desktopViewport
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const img = container.querySelector("img");
    expect(img?.getAttribute("src")).toBe("data:image/jpeg;base64,anBlZw==");
    act(() => root.unmount());
  });

  it("uses the download endpoint for SVG image artifacts so the data URL keeps the SVG MIME type", async () => {
    const { root, container } = setupDom();
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response(new Blob(["<svg/>"], { type: "application/octet-stream" }));
    }) as typeof fetch;
    await act(async () => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({ id: "gen-svg-1", name: "images/logo.svg", mimeType: "image/svg+xml" })}
          desktopViewport
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const img = container.querySelector("img");
    expect(fetchCalls).toEqual(["/api/files/gen-svg-1/download"]);
    expect(img?.getAttribute("src")).toBe("data:image/svg+xml;base64,PHN2Zy8+");
    act(() => root.unmount());
  });

  it("does NOT hijack non-image artifacts — html still uses the iframe pipeline", () => {
    const { root, container } = setupDom();
    // HTML artifacts go through the fetch path; our throwing fetch stub proves
    // the image branch did not swallow them. Catch the rejection so the test
    // asserts on render output, not the (expected) fetch failure.
    act(() => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({ id: "gen-html-1", name: "index.html", mimeType: "text/html" })}
          desktopViewport
        />,
      );
    });

    // No <img> mold for HTML; the loading/fallback box is rendered instead.
    expect(container.querySelector("img")).toBeNull();
    act(() => root.unmount());
  });

  it("renders generated video artifacts as a video player instead of the text iframe fallback", () => {
    const { root, container } = setupDom();

    act(() => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({ id: "gen-video-1", name: "videos/render.mp4", mimeType: "video/mp4" })}
          desktopViewport
        />,
      );
    });

    const video = container.querySelector("video");
    const source = container.querySelector("source");
    expect(video).not.toBeNull();
    expect(source?.getAttribute("src")).toBe("/api/files/gen-video-1/stream");
    expect(video?.getAttribute("title")).toBe("videos/render.mp4");
    expect(container.textContent ?? "").not.toContain("Preview unavailable");
    act(() => root.unmount());
  });

  it("falls back to the project-file stream when the legacy artifact URL is unavailable", async () => {
    const { root, container } = setupDom();
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      if (url.includes("/api/artifacts/")) {
        return new Response("missing artifact", { status: 404 });
      }
      return new Response("<!doctype html><html><body>Recovered preview</body></html>", {
        headers: { "content-type": "text/html" },
      });
    }) as typeof fetch;

    await act(async () => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({
            id: "gen-html-2",
            name: "index.html",
            mimeType: "text/html",
            sourceRunId: "run-old",
          })}
          desktopViewport
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(fetchCalls.map((value) => new URL(value).pathname)).toEqual([
      "/api/artifacts/run-old/ui_design/index.html",
      "/api/files/gen-html-2/stream",
    ]);
    expect(container.querySelector("iframe")).not.toBeNull();
    expect(container.textContent ?? "").not.toContain("Preview unavailable");

    act(() => root.unmount());
  });

  it("attaches the opaque iframe height listener after srcDoc mounts the iframe", async () => {
    shouldMeasureDocument = true;
    const { root, container, window } = setupDom();
    let messageListenerRegistrations = 0;
    const addEventListener = window.addEventListener.bind(window);
    window.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean) => {
      if (type === "message") messageListenerRegistrations += 1;
      addEventListener(type, listener, options);
    }) as typeof window.addEventListener;
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>Measured preview</body></html>", {
        headers: { "content-type": "text/html" },
      })) as typeof fetch;

    await act(async () => {
      root.render(
        <GeneratedArtifactPreview
          assetFiles={[]}
          file={makeFile({ id: "gen-html-height", name: "index.html", mimeType: "text/html" })}
          desktopViewport
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    expect(container.querySelector("iframe")).not.toBeNull();
    // One for the document's height report, one for the bridge that serves its
    // deferred media.
    expect(messageListenerRegistrations).toBe(2);
    act(() => root.unmount());
  });
});
