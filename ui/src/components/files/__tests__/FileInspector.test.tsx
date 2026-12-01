import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act, type ButtonHTMLAttributes } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";
import * as iconComponents from "../../icons";
import * as miraComponents from "../../ui";

mock.module("@/api/files", () => ({
  buildDownloadUrl: (fileId: string) => `/api/files/${fileId}/download`,
  updateFile: () => Promise.reject(new Error("not used in this test")),
}));
mock.module("@/components/design-md/DesignMdEditor", () => ({ DesignMdEditor: () => null }));
mock.module("@/hooks/use-project-link-opener", () => ({ useProjectLinkOpener: () => () => {} }));
mock.module("@/components/files/FontFilePreview", () => ({ FontFilePreview: () => null }));
// Preview branches are off by default so the existing detail tests keep
// rendering the plain body; `previewMode` flips one on per test and
// `previewCalls` records the asset list each branch was handed (#2040).
const previewCalls: Array<{ leaf: string; assetFiles: readonly ProjectFile[] | undefined }> = [];
let previewMode: "none" | "html" | "markdown" = "none";
mock.module("@/components/files/GeneratedArtifactPreview", () => ({
  GeneratedArtifactPreview: ({ assetFiles }: { assetFiles?: readonly ProjectFile[] }) => {
    previewCalls.push({ leaf: "generated-artifact-preview", assetFiles });
    return null;
  },
}));
mock.module("@/components/files/HtmlFilePreview", () => ({
  HtmlFilePreview: ({ assetFiles }: { assetFiles?: readonly ProjectFile[] }) => {
    previewCalls.push({ leaf: "html-file-preview", assetFiles });
    return null;
  },
}));
mock.module("@/components/files/PdfFilePreview", () => ({ PdfFilePreview: () => null }));
mock.module("@/components/files/TextFileEditor", () => ({ TextFileEditor: () => null }));
mock.module("@/components/files/preview-molds/Document", () => ({
  Document: ({ name }: { name: string }) => <div>{name}</div>,
}));
mock.module("@/components/files/preview-molds/Raster", () => ({
  Raster: ({ src, alt, filename, fit, className }: Record<string, string>) => (
    <div
      data-testid="raster"
      data-src={src}
      data-alt={alt}
      data-filename={filename}
      data-fit={fit}
      className={className}
    />
  ),
}));
mock.module("@/components/files/preview-molds/Reference", () => ({ Reference: () => null }));
mock.module("@/components/icons", () => ({
  ...iconComponents,
  TrashIcon: () => <span aria-hidden="true" />,
}));
mock.module("@/components/project/project-file-format", () => ({
  formatProjectFileAddedBy: () => "Alex",
  formatProjectFileBytes: () => "1.0 KB",
  formatProjectFileDate: () => "May 18",
  formatProjectFileKind: () => "File",
}));
mock.module("@/components/ui", () => ({
  ...miraComponents,
  Button: ({ children, asChild, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { asChild?: boolean }) =>
    asChild ? <>{children}</> : <button {...props}>{children}</button>,
  Drawer: ({ children, open }: { children: React.ReactNode; open?: boolean }) =>
    open === false ? null : <>{children}</>,
  DrawerClose: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  DrawerContent: ({ children }: { children: React.ReactNode }) => <div data-testid="drawer-content">{children}</div>,
  DrawerDescription: ({ children }: { children: React.ReactNode }) => <p>{children}</p>,
  DrawerFooter: ({ children }: { children: React.ReactNode }) => <footer>{children}</footer>,
  DrawerHeader: ({ children }: { children: React.ReactNode }) => <header>{children}</header>,
  DrawerTitle: ({ children }: { children: React.ReactNode }) => <h2>{children}</h2>,
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));
mock.module("@/lib/canvas-layout", () => ({
  isHtmlProjectFile: () => previewMode === "html",
  isMarkdownProjectFile: () => previewMode === "markdown",
}));
mock.module("@/lib/file-text-preview", () => ({ isMonacoTextFile: () => false, isPdfProjectFile: () => false }));
mock.module("@/lib/font-preview", () => ({ isStoredFontFile: () => false }));
mock.module("@/lib/pick-preview-mold", () => ({
  pickPreviewMold: (file: ProjectFile) => (file.mimeType?.startsWith("image/") ? "raster" : "document"),
}));
mock.module("@/lib/url-metadata", () => ({ extractDomain: () => "example.com", guessFaviconUrl: () => null }));

const { FileInspector } = await import("../FileInspector");

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "Brand brief.pdf",
    mimeType: "application/pdf",
    sizeBytes: "1024",
    storagePath: "teams/team-1/projects/project-1/files/file-1/v1.pdf",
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
    createdAt: "2026-05-18T00:00:00Z",
    updatedAt: "2026-05-18T00:00:00Z",
    deletedAt: null,
    ...overrides,
  };
}

