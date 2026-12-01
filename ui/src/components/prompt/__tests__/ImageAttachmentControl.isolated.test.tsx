import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { TooltipProvider } from "../../ui";
import type { PromptAttachmentDraft } from "../ImageAttachmentControl";

// Runs in its own process in the per-file UI sweep so its process-global icon/UI
// stubs cannot leak into another test file.
// The annotation dialog uses HTMLCanvasElement which jsdom doesn't ship.
// We only render the preview chip here, so stub the dialog to a no-op
// component to keep the dependency tree happy.
mock.module("@/components/chat/ImageAnnotationDialog", () => ({
  ImageAnnotationDialog: () => null,
}));
mock.module("@/components/ui/cn", () => ({
  cn: (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(" "),
}));

afterAll(() => {
  mock.restore();
});

const {
  ImageAttachmentButton,
  ImageAttachmentPreview,
  ExploreAttachmentAtom,
  PromptAttachmentAtom,
  getClipboardImageFile,
  getClipboardFiles,
} = await import("../ImageAttachmentControl");
let mountedRoot: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (mountedRoot) await act(async () => mountedRoot?.unmount());
  mountedRoot = null;
});

function makeFile(name: string, size = 1024, type = "image/png"): File {
  return new File([new Uint8Array(size)], name, { type });
}

function makeDraft(overrides: Partial<PromptAttachmentDraft> = {}): PromptAttachmentDraft {
  return {
    id: "draft-1",
    file: makeFile("hero.png"),
    previewUrl: "blob:http://test/hero",
    maskFile: null,
    ...overrides,
  };
}

function render(
  drafts: PromptAttachmentDraft[],
  uploadStates: Record<string, { status: "uploading" | "ready" | "error"; error?: string }> = {},
): string {
  return renderToString(
    <TooltipProvider>
      <ImageAttachmentPreview
        drafts={drafts}
        uploadStates={uploadStates}
        onRetryUpload={() => {}}
        onDraftsChange={() => {}}
      />
    </TooltipProvider>,
  );
}

