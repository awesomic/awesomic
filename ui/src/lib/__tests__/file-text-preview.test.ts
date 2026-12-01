import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "@/api/files";
import { isMonacoTextFile, isPdfProjectFile, languageForTextFile } from "../file-text-preview";

function file(overrides: Partial<ProjectFile>): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "notes.txt",
    mimeType: "text/plain",
    sizeBytes: 12,
    storagePath: "teams/t/projects/p/files/file-1/v1-notes.txt",
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-04-25T00:00:00.000Z",
    updatedAt: "2026-04-25T00:00:00.000Z",
    deletedAt: null,
    ...overrides,
  };
}

describe("file text preview helpers", () => {
  test("detects editable text files and infers Monaco language", () => {
    const projectFile = file({ name: "theme.css", mimeType: "text/css" });

    expect(isMonacoTextFile(projectFile)).toBe(true);
    expect(languageForTextFile(projectFile)).toBe("css");
  });

  test("keeps html and generated artifacts on visual previews", () => {
    expect(isMonacoTextFile(file({ name: "index.html", mimeType: "text/html" }))).toBe(false);
    expect(isMonacoTextFile(file({ kind: "generated_artifact", name: "landing.html", mimeType: "text/html" }))).toBe(
      false,
    );
  });

  test("opens uploaded html stored as text/plain in Monaco", () => {
    const uploadedHtml = file({ name: "index.html", mimeType: "text/plain" });

    expect(isMonacoTextFile(uploadedHtml)).toBe(true);
    expect(languageForTextFile(uploadedHtml)).toBe("html");
  });

  test("requires stored bytes before opening Monaco", () => {
    expect(isMonacoTextFile(file({ storagePath: null, externalUrl: "https://example.com" }))).toBe(false);
  });

  test("detects stored PDF files by MIME type or extension", () => {
    expect(isPdfProjectFile(file({ name: "brand-book.bin", mimeType: "application/pdf" }))).toBe(true);
    expect(isPdfProjectFile(file({ name: "brand-book.PDF", mimeType: "application/octet-stream" }))).toBe(true);
    expect(isPdfProjectFile(file({ name: "remote.pdf", storagePath: null }))).toBe(false);
  });
});