function setupDom(): { root: Root; container: HTMLElement; window: Window } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    SVGElement: window.SVGElement,
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
    MouseEvent: window.MouseEvent,
    requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(() => cb(Date.now()), 0),
    cancelAnimationFrame: (id: number) => window.clearTimeout(id),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(window, "innerWidth", { value: 1200, configurable: true });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container, window: window as unknown as Window };
}

function findButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes(label));
  if (!(button instanceof HTMLButtonElement)) throw new Error(`missing ${label} button`);
  return button;
}

function keyEvent(window: Window, key: string): Event {
  const event = new window.Event("keydown", { bubbles: true });
  Object.defineProperty(event, "key", { value: key });
  return event;
}

describe("FileInspector", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("requests delete from the action bar and keyboard shortcut", async () => {
    const { root, container, window } = setupDom();
    const onRequestDelete = mock();
    await act(async () => {
      root.render(
        <FileInspector
          file={makeFile()}
          assetFiles={[]}
          onClose={() => {}}
          onRequestDelete={onRequestDelete}
          canEdit
        />,
      );
    });

    await act(async () => {
      findButton(container, "Delete").dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    expect(onRequestDelete).toHaveBeenCalledTimes(1);
    expect(onRequestDelete.mock.calls[0]?.[0]).toMatchObject({ id: "file-1" });

    const input = container.querySelector<HTMLInputElement>("#file-purpose");
    if (!input) throw new Error("missing purpose input");
    await act(async () => {
      input.dispatchEvent(keyEvent(window, "Backspace"));
    });
    expect(onRequestDelete).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(keyEvent(window, "Delete"));
    });
    expect(onRequestDelete).toHaveBeenCalledTimes(2);
    await act(async () => {
      root.unmount();
    });
  });

  it("keeps raster files in the existing contained drawer preview", async () => {
    const { root, container } = setupDom();
    await act(async () => {
      root.render(
        <FileInspector
          file={makeFile({ name: "hero.png", mimeType: "image/png" })}
          assetFiles={[]}
          onClose={() => {}}
          canEdit={false}
        />,
      );
    });

    const raster = container.querySelector<HTMLElement>('[data-testid="raster"]');
    expect(raster?.dataset.src).toBe("/api/files/file-1/download");
    expect(raster?.dataset.alt).toBe("hero.png");
    expect(raster?.dataset.filename).toBe("hero.png");
    expect(raster?.dataset.fit).toBe("contain");
    expect(raster?.className).toContain("h-64");
    await act(async () => root.unmount());
  });
  // FileInspector is a retained-but-unmounted compatibility surface. Every
  // preview branch used to pass no asset list at all, so on re-mount a page
  // referencing any private asset would throw and show an error card (#2040).
  // That a caller cannot omit the list is enforced by the compiler — the prop
  // is required; these pin that each branch actually forwards it.
  describe("asset-ref file list", () => {
    const page = makeFile({ id: "page-1", name: "index.html", mimeType: "text/html" });
    const asset = makeFile({ id: "asset-1", name: "logo.png", mimeType: "image/png" });
    const wholeProject: readonly ProjectFile[] = [page, asset];

    async function renderInspector(file: ProjectFile) {
      previewCalls.length = 0;
      const { root } = setupDom();
      await act(async () => {
        root.render(<FileInspector file={file} assetFiles={wholeProject} onClose={() => {}} canEdit={false} />);
      });
      return root;
    }

    it("forwards the project list on the generated_artifact branch", async () => {
      previewMode = "none";
      const root = await renderInspector(makeFile({ ...page, kind: "generated_artifact" }));

      const call = previewCalls.find((entry) => entry.leaf === "generated-artifact-preview");
      expect(call).toBeDefined();
      expect(call?.assetFiles).toEqual(wholeProject);
      await act(async () => root.unmount());
    });

    it("forwards the project list on the html branch", async () => {
      previewMode = "html";
      const root = await renderInspector(page);

      const call = previewCalls.find((entry) => entry.leaf === "html-file-preview");
      expect(call).toBeDefined();
      expect(call?.assetFiles).toEqual(wholeProject);
      previewMode = "none";
      await act(async () => root.unmount());
    });

    it("forwards the project list on the markdown branch", async () => {
      // Markdown returns before the resolver runs today, but the branch
      // predicate and the hook's predicate are not kept in sync by anything.
      previewMode = "markdown";
      const root = await renderInspector(makeFile({ ...page, name: "notes.md", mimeType: "text/markdown" }));

      const call = previewCalls.find((entry) => entry.leaf === "html-file-preview");
      expect(call).toBeDefined();
      expect(call?.assetFiles).toEqual(wholeProject);
      previewMode = "none";
      await act(async () => root.unmount());
    });
  });
});
