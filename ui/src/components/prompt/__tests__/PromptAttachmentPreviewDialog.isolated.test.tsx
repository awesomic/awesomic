import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

// mock.module is process-global. Keep the dialog fixture out of the shared
// process so upstream UI mocks cannot alter this boundary test.
const getFileMock = mock(async (_fileId?: string, _options?: { signal?: AbortSignal }) => {
  throw new Error("unexpected remote metadata request");
});
const fetchTextMock = mock(async () => {
  throw new Error("unexpected remote stream request");
});
mock.module(new URL("../../../api/files.ts", import.meta.url).pathname, () => ({
  buildStreamUrl: (id: string) => `/api/files/${id}/stream`,
  getFile: getFileMock,
  fetchFileTextPreview: fetchTextMock,
}));
const Pass = ({ children, ...props }: { children?: ReactNode } & Record<string, unknown>) => (
  <div {...props}>{children}</div>
);
mock.module(new URL("../../ui/index.ts", import.meta.url).pathname, () => ({
  Button: Pass,
  Dialog: Pass,
  DialogContent: Pass,
  DialogDescription: Pass,
  DialogHeader: Pass,
  DialogTitle: Pass,
}));

const { PromptAttachmentPreviewDialog } = await import("../PromptAttachmentPreviewDialog");
let root: Root | null = null;
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = null;
  getFileMock.mockClear();
  getFileMock.mockImplementation(async (_fileId?: string, _options?: { signal?: AbortSignal }) => {
    throw new Error("unexpected remote metadata request");
  });
  fetchTextMock.mockClear();
  fetchTextMock.mockImplementation(async () => {
    throw new Error("unexpected remote stream request");
  });
});

function installDom() {
  const { window } = parseHTML("<html><body><div id='app'></div></body></html>");
  window.requestAnimationFrame = ((callback: FrameRequestCallback) => {
    callback(0);
    return 1;
  }) as typeof window.requestAnimationFrame;
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
  });
  const container = window.document.getElementById("app");
  if (!container) throw new Error("missing app");
  root = createRoot(container);
  return container;
}