describe("ImageAttachmentPreview", () => {
  test("renders Explore kinds with the image-attachment chip chrome", () => {
    const html = renderToString(
      <ExploreAttachmentAtom
        attachment={{
          kind: "prompt",
          ref: "prompt-1",
          title: "Critique",
          preview: { kind: "none", url: null, poster: null },
          meta: { text: "Critique this" },
        }}
        onRemove={() => {}}
        onPreview={() => {}}
      />,
    );
    expect(html).toContain('role="group"');
    expect(html).toContain('aria-label="Prompt Critique"');
    expect(html).toContain("border-border bg-background");
  });
  test("lets a long Explore app chip shrink while retaining its full accessible label", () => {
    const label = "App Google Calendar, needs connecting";
    const html = renderToString(
      <ExploreAttachmentAtom
        attachment={{
          kind: "app",
          ref: "google-calendar",
          title: "Google Calendar",
          preview: { kind: "logo", url: null, poster: null },
          meta: { connected: false },
        }}
        onRemove={() => {}}
        onPreview={() => {}}
      />,
    );
    const { document } = parseHTML(html);
    const group = document.querySelector<HTMLElement>('[role="group"]');
    const preview = document.querySelector<HTMLButtonElement>('[aria-label="Preview Google Calendar"]');
    expect(group?.className).toContain("max-w-full");
    expect(group?.className).toContain("min-w-0");
    expect(group?.className).toContain("overflow-hidden");
    expect(preview?.className).toContain("max-w-full");
    expect(preview?.className).toContain("flex-1");
    expect(preview?.className).toContain("shrink");
    expect(preview?.className.split(/\s+/)).not.toContain("shrink-0");
    expect(html).toContain(`aria-label="${label}"`);
    expect(html).toContain(`title="${label}"`);
    expect(html).toContain("truncate");
  });
  test("renders without a mask badge when draft has no maskFile", () => {
    const html = render([makeDraft()]);
    expect(html).not.toContain('aria-label="Mask attached"');
    expect(html).toContain("hero.png");
    expect(html).toContain('title="hero.png"');
    expect(html).toContain('aria-label="Preview hero.png"');
    expect(html).toContain("Mark region to edit");
  });

  test("renders a 'mask' badge and 'Edit region mask' tooltip when draft.maskFile is set", () => {
    const html = render([makeDraft({ maskFile: makeFile("hero-mask.png") })]);
    expect(html).toContain('aria-label="Mask attached"');
    expect(html).toContain("mask");
    expect(html).toContain("Edit region mask");
  });

  test("returns no content when there is no draft attached", () => {
    const html = render([]);
    // TooltipProvider wraps the empty preview — assert there's no preview chip
    expect(html).not.toContain("Mark region to edit");
    expect(html).not.toContain("Remove image");
  });

  test("renders multiple file chips and only offers annotation for images", () => {
    const html = render([
      makeDraft({ id: "image-1", file: makeFile("hero.png"), previewUrl: "blob:http://test/hero" }),
      makeDraft({ id: "file-1", file: makeFile("code.html", 1024, "text/plain"), previewUrl: null }),
    ]);

    expect(html).toContain("hero.png");
    expect(html).toContain("code.html");
    expect(html).toContain("Mark region to edit");
    expect(html).toContain("Remove attached file");
  });

  test("shows an accessible loader while a file is uploading", () => {
    const html = render(
      [makeDraft({ id: "file-1", file: makeFile("brief.pdf", 1024, "application/pdf"), previewUrl: null })],
      { "file-1": { status: "uploading" } },
    );

    expect(html).toContain('aria-label="Uploading brief.pdf"');
    expect(html).toContain("animate-spin");
    expect(html).toContain('aria-label="File attachment brief.pdf, uploading"');
  });

  test("shows the attachment upload error and retry action", () => {
    const html = render(
      [makeDraft({ id: "file-1", file: makeFile("brief.pdf", 1024, "application/pdf"), previewUrl: null })],
      { "file-1": { status: "error", error: "quota exceeded" } },
    );

    expect(html).toContain('aria-label="Upload failed for brief.pdf"');
    expect(html).toContain('aria-label="Retry upload for brief.pdf"');
    expect(html).toContain("quota exceeded");
    expect(html).toContain('aria-label="File attachment brief.pdf, upload failed"');
  });

  test("offers no retry for a refusal that would fail the same way again", () => {
    const html = render(
      [makeDraft({ id: "file-1", file: makeFile("flyer.ai", 1024, "application/postscript"), previewUrl: null })],
      { "file-1": { status: "error", error: "This Illustrator file can't be read.", retryable: false } },
    );

    expect(html).toContain('aria-label="Upload failed for flyer.ai"');
    expect(html).not.toContain("Retry upload for flyer.ai");
    expect(html).toContain("Remove attached file");
  });

  test("does not mirror path-like upload errors into native atom attributes", () => {
    const html = render(
      [makeDraft({ id: "file-1", file: makeFile("brief.pdf", 1024, "application/pdf"), previewUrl: null })],
      { "file-1": { status: "error", error: "/workspace/private/mask-alpha.png?signature=secret" } },
    );

    expect(html).not.toContain('title="/workspace/private');
    expect(html).not.toContain("signature=secret&quot;");
  });

  test("names image atoms by type, filename, and state without leaking object URLs", () => {
    const html = render([makeDraft()], { "draft-1": { status: "ready" } });

    expect(html).toContain('aria-label="Image attachment hero.png, ready"');
    expect(html).not.toContain("blob:http://test/hero");
    expect(html).not.toContain("data-prompt-attachment-preview-id");
    expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
  });

  test("does not create competing per-atom status regions for deferred files", () => {
    const html = render(
      [makeDraft({ id: "file-1", file: makeFile("notes.txt", 1024, "text/plain"), previewUrl: null })],
      { "file-1": { status: "deferred" } },
    );

    expect(html).toContain('aria-label="File attachment notes.txt, waiting to upload"');
    expect(html.match(/role="status"/g) ?? []).toHaveLength(1);
  });

  test("labels a deferred atom as waiting when no upload state is registered yet", () => {
    const html = render([
      makeDraft({
        id: "deferred-file",
        file: makeFile("private-paste.txt", 1024, "text/plain"),
        previewUrl: null,
        deferred: true,
      }),
    ]);

    expect(html).toContain('aria-label="File attachment private-paste.txt, waiting to upload"');
    expect(html).not.toContain('aria-label="File attachment private-paste.txt, ready"');
  });

  test("loads large-file thumbnails only from detached URLs and cancels stale draws", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const images: FakeImage[] = [];
    const draws: Array<{ source: FakeImage }> = [];
    let fileReaderConstructions = 0;
    let fileReaderReads = 0;
    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      naturalWidth = 10;
      naturalHeight = 10;
      src = "";
      constructor() {
        images.push(this);
      }
    }
    class ForbiddenFileReader {
      static readonly EMPTY = 0;
      static readonly LOADING = 1;
      static readonly DONE = 2;
      readyState = ForbiddenFileReader.EMPTY;
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      constructor() {
        fileReaderConstructions += 1;
      }
      readAsDataURL(): void {
        fileReaderReads += 1;
      }
      abort(): void {}
    }
    const context = {
      clearRect: () => {},
      drawImage: (source: FakeImage) => draws.push({ source }),
    };
    const originalImage = globalThis.Image;
    const originalFileReader = globalThis.FileReader;
    const originalGetContext = window.HTMLCanvasElement.prototype.getContext;
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      HTMLCanvasElement: window.HTMLCanvasElement,
      Image: FakeImage,
      FileReader: ForbiddenFileReader,
    });
    window.HTMLCanvasElement.prototype.getContext = (() =>
      context) as typeof window.HTMLCanvasElement.prototype.getContext;
    const hugeFile = makeFile("huge.png", 1, "image/png");
    Object.defineProperty(hugeFile, "size", { value: 2 * 1024 * 1024 * 1024 });
    const atom = (previewUrl: string) => (
      <TooltipProvider>
        <PromptAttachmentAtom
          draft={makeDraft({ id: "huge", file: hugeFile, previewUrl })}
          onRemove={() => {}}
          onPreview={() => {}}
        />
      </TooltipProvider>
    );
    try {
      mountedRoot = createRoot(container);
      await act(async () => mountedRoot?.render(atom("blob:http://test/first")));
      expect(fileReaderConstructions).toBe(0);
      expect(fileReaderReads).toBe(0);
      expect(images[0]?.src).toBe("blob:http://test/first");
      expect(container.innerHTML).not.toContain("blob:http://test/first");
      const staleOnload = images[0]?.onload;

      await act(async () => mountedRoot?.render(atom("blob:http://test/second")));
      expect(images[0]?.src).toBe("");
      expect(images[0]?.onload).toBeNull();
      staleOnload?.();
      expect(draws).toHaveLength(0);
      expect(images[1]?.src).toBe("blob:http://test/second");
      const lateOnload = images[1]?.onload;
      await act(async () => images[1]?.onload?.());
      expect(draws).toEqual([{ source: images[1] }]);

      await act(async () => mountedRoot?.unmount());
      mountedRoot = null;
      expect(images[1]?.src).toBe("");
      expect(images[1]?.onload).toBeNull();
      lateOnload?.();
      expect(draws).toHaveLength(1);
      expect(fileReaderConstructions).toBe(0);
      expect(fileReaderReads).toBe(0);
    } finally {
      window.HTMLCanvasElement.prototype.getContext = originalGetContext;
      Object.assign(globalThis, { Image: originalImage, FileReader: originalFileReader });
    }
  });
});

