import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { PromptAttachmentDraft } from "../ImageAttachmentControl";
import type { usePromptAttachmentUploads as UseUploads } from "../use-prompt-attachment-uploads";

const uploadMock = mock(async (_projectId: string, file: File) => ({
  id: `uploaded-${file.name}`,
  name: file.name,
  mimeType: file.type,
}));
const deleteMock = mock(async (_fileId: string) => undefined);
mock.module(new URL("../../../lib/upload-file.ts", import.meta.url).pathname, () => ({
  CHAT_ATTACHMENT_UPLOAD_PURPOSE: "chat_attachment",
  uploadFailureTrace: () => null,
  uploadFileToProject: uploadMock,
}));
mock.module(new URL("../../../api/files.ts", import.meta.url).pathname, () => ({ deleteFile: deleteMock }));

const { abandonPromptAttachmentUploads, usePromptAttachmentUploads } = (await import(
  "../use-prompt-attachment-uploads"
)) as {
  abandonPromptAttachmentUploads: (scope: string) => void;
  usePromptAttachmentUploads: typeof UseUploads;
};
const { useComposerAttachmentKey } = await import("../use-prompt-attachments");
const { useComposerAttachmentDraftsStore } = await import("../../../stores/composer-attachment-drafts-store");

/** Every composer key a test used, retired afterwards as a chatless composer's key is when it goes. */
const usedKeys = new Set<string>();
function useChatlessKey(): string {
  const key = useComposerAttachmentKey(null);
  usedKeys.add(key);
  return key;
}

let root: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  for (const key of usedKeys) {
    abandonPromptAttachmentUploads(key);
    useComposerAttachmentDraftsStore.getState().dropEntry(key);
  }
  usedKeys.clear();
  uploadMock.mockClear();
  deleteMock.mockClear();
});

