import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../../../api/files";

mock.module("@/api/files", () => ({
  buildDownloadUrl: (fileId: string) => `/api/files/${fileId}/download`,
  buildStreamUrl: (fileId: string) => `/api/files/${fileId}/stream`,
  updateFile: () => Promise.reject(new Error("not used in this test")),
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("@/lib/blob-to-data-url", () => ({
  blobToDataUrl: async (blob: Blob, mimeType = blob.type || "application/octet-stream") =>
    `data:${mimeType};base64,${Buffer.from(await blob.text()).toString("base64")}`,
}));
mock.module("../Document", () => ({
  Document: ({ name }: { name: string }) => <div data-testid="document">{name}</div>,
}));
mock.module("../Raster", () => ({
  Raster: ({ src, alt, fit }: { src: string; alt: string; fit?: string }) => <img src={src} alt={alt} data-fit={fit} />,
}));

const { SvgRasterPreview } = await import("../SvgRasterPreview");

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "svg-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "brand.svg",
    mimeType: "image/svg+xml",
    sizeBytes: "240",
    storagePath: "projects/project-1/brand.svg",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    uploadedBy: "user-1",
    uploadedByName: "Alex",
    uploadedByEmail: "alex@example.com",
    createdAt: "2026-06-01T00:00:00Z",
    updatedAt: "2026-06-01T00:00:00Z",
    deletedAt: null,
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  globalThis.btoa = (input: string) => Buffer.from(input, "binary").toString("base64");
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

afterEach(() => {
  (globalThis as { fetch?: typeof fetch }).fetch = undefined;
});

describe("SvgRasterPreview", () => {
  it("fetches the protected download bytes and renders SVG as an image data URL", async () => {
    const { root, container } = setupDom();
    const fetchCalls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      fetchCalls.push(String(input));
      return new Response(new Blob(["<svg/>"], { type: "image/svg+xml" }));
    }) as typeof fetch;

    await act(async () => {
      root.render(<SvgRasterPreview file={makeFile()} fit="contain" />);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    const img = container.querySelector("img");
    expect(fetchCalls).toEqual(["/api/files/svg-1/download"]);
    expect(img?.getAttribute("src")).toBe("data:image/svg+xml;base64,PHN2Zy8+");
    expect(img?.getAttribute("alt")).toBe("brand.svg");
    expect(img?.getAttribute("data-fit")).toBe("contain");
    expect(container.querySelector("[data-testid='document']")).toBeNull();

    act(() => root.unmount());
  });
});
