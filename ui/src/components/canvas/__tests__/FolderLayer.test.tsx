import { describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";
import * as uiComponents from "../../ui";

/**
 * FolderLayer is a retained-but-unmounted compatibility surface
 * (`ui/src/lib/feature-compat-registry.ts`), so nothing but this test stops a
 * re-mount from reintroducing #2001 through it.
 *
 * It used to hand its child previews `assetFiles={children}` — the folder's own
 * files. A page inside a folder legitimately references `../images/logo.png`,
 * which by definition is not a sibling, so that list could never answer the ref.
 * `resolveProjectFileForHtmlRef` returns null, and null on a required private
 * reference is fatal: the preview throws and an error card replaces the whole
 * page (#2040).
 *
 * The real TileRouter runs here, so this covers both gaps #2040 lists on this
 * path: FolderLayer's folder-scoped list, and TileRouter dropping the list
 * entirely on its `generated_artifact` branch.
 *
 * The stub seam is GeneratedArtifactTile deliberately. `mock.module` patches
 * the process-wide module registry and bun does not unwind it between files, so
 * a stub of GeneratedArtifactPreview would follow this file into
 * `generated-artifact-*.test.tsx`, which exercises the real one. Nothing but
 * TileRouter imports GeneratedArtifactTile, so stubbing it leaks nowhere.
 *
 * The last hop — GeneratedArtifactTile → GeneratedArtifactPreview, the "no
 * assetFiles prop at all" gap — is held by the compiler instead: `assetFiles`
 * is required on GeneratedArtifactPreview, so the tile cannot render it without
 * passing one and `bun run typecheck` fails if that line is ever dropped.
 */

const previewCalls: Array<{ fileId: string; assetFiles: readonly ProjectFile[] | undefined }> = [];

mock.module("@/components/canvas/tiles/GeneratedArtifactTile", () => ({
  GeneratedArtifactTile: ({ file, assetFiles }: { file: ProjectFile; assetFiles?: readonly ProjectFile[] }) => {
    previewCalls.push({ fileId: file.id, assetFiles });
    return <div data-testid="generated-artifact-tile" />;
  },
}));
mock.module("@/components/canvas/FolderMenu", () => ({ FolderMenu: () => null }));
mock.module("@/components/files/FileRow", () => ({ FileRow: () => null }));
mock.module("@/components/project/ProjectFileMenu", () => ({ ProjectFileMenu: () => null }));
// Spread the real module: a stub that drops the other exports breaks any
// sibling test file that needs them.
mock.module("@/components/ui", () => ({
  ...uiComponents,
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: () => null,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

const { FolderLayer } = await import("../FolderLayer");

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "index.html",
    mimeType: "text/html",
    sizeBytes: 240,
    storagePath: "projects/project-1/index.html",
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

function render(element: ReactElement): void {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    ResizeObserver: class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  act(() => {
    createRoot(container).render(element);
  });
}

describe("FolderLayer asset-ref file list", () => {
  // The page lives in the folder; the asset it references lives at the project
  // root. Only a whole-project list contains both.
  const pageInFolder = makeFile({
    id: "page-1",
    name: "index.html",
    kind: "generated_artifact",
    parentFolderId: "folder-1",
  });
  const rootAsset = makeFile({
    id: "asset-1",
    name: "logo.png",
    mimeType: "image/png",
    parentFolderId: null,
    storagePath: "projects/project-1/images/logo.png",
  });
  const wholeProject: readonly ProjectFile[] = [pageInFolder, rootAsset];

  function renderFolderLayer(): void {
    previewCalls.length = 0;
    render(
      <FolderLayer
        folders={[{ id: "folder-1", name: "pages", x: 0, y: 0, w: 320, h: 240 }]}
        filesByFolderId={new Map([["folder-1", [pageInFolder]]])}
        assetFiles={wholeProject}
      />,
    );
  }

  it("hands child tiles the whole project list, not the folder's children", () => {
    renderFolderLayer();

    const call = previewCalls.find((entry) => entry.fileId === "page-1");
    // Before #2040 this was `children` — [pageInFolder] only.
    expect(call).toBeDefined();
    expect(call?.assetFiles).toEqual(wholeProject);
  });

  it("includes an asset that is not a sibling of the page", () => {
    renderFolderLayer();

    const delivered = previewCalls.find((entry) => entry.fileId === "page-1")?.assetFiles ?? [];
    // `../images/logo.png` is unresolvable without this row, and unresolvable
    // is fatal, not degraded.
    expect(delivered.map((file) => file.id)).toContain("asset-1");
  });
});
