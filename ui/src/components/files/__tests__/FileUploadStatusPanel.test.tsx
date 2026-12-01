import { describe, expect, test } from "bun:test";
import { renderToString } from "react-dom/server";
import type { ProjectFile } from "../../../api/files";
import type { UploadState } from "../../../hooks/use-file-upload";
import { FileUploadStatusPanel } from "../FileUploadStatusPanel";

function makeFile(name: string): File {
  return new File([new Uint8Array([1, 2, 3])], name, { type: "application/pdf" });
}

function makeProjectFile(name: string): ProjectFile {
  return {
    id: "project-file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name,
    mimeType: "application/pdf",
    sizeBytes: 3,
    storagePath: "projects/project-1/file.pdf",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: null,
    sourceRunId: null,
    uploadedBy: "user-1",
    uploadedByName: "Test User",
    uploadedByEmail: "test@example.com",
    createdAt: "2026-07-13T00:00:00.000Z",
    updatedAt: "2026-07-13T00:00:00.000Z",
    deletedAt: null,
  };
}

function render(uploads: Record<string, UploadState>): string {
  return renderToString(<FileUploadStatusPanel uploads={uploads} onCancel={() => {}} onClearDone={() => {}} />);
}

describe("FileUploadStatusPanel", () => {
  test("renders an accessible Drive-style progress row while a file uploads", () => {
    const html = render({
      "upload-1": { status: "uploading", file: makeFile("brief.pdf"), progress: 0.42 },
    });

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("Uploading 1 item");
    expect(html).toContain("brief.pdf");
    expect(html).toContain("42%");
    expect(html).toContain('aria-label="Cancel upload for brief.pdf"');
  });

  test("shows completed and failed rows with terminal actions", () => {
    const file = makeFile("brief.pdf");
    const html = render({
      "upload-1": { status: "done", file, progress: 1, result: makeProjectFile(file.name) },
      "upload-2": { status: "error", file: makeFile("broken.pdf"), progress: 0.2, error: "quota exceeded" },
    });

    expect(html).toContain("1 upload failed");
    expect(html).toContain("Upload complete");
    expect(html).toContain("quota exceeded");
    expect(html).toContain('aria-label="Clear completed uploads"');
    expect(html).toContain('aria-label="Dismiss upload for broken.pdf"');
  });

  test("does not offer a misleading cancel action while server completion is in progress", () => {
    const html = render({
      "upload-1": { status: "processing", file: makeFile("brief.pdf"), progress: 0.99 },
    });

    // Was "Finishing…" at a bare 100%, which the user reads as success while
    // the server can still reject the file. Name the phase instead.
    expect(html).toContain("Verifying file…");
    expect(html).toContain("transform:translateX(-1%)");
    expect(html).not.toContain('aria-label="Cancel upload for brief.pdf"');
    expect(html).not.toContain('aria-label="Dismiss upload for brief.pdf"');
  });

  test("shows the time-remaining estimate only while uploading", () => {
    const uploading = render({
      "upload-1": {
        status: "uploading",
        file: makeFile("export.zip"),
        progress: 0.4,
        etaLabel: "about 8 minutes left",
      },
    });
    expect(uploading).toContain("about 8 minutes left");

    // Verification is not upload time, so the estimate must be gone by then.
    const verifying = render({
      "upload-1": { status: "processing", file: makeFile("export.zip"), progress: 0.99 },
    });
    expect(verifying).not.toContain("minutes left");
  });

  test("shows no estimate while one has not been earned yet", () => {
    // The first 15 seconds, a stall, a retry rollback and an unstable link all
    // arrive here as a null label; the row must simply omit the line.
    const html = render({
      "upload-1": { status: "uploading", file: makeFile("export.zip"), progress: 0.05, etaLabel: null },
    });
    expect(html).toContain("5%");
    expect(html).not.toContain("left</p>");
  });

  test("stops claiming to be uploading once every byte is sent", () => {
    // Caught by looking at the rendered tray: the heading still said
    // "Uploading 1 item" while the row itself said "Verifying file…".
    const html = render({
      "upload-1": { status: "processing", file: makeFile("export.zip"), progress: 0.99 },
    });
    expect(html).toContain("Verifying 1 item");
    expect(html).not.toContain("Uploading 1 item");
  });

  test("labels the progress bar for screen readers", () => {
    const html = render({
      "upload-1": { status: "uploading", file: makeFile("export.zip"), progress: 0.4, etaLabel: null },
    });
    expect(html).toContain('aria-label="Upload progress for export.zip"');
  });

  test("renders nothing when there are no uploads", () => {
    expect(render({})).toBe("");
  });
});