describe("PromptAttachmentPreviewDialog", () => {
  test("renders local active formats as escaped bounded source without network", async () => {
    const container = installDom();
    const file = new File(["<script>window.pwned=true</script>"], "unsafe.svg", { type: "image/svg+xml" });
    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{ id: "local-1", draft: { id: "local-1", file, previewUrl: null } }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
    });

    expect(container.textContent).toContain("<script>window.pwned=true</script>");
    expect(container.querySelector("script")).toBeNull();
    expect(getFileMock).toHaveBeenCalledTimes(0);
    expect(fetchTextMock).toHaveBeenCalledTimes(0);
  });

  test("revokes a dialog-owned media URL once when the target closes", async () => {
    const container = installDom();
    let revokeCount = 0;
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => "blob:dialog-owned";
    URL.revokeObjectURL = () => {
      revokeCount += 1;
    };
    try {
      const file = new File(["pdf"], "brief.pdf", { type: "application/pdf" });
      await act(async () => {
        root?.render(
          <PromptAttachmentPreviewDialog
            target={{ id: "local-2", draft: { id: "local-2", file, previewUrl: null } }}
            onClose={() => {}}
          />,
        );
        await Promise.resolve();
      });
      expect(container.querySelector("iframe")?.getAttribute("src")).toBe("blob:dialog-owned");
      await act(async () => {
        root?.render(<PromptAttachmentPreviewDialog target={null} onClose={() => {}} />);
      });
      expect(revokeCount).toBe(1);
    } finally {
      URL.createObjectURL = originalCreate;
      URL.revokeObjectURL = originalRevoke;
    }
  });

  test("uses authoritative remote metadata and a bounded text preview", async () => {
    const container = installDom();
    getFileMock.mockImplementationOnce(async () => remoteFile({ name: "renamed.txt", mimeType: "text/plain" }));
    fetchTextMock.mockImplementationOnce(async () => ({ text: "authoritative body", truncated: true }));

    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{
            id: "remote-1",
            draft: {
              id: "remote-1",
              existing: { fileId: "file-1", name: "stale.txt", mimeType: "text/plain", isImage: false },
              previewUrl: null,
            },
          }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("renamed.txt");
    expect(container.textContent).toContain("authoritative body");
    expect(container.textContent).toContain("Preview truncated");
    expect(getFileMock).toHaveBeenCalledWith("file-1", { signal: expect.any(AbortSignal) });
    expect(fetchTextMock).toHaveBeenCalledWith(
      "file-1",
      expect.objectContaining({ sizeBytes: 24, maxBytes: expect.any(Number), signal: expect.any(AbortSignal) }),
    );
  });

  test("previews a file attached privately in a direct message", async () => {
    const container = installDom();
    getFileMock.mockImplementationOnce(async () =>
      remoteFile({ name: "dm-notes.txt", mimeType: "text/plain", uploadStatus: "private" }),
    );
    fetchTextMock.mockImplementationOnce(async () => ({ text: "only for us", truncated: false }));

    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{
            id: "dm-1",
            draft: {
              id: "dm-1",
              existing: { fileId: "file-1", name: "dm-notes.txt", mimeType: "text/plain", isImage: false },
              previewUrl: null,
            },
          }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("only for us");
    expect(container.textContent).not.toContain("removed");
  });

  test("aborts a pending authoritative metadata request when the dialog closes", async () => {
    installDom();
    let metadataSignal: AbortSignal | undefined;
    getFileMock.mockImplementationOnce(
      async (_id?: string, options?: { signal?: AbortSignal }) =>
        await new Promise((resolve) => {
          metadataSignal = options?.signal;
          options?.signal?.addEventListener("abort", () => resolve(remoteFile()), { once: true });
        }),
    );

    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{
            id: "remote-metadata",
            draft: {
              id: "remote-metadata",
              existing: { fileId: "file-metadata", name: "slow.pdf", mimeType: "application/pdf", isImage: false },
              previewUrl: null,
            },
          }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
    });
    await act(async () => {
      root?.render(<PromptAttachmentPreviewDialog target={null} onClose={() => {}} />);
      await Promise.resolve();
    });

    expect(metadataSignal?.aborted).toBe(true);
  });

  test("shows the removed state when authoritative metadata was deleted while open", async () => {
    const container = installDom();
    getFileMock.mockImplementationOnce(async () => remoteFile({ deletedAt: "2026-07-26T00:00:00Z" }));

    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{
            id: "remote-removed",
            draft: {
              id: "remote-removed",
              existing: { fileId: "file-removed", name: "old.pdf", mimeType: "application/pdf", isImage: false },
              previewUrl: null,
            },
          }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.textContent).toContain("This attachment has been removed.");
    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector('[role="status"]')?.textContent).toContain("This attachment has been removed.");
  });

  test("reserves a mobile close-button lane for long generated filenames", async () => {
    const container = installDom();
    const file = new File(["long paste"], "pasted_text_2026-07-27_1234567890.md", { type: "text/markdown" });
    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{ id: "local-title", draft: { id: "local-title", file, previewUrl: null } }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
    });

    const title = Array.from(container.querySelectorAll("div")).find((element) =>
      element.className.includes("truncate"),
    );
    expect(title?.className).toContain("min-w-0");
    expect(title?.parentElement?.className).toContain("pr-8");
  });

  test("aborts a pending remote text preview when the dialog closes", async () => {
    installDom();
    let previewSignal: AbortSignal | undefined;
    getFileMock.mockImplementationOnce(async () => remoteFile({ mimeType: "text/plain", name: "slow.txt" }));
    fetchTextMock.mockImplementationOnce(
      async (_id: string, options: { signal?: AbortSignal }) =>
        await new Promise((resolve) => {
          previewSignal = options.signal;
          options.signal?.addEventListener("abort", () => resolve({ text: "", truncated: false }), { once: true });
        }),
    );

    await act(async () => {
      root?.render(
        <PromptAttachmentPreviewDialog
          target={{
            id: "remote-slow",
            draft: {
              id: "remote-slow",
              existing: { fileId: "file-slow", name: "slow.txt", mimeType: "text/plain", isImage: false },
              previewUrl: null,
            },
          }}
          onClose={() => {}}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      root?.render(<PromptAttachmentPreviewDialog target={null} onClose={() => {}} />);
      await Promise.resolve();
    });

    expect(previewSignal?.aborted).toBe(true);
  });

  test("ignores a late first response after switching rapidly to another target", async () => {
    const container = installDom();
    let resolveFirst!: (file: ReturnType<typeof remoteFile>) => void;
    let firstSignal: AbortSignal | undefined;
    let secondSignal: AbortSignal | undefined;
    getFileMock
      .mockImplementationOnce(
        async (_id?: string, options?: { signal?: AbortSignal }) =>
          await new Promise((resolve) => {
            firstSignal = options?.signal;
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(async (_id?: string, options?: { signal?: AbortSignal }) => {
        secondSignal = options?.signal;
        return remoteFile({ id: "file-2", name: "second.pdf" });
      });
    const firstTarget = {
      id: "remote-first",
      draft: {
        id: "remote-first",
        existing: { fileId: "file-1", name: "first.pdf", mimeType: "application/pdf", isImage: false },
        previewUrl: null,
      },
    };
    const secondTarget = {
      id: "remote-second",
      draft: {
        id: "remote-second",
        existing: { fileId: "file-2", name: "second.pdf", mimeType: "application/pdf", isImage: false },
        previewUrl: null,
      },
    };

    await act(async () => {
      root?.render(<PromptAttachmentPreviewDialog target={firstTarget} onClose={() => {}} />);
      await Promise.resolve();
    });
    await act(async () => {
      root?.render(<PromptAttachmentPreviewDialog target={secondTarget} onClose={() => {}} />);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      resolveFirst(remoteFile({ id: "file-1", name: "late-first.pdf" }));
      await Promise.resolve();
    });

    expect(firstSignal?.aborted).toBe(true);
    expect(secondSignal?.aborted).toBe(false);
    expect(container.textContent).toContain("second.pdf");
    expect(container.textContent).not.toContain("late-first.pdf");
    expect(container.querySelector("iframe")?.getAttribute("src")).toBe("/api/files/file-2/stream");
  });

  test("does not revoke a borrowed image thumbnail", async () => {
    installDom();
    const originalRevoke = URL.revokeObjectURL;
    let revokeCount = 0;
    URL.revokeObjectURL = () => {
      revokeCount += 1;
    };
    try {
      await act(async () => {
        root?.render(
          <PromptAttachmentPreviewDialog
            target={{
              id: "local-image",
              draft: {
                id: "local-image",
                file: new File(["png"], "hero.png", { type: "image/png" }),
                previewUrl: "blob:borrowed-thumbnail",
              },
            }}
            onClose={() => {}}
          />,
        );
        await Promise.resolve();
      });
      await act(async () => {
        root?.render(<PromptAttachmentPreviewDialog target={null} onClose={() => {}} />);
      });
      expect(revokeCount).toBe(0);
    } finally {
      URL.revokeObjectURL = originalRevoke;
    }
  });
});

function remoteFile(
  overrides: Partial<{
    id: string;
    name: string;
    mimeType: string | null;
    deletedAt: string | null;
    uploadStatus: "active" | "private";
  }> = {},
) {
  return {
    id: overrides.id ?? "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file" as const,
    name: overrides.name ?? "brief.pdf",
    mimeType: overrides.mimeType ?? "application/pdf",
    sizeBytes: 24,
    storagePath: "uploads/file-1",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: overrides.uploadStatus ?? ("active" as const),
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: "user-1",
    uploadedByName: "Tester",
    uploadedByEmail: "tester@example.com",
    createdAt: "2026-07-26T00:00:00Z",
    updatedAt: "2026-07-26T00:00:00Z",
    deletedAt: overrides.deletedAt ?? null,
  };
}
