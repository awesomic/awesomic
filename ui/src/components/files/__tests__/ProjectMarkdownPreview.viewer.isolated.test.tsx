// Runs in its own process in the per-file UI sweep because its image-gallery `mock.module` is
// process-wide and must not register for another test file.
import { afterEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProjectFile } from "../../../api/files";

const mockSanitize = mock((html: string, options: { FORBID_ATTR?: string[] } = {}) => {
  let sanitized = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, "")
    .replace(/<math\b[^<]*(?:(?!<\/math>)<[^<]*)*<\/math>/gi, "")
    .replace(/\s+on\w+="[^"]*"/gi, "")
    .replace(/href="javascript:[^"]*"/gi, "");
  for (const attribute of options.FORBID_ATTR ?? []) {
    sanitized = sanitized.replace(new RegExp(`\\s+${attribute}(?:="[^"]*"|'[^']*'|=[^\\s>]+)?`, "gi"), "");
  }
  return sanitized;
});

mock.module("dompurify", () => ({ default: { sanitize: mockSanitize } }));

// The viewer itself is covered by its own suite; here we only need which image a gesture opens.
const openedImages: { id: string; name: string; url: string }[] = [];
mock.module("../../shared/image-gallery", () => ({
  useImageGallery: (items: readonly { id: string; name: string; url: string }[]) => ({
    open: (id: string) => {
      const item = items.find((candidate) => candidate.id === id);
      if (item) openedImages.push({ id: item.id, name: item.name, url: item.url });
    },
    viewer: null,
  }),
}));

const { ProjectMarkdownPreview } = await import("../ProjectMarkdownPreview");

function makeFile(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "markdown-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "brief.md",
    mimeType: "text/markdown",
    sizeBytes: 12,
    storagePath: "projects/project-1/brief.md",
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
    uploadedByName: "Test User",
    uploadedByEmail: "test@example.com",
    createdAt: "2026-07-27T00:00:00.000Z",
    updatedAt: "2026-07-27T00:00:00.000Z",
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
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  return { root: createRoot(container), container };
}

afterEach(() => {
  (globalThis as { fetch?: typeof fetch }).fetch = undefined;
});

describe("ProjectMarkdownPreview viewer", () => {
  it("shows a subfolder document's own images, and opens them in the viewer by pointer and keyboard", async () => {
    const { root, container } = setupDom();
    globalThis.fetch = (async () =>
      new Response(
        "# Report\n\n![Hero](images/hero.png)\n\n[![Badge](images/hero.png)](https://example.com)\n\n![Missing](images/none.png)",
      )) as typeof fetch;
    const markdown = makeFile({ sizeBytes: 512, metadata: { sourcePath: "reports/launch.md" } });
    const hero = makeFile({
      id: "image-1",
      name: "hero.png",
      mimeType: "image/png",
      storagePath: "projects/project-1/hero.png",
      metadata: { sourcePath: "reports/images/hero.png" },
    });

    await act(async () => {
      root.render(<ProjectMarkdownPreview file={markdown} files={[markdown, hero]} />);
    });
    await act(async () => {
      await Promise.resolve();
    });

    const images = Array.from(container.querySelectorAll(".prose-markdown-render img"));
    expect(images.map((image) => image.getAttribute("src"))).toEqual([
      "/api/files/image-1/stream",
      "/api/files/image-1/stream",
    ]);
    const [shown, linked] = images;
    expect(shown?.getAttribute("role")).toBe("button");
    expect(shown?.getAttribute("aria-label")).toBe("Open Hero full screen");
    // A link's image belongs to the link: no second action on the same click.
    expect(linked?.getAttribute("role")).toBeNull();
    expect(linked?.getAttribute("tabindex")).toBeNull();
    expect(container.textContent).toContain("Image omitted: Missing");

    openedImages.length = 0;
    await act(async () => {
      shown?.dispatchEvent(new window.Event("click", { bubbles: true }));
      linked?.dispatchEvent(new window.Event("click", { bubbles: true }));
    });
    expect(openedImages).toEqual([{ id: "markdown-image-0", name: "hero.png", url: "/api/files/image-1/stream" }]);

    const enter = new window.Event("keydown", { bubbles: true, cancelable: true });
    Object.assign(enter, { key: "Enter" });
    await act(async () => {
      shown?.dispatchEvent(enter);
    });
    expect(openedImages).toHaveLength(2);
    expect(enter.defaultPrevented).toBe(true);
    act(() => root.unmount());
  });
});
