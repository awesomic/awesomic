import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectFile } from "../../../../api/files";

mock.module("@/api/files", () => ({
  buildDownloadUrl: (fileId: string) => `/api/files/${fileId}/download`,
}));
mock.module("@/components/files/FontFilePreview", () => ({
  FontFilePreview: () => <div data-testid="font" />,
}));
mock.module("@/components/files/HtmlFilePreview", () => ({
  HtmlFilePreview: () => <div data-testid="html" />,
}));
mock.module("@/components/files/preview-molds/Document", () => ({
  Document: ({ name }: { name: string }) => <div data-testid="document">{name}</div>,
}));
mock.module("@/components/files/preview-molds/Raster", () => ({
  Raster: ({ src, alt }: { src: string; alt: string }) => <img data-testid="raster" src={src} alt={alt} />,
}));
mock.module("@/components/files/preview-molds/SvgRasterPreview", () => ({
  SvgRasterPreview: ({ file }: { file: ProjectFile }) => <div data-testid="svg-raster">{file.name}</div>,
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("@/lib/font-preview", () => ({
  isStoredFontFile: () => false,
}));
mock.module("@/lib/canvas-layout", () => ({
  isHtmlProjectFile: () => false,
  isMarkdownProjectFile: () => false,
  isSvgProjectFile: (file: ProjectFile) =>
    (file.mimeType ?? "").toLowerCase() === "image/svg+xml" || file.name.toLowerCase().endsWith(".svg"),
}));
mock.module("@/lib/pick-preview-mold", () => ({
  pickPreviewMold: (file: ProjectFile) => ((file.mimeType ?? "").startsWith("image/") ? "raster" : "document"),
}));

const { FileTile } = await import("../FileTile");

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "logo.svg",
    mimeType: "image/svg+xml",
    sizeBytes: 240,
    storagePath: "projects/project-1/logo.svg",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-06-01T00:00:00Z",
    updatedAt: "2026-06-01T00:00:00Z",
    deletedAt: null,
    ...overrides,
  };
}

function render(element: ReactElement): HTMLElement {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  act(() => {
    createRoot(container).render(element);
  });
  return container;
}

describe("FileTile", () => {
  it("routes SVG image files through the SVG raster preview", () => {
    const container = render(<FileTile file={makeFile()} assetFiles={[]} />);

    expect(container.querySelector("[data-testid='svg-raster']")?.textContent).toBe("logo.svg");
    expect(container.querySelector("[data-testid='raster']")).toBeNull();
  });
});