describe("usePromptAttachmentUploads deferred privacy boundary", () => {
  test("does not upload a deferred pasted-text draft before prepare and reuses the ready result", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const draft: PromptAttachmentDraft = {
      id: "paste-1",
      file: new File(["long text"], "pasted_text_2026-07-26_12-00-00.txt", {
        type: "text/plain;charset=utf-8",
      }),
      previewUrl: null,
      deferred: true,
    };
    let latest: ReturnType<typeof usePromptAttachmentUploads> | null = null;
    function Harness() {
      latest = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));

    expect(uploadMock).toHaveBeenCalledTimes(0);
    expect(latest?.uploadStates["paste-1"]).toEqual({ status: "deferred" });

    let first: Awaited<ReturnType<NonNullable<typeof latest>["prepareDeferredUploads"]>> = [];
    await act(async () => {
      first = (await latest?.prepareDeferredUploads()) ?? [];
    });
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(first[0]?.fileId).toBe("uploaded-pasted_text_2026-07-26_12-00-00.txt");

    const second = await latest?.prepareDeferredUploads();
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  test("retry waits for the previous upload promise to settle before starting replacement", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const file = new File(["data"], "retry.txt", { type: "text/plain" });
    const draft: PromptAttachmentDraft = { id: "retry-1", file, previewUrl: null };
    let settle!: (error: Error) => void;
    uploadMock.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          settle = reject;
        }),
    );
    uploadMock.mockResolvedValueOnce({ id: "replacement", name: "retry.txt", mimeType: "text/plain" });
    let latest: ReturnType<typeof usePromptAttachmentUploads> | null = null;
    function Harness() {
      latest = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    expect(uploadMock).toHaveBeenCalledTimes(1);
    let retryPromise: Promise<void> | undefined;
    await act(async () => {
      retryPromise = latest?.retryUpload("retry-1");
      await Promise.resolve();
    });
    expect(uploadMock).toHaveBeenCalledTimes(1);
    settle(new Error("first failed"));
    await act(async () => {
      await retryPromise;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(uploadMock).toHaveBeenCalledTimes(2);
  });

  /**
   * A mask failure deletes the source it had already uploaded, but the source
   * promise stayed in the per-job cache that exists so a mask retry does not
   * upload the source twice. Retry then reused the cached id and produced an
   * attachment pointing at a file that no longer existed on the server.
   */
  test("retry after a mask failure re-uploads the source it had deleted", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const file = new File(["image"], "shot.png", { type: "image/png" });
    const maskFile = new File(["mask"], "shot-mask.png", { type: "image/png" });
    const draft: PromptAttachmentDraft = { id: "masked-1", file, maskFile, previewUrl: null };

    uploadMock
      .mockResolvedValueOnce({ id: "source-1", name: file.name, mimeType: file.type })
      .mockRejectedValueOnce(new Error("mask failed"))
      .mockResolvedValueOnce({ id: "source-2", name: file.name, mimeType: file.type })
      .mockResolvedValueOnce({ id: "mask-2", name: maskFile.name, mimeType: maskFile.type });

    let latest: ReturnType<typeof usePromptAttachmentUploads> | null = null;
    function Harness() {
      latest = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => {
      root?.render(<Harness />);
      await Promise.resolve();
      await Promise.resolve();
    });
    // The compensation removed the source it had uploaded.
    expect(deleteMock).toHaveBeenCalledWith("source-1");

    await act(async () => {
      await latest?.retryUpload("masked-1");
      await Promise.resolve();
      await Promise.resolve();
    });

    const attachment = latest?.uploadedAttachments?.[0] ?? latest?.states?.["masked-1"]?.attachment;
    expect(attachment?.fileId).toBe("source-2");
  });

  test("discarding mid-upload deletes a file the aborted attempt still produced", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const file = new File(["data"], "late.png", { type: "image/png" });
    const draft: PromptAttachmentDraft = { id: "late-1", file, previewUrl: null };

    // The transfer is still running when the chip is removed, and then lands:
    // the transport reconciled the cancelled attempt and a file exists anyway.
    let settle!: (value: { id: string; name: string; mimeType: string }) => void;
    uploadMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }),
    );

    let latest: ReturnType<typeof usePromptAttachmentUploads> | null = null;
    function Harness() {
      latest = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));

    let discardPromise: Promise<void> | undefined;
    await act(async () => {
      discardPromise = latest?.discardUpload("late-1");
      await Promise.resolve();
    });

    // Nothing is visible in state yet, so a discard that only reads state would
    // already be finished here and would never delete the late file.
    settle({ id: "late-file", name: "late.png", mimeType: "image/png" });
    await act(async () => {
      await discardPromise;
      await Promise.resolve();
    });

    expect(deleteMock).toHaveBeenCalledWith("late-file");
  });

  test("retry waits for an in-flight mask, not just the source file", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const file = new File(["source"], "shot.png", { type: "image/png" });
    const maskFile = new File(["mask"], "shot-mask.png", { type: "image/png" });
    const draft: PromptAttachmentDraft = { id: "mask-1", file, maskFile, previewUrl: null };

    // The source settles immediately; the mask is still in flight when retry fires.
    let settleMask!: (value: { id: string; name: string; mimeType: string }) => void;
    uploadMock.mockImplementation((_projectId: string, uploaded: File) =>
      uploaded === maskFile
        ? new Promise((resolve) => {
            settleMask = resolve;
          })
        : Promise.resolve({ id: "source-file", name: "shot.png", mimeType: "image/png" }),
    );

    let latest: ReturnType<typeof usePromptAttachmentUploads> | null = null;
    function Harness() {
      latest = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));

    let retryPromise: Promise<void> | undefined;
    await act(async () => {
      retryPromise = latest?.retryUpload("mask-1");
      await Promise.resolve();
    });

    // The mask has not settled, so retry must still be waiting: it may not have
    // torn the job down and started a replacement yet.
    let resolved = false;
    void retryPromise?.then(() => {
      resolved = true;
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolved).toBe(false);

    settleMask({ id: "mask-file", name: "shot-mask.png", mimeType: "image/png" });
    await act(async () => {
      await retryPromise;
      await Promise.resolve();
    });
    expect(resolved).toBe(true);
  });

  test("discarding a ready image deletes its exact source and mask once", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const draft: PromptAttachmentDraft = {
      id: "image-1",
      file: new File(["image"], "photo.png", { type: "image/png" }),
      maskFile: new File(["mask"], "photo-mask.png", { type: "image/png" }),
      previewUrl: null,
    };
    uploadMock.mockImplementation(async (_projectId, file) => ({
      id: `id-${file.name}`,
      name: file.name,
      mimeType: file.type,
    }));
    let latest: ReturnType<typeof usePromptAttachmentUploads> | null = null;
    function Harness() {
      latest = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await latest?.discardUpload("image-1");
    });
    expect(deleteMock).toHaveBeenCalledTimes(2);
    expect(deleteMock.mock.calls.map(([id]) => id).sort()).toEqual(["id-photo-mask.png", "id-photo.png"]);
  });

  test("mask upload failure cleans only the newly staged source", async () => {
    const { uploadPromptAttachmentDraft } = await import("../use-prompt-attachment-uploads");
    const source = new File(["image"], "new.png", { type: "image/png" });
    const mask = new File(["mask"], "new-mask.png", { type: "image/png" });
    const staged = { id: "staged-source", name: source.name, mimeType: source.type };
    uploadMock.mockResolvedValueOnce(staged).mockRejectedValueOnce(new Error("mask failed"));
    await expect(
      uploadPromptAttachmentDraft("project-1", { id: "mask-1", file: source, maskFile: mask, previewUrl: null }),
    ).rejects.toThrow("new-mask.png");
    expect(deleteMock).toHaveBeenCalledTimes(1);
    expect(deleteMock).toHaveBeenCalledWith("staged-source");
    expect(deleteMock).not.toHaveBeenCalledWith("existing-source");
  });
});
describe("usePromptAttachmentUploads over-limit refusal", () => {
  test("an HTML 413 from the edge reaches the composer as readable text, not API error 413", async () => {
    // Reproduces the production failure (2026-09-07): Cloudflare refuses a body
    // over 100 MiB with an HTML 413, so ApiError finds no `message` field and its
    // own text is the bare code. The attachment must land in `error` carrying the
    // sentence the user can act on.
    const { ApiError } = await import("../../../api/client");
    const { normalizeUploadTransportError, UPLOAD_TOO_LARGE_MESSAGE } = await import(
      "../../../lib/project-files-errors"
    );
    // Guard the premise: the raw transport error reads as a bare status code.
    const raw = new ApiError({
      status: 413,
      body: "<html><head><title>413 Request Entity Too Large</title></head></html>",
    });
    expect(raw.message).toBe("API error 413");
    // The transport boundary (api/files.ts) normalises it before any caller sees
    // it, so that is what the upload rejects with here.
    uploadMock.mockImplementationOnce(() => Promise.reject(normalizeUploadTransportError(raw)));

    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");

    const draft: PromptAttachmentDraft = {
      id: "big-1",
      file: new File(["x"], "ENG_Acme_Hospitality_WhitePaper_2026 (1).png", { type: "image/png" }),
    };

    let seen: ReturnType<typeof UseUploads> | null = null;
    function Probe(): null {
      seen = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }

    root = createRoot(container);
    await act(async () => root?.render(<Probe />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const state = seen?.uploadStates["big-1"];
    expect(state?.status).toBe("error");
    const shown = state?.status === "error" ? state.error : "";
    expect(shown).toBe(UPLOAD_TOO_LARGE_MESSAGE);
    expect(shown).not.toContain("API error 413");
    // The refusal explains itself, so it is not buried behind a filename prefix.
    expect(shown).not.toContain("Upload failed for");
    // Submit stays blocked while an attachment is unresolved.
    expect(seen?.uploadedAttachments).toBeNull();
    expect(seen?.uploadError).toBe(UPLOAD_TOO_LARGE_MESSAGE);
    // The same file is refused again, so the chip offers Remove, not Retry.
    expect(state?.status === "error" ? state.retryable : undefined).toBe(false);
  });

  test("an ordinary failure still names which attachment failed", async () => {
    uploadMock.mockImplementationOnce(() => Promise.reject(new Error("boom")));
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");

    const draft: PromptAttachmentDraft = {
      id: "other-1",
      file: new File(["x"], "notes.png", { type: "image/png" }),
    };
    let seen: ReturnType<typeof UseUploads> | null = null;
    function Probe(): null {
      seen = usePromptAttachmentUploads("project-1", [draft], useChatlessKey());
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Probe />));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const state = seen?.uploadStates["other-1"];
    expect(state?.status).toBe("error");
    const shown = state?.status === "error" ? state.error : "";
    expect(shown).toContain("notes.png");
    expect(shown).toContain("boom");
  });
});

describe("describeAttachmentUploadFailure", () => {
  test("a non-PDF-compatible Illustrator file gets its own copy and no retry", async () => {
    const { describeAttachmentUploadFailure, ILLUSTRATOR_NOT_PDF_COMPATIBLE_MESSAGE } = await import(
      "../use-prompt-attachment-uploads"
    );
    expect(describeAttachmentUploadFailure("flyer.ai", new Error("illustrator_not_pdf_compatible"))).toEqual({
      message: ILLUSTRATOR_NOT_PDF_COMPATIBLE_MESSAGE,
      retryable: false,
    });
  });

  test("an unsupported type is final and says what to attach instead", async () => {
    const { describeAttachmentUploadFailure } = await import("../use-prompt-attachment-uploads");
    const { ApiError } = await import("../../../api/client");
    const refused = new ApiError({ status: 415, body: { error: "unsupported_media_type", mime_type: "x/y" } });
    for (const error of [refused, new Error("unsupported_file_type: mystery has no recognised extension")]) {
      const failure = describeAttachmentUploadFailure("mystery.xyz", error);
      expect(failure.retryable).toBe(false);
      expect(failure.message).toBe(
        "mystery.xyz can't be attached. This file type isn't supported. Export it to PDF, PNG, JPG or SVG, and attach that.",
      );
    }
  });

  test("a transient failure stays retryable", async () => {
    const { describeAttachmentUploadFailure } = await import("../use-prompt-attachment-uploads");
    expect(describeAttachmentUploadFailure("notes.png", new Error("boom"))).toEqual({
      message: "Upload failed for notes.png: boom",
      retryable: true,
    });
  });
});

describe("usePromptAttachmentUploads upload purpose", () => {
  test("stages chat attachments by default and uploads plain project files when asked", async () => {
    const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
    Object.assign(globalThis, {
      window,
      document: window.document,
      HTMLElement: window.HTMLElement,
      Event: window.Event,
    });
    const container = window.document.getElementById("app");
    if (!container) throw new Error("missing app");
    const staged: PromptAttachmentDraft = { id: "staged", file: new File(["a"], "a.pdf"), previewUrl: null };
    const plain: PromptAttachmentDraft = { id: "plain", file: new File(["b"], "b.pdf"), previewUrl: null };
    function Harness() {
      usePromptAttachmentUploads("project-1", [staged], useChatlessKey());
      usePromptAttachmentUploads("project-1", [plain], useChatlessKey(), { purpose: "project_file" });
      return null;
    }
    root = createRoot(container);
    await act(async () => root?.render(<Harness />));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
    const optionsFor = (name: string) =>
      (uploadMock.mock.calls as unknown as [string, File, { purpose?: string }?][]).find(
        ([, file]) => file.name === name,
      )?.[2];
    expect(optionsFor("a.pdf")?.purpose).toBe("chat_attachment");
    expect(optionsFor("b.pdf")).toBeDefined();
    expect(optionsFor("b.pdf")?.purpose).toBeUndefined();
  });
});
