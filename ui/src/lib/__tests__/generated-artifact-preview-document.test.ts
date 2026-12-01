import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { buildStreamUrl, type ProjectFile } from "../../api/files";
import { PREVIEW_RESOURCE_BUDGET } from "../agent-preview-assets";
import { loadFirstPreviewableDocument } from "../generated-artifact-preview-document";

const originalDOMParser = globalThis.DOMParser;
const originalFetch = globalThis.fetch;

beforeEach(() => {
  (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser =
    LinkedomDOMParser as unknown as typeof DOMParser;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDOMParser) {
    (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser = originalDOMParser;
  } else {
    delete (globalThis as unknown as { DOMParser?: typeof DOMParser }).DOMParser;
  }
});

function projectFile(id: string, sourcePath: string, mimeType: string): ProjectFile {
  return {
    id,
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: sourcePath.split("/").pop() ?? sourcePath,
    mimeType,
    sizeBytes: 1,
    storagePath: `teams/team-1/projects/project-1/files/${id}`,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: { sourcePath },
    uploadStatus: "active",
    currentVersionId: `${id}-v1`,
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-11-02T00:00:00.000Z",
    updatedAt: "2026-11-02T00:00:00.000Z",
    deletedAt: null,
  };
}

describe("Files preview of a generated page", () => {
  it("opens a template sheet that repeats one large image on every card", async () => {
    // The shape of a social-kit `templates.html`: one page, many cards, each
    // reusing the same cut-out PNG. Inlining the bytes into every card multiplies
    // the page far past the srcDoc cap even though only one image is fetched.
    const page = projectFile("page", "kit/social/templates.html", "text/html");
    const image = projectFile("image", "kit/social/assets/megaphone.png", "image/png");
    const cards = 20;
    const imageBytes = new Uint8Array(900_000);
    expect(Math.ceil((imageBytes.byteLength * 4) / 3) * cards).toBeGreaterThan(PREVIEW_RESOURCE_BUDGET.maxSrcDocBytes);
    const html = `<!doctype html><html><head><title>Templates</title></head><body>${Array.from(
      { length: cards },
      (_, index) => `<section><h2>Card ${index + 1}</h2><img src="assets/megaphone.png" alt=""></section>`,
    ).join("")}</body></html>`;
    const fetched: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://studio.invalid").pathname;
      fetched.push(path);
      if (path === buildStreamUrl(page.id)) return new Response(html, { headers: { "content-type": "text/html" } });
      if (path === buildStreamUrl(image.id))
        return new Response(imageBytes, { headers: { "content-type": "image/png" } });
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const prepared = await loadFirstPreviewableDocument([buildStreamUrl(page.id)], page, [page, image], [], {});

    if (!prepared) throw new Error("expected a prepared preview");
    // Every card keeps its image, deferred to one on-demand asset instead of
    // twenty inlined copies, and the image is not fetched up front.
    expect(prepared.srcDoc).toContain("Card 20");
    expect(prepared.srcDoc).not.toContain("data:image/png");
    expect(new TextEncoder().encode(prepared.srcDoc).byteLength).toBeLessThan(200_000);
    expect([...prepared.lazyAssets.values()]).toEqual([
      { url: expect.stringContaining(buildStreamUrl(image.id)), kind: "image" },
    ]);
    expect(prepared.documentNonce).toBeTruthy();
    expect(fetched).toEqual([buildStreamUrl(page.id)]);
  });

  it("lets the frame's policy load the brand font and video it defers", async () => {
    // A kit that ships its own font and clip: both arrive as blob URLs minted
    // inside the frame, so the srcDoc policy must admit blob: for them, as it
    // does for images, or the page silently falls back to a system font.
    const page = projectFile("page", "kit/social/templates.html", "text/html");
    const font = projectFile("font", "kit/social/fonts/brand.woff2", "font/woff2");
    const clip = projectFile("clip", "kit/social/clip.mp4", "video/mp4");
    const html = `<!doctype html><html><head><style>@font-face{font-family:Brand;src:url("fonts/brand.woff2")}</style></head><body style="font-family:Brand"><video src="clip.mp4"></video></body></html>`;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://studio.invalid").pathname;
      if (path === buildStreamUrl(page.id)) return new Response(html, { headers: { "content-type": "text/html" } });
      return new Response(null, { status: 404 });
    }) as typeof fetch;

    const prepared = await loadFirstPreviewableDocument([buildStreamUrl(page.id)], page, [page, font, clip], [], {});

    if (!prepared) throw new Error("expected a prepared preview");
    expect([...prepared.lazyAssets.values()].map((asset) => asset.kind).sort()).toEqual(["media", "style"]);
    const policy = prepared.srcDoc.match(/content="(default-src[^"]+)"/)?.[1] ?? "";
    const sources = (directive: string) =>
      policy
        .split(";")
        .map((part) => part.trim().split(/\s+/))
        .find(([name]) => name === directive)
        ?.slice(1) ?? [];
    expect(sources("img-src")).toContain("blob:");
    expect(sources("font-src")).toContain("blob:");
    expect(sources("media-src")).toContain("blob:");
  });
});