describe("ImageAttachmentButton", () => {
  test("allows multiple file selection without image-only accept filtering", () => {
    const html = renderToString(
      <TooltipProvider>
        <ImageAttachmentButton drafts={[]} disabled={false} onDraftsChange={() => {}} />
      </TooltipProvider>,
    );

    expect(html).toContain('type="file"');
    expect(html).toContain("multiple");
    expect(html).not.toContain("accept=");
    expect(html).toContain("Add files");
  });
});

describe("getClipboardImageFile", () => {
  test("returns the first supported pasted image file", () => {
    const image = makeFile("Screenshot 2026-05-28.png");
    const text = new File(["not an image"], "note.txt", { type: "text/plain" });
    const clipboardData = {
      items: {
        length: 2,
        0: { kind: "string", type: "text/plain", getAsFile: () => text },
        1: { kind: "file", type: "image/png", getAsFile: () => image },
      },
      files: { length: 0 },
    } as unknown as DataTransfer;

    expect(getClipboardImageFile(clipboardData)).toBe(image);
  });

  test("falls back to clipboard files when items are unavailable", () => {
    const image = makeFile("paste.webp");
    const clipboardData = {
      items: { length: 0 },
      files: { length: 1, 0: image },
    } as unknown as DataTransfer;

    expect(getClipboardImageFile(clipboardData)).toBe(image);
  });

  test("ignores unsupported clipboard files", () => {
    const clipboardData = {
      items: {
        length: 1,
        0: {
          kind: "file",
          type: "image/gif",
          getAsFile: () => new File([new Uint8Array(10)], "animated.gif", { type: "image/gif" }),
        },
      },
      files: { length: 0 },
    } as unknown as DataTransfer;

    expect(getClipboardImageFile(clipboardData)).toBeNull();
  });
});

describe("getClipboardFiles", () => {
  test("returns every pasted file regardless of type (image + document)", () => {
    const image = makeFile("paste.png");
    const doc = new File(["x"], "spec.pdf", { type: "application/pdf" });
    const clipboardData = {
      items: {
        length: 3,
        0: { kind: "string", type: "text/plain", getAsFile: () => null },
        1: { kind: "file", type: "image/png", getAsFile: () => image },
        2: { kind: "file", type: "application/pdf", getAsFile: () => doc },
      },
      files: { length: 0 },
    } as unknown as DataTransfer;

    expect(getClipboardFiles(clipboardData)).toEqual([image, doc]);
  });

  test("falls back to clipboard files when items are unavailable", () => {
    const doc = new File(["x"], "notes.txt", { type: "text/plain" });
    const clipboardData = {
      items: { length: 0 },
      files: { length: 1, 0: doc },
    } as unknown as DataTransfer;

    expect(getClipboardFiles(clipboardData)).toEqual([doc]);
  });

  test("returns an empty array when nothing is on the clipboard", () => {
    const clipboardData = { items: { length: 0 }, files: { length: 0 } } as unknown as DataTransfer;
    expect(getClipboardFiles(clipboardData)).toEqual([]);
    expect(getClipboardFiles(null)).toEqual([]);
  });
});
