import { describe, expect, it, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import {
  formatProjectFileAddedBy,
  formatProjectFileBytes,
  formatProjectFileKind,
  isHtmlFile,
  projectFileGenerationAuthor,
  projectFileGenerationDisplayTitle,
  shortProjectFileId,
  sumProjectFileBytes,
} from "../project-file-format";

function file(overrides: Partial<ProjectFile> = {}): ProjectFile {
  return {
    id: "file-123456789",
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name: "brand.pdf",
    mimeType: "application/pdf",
    sizeBytes: 41 * 1024 * 1024,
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
    uploadedBy: null,
    uploadedByName: "Grace",
    uploadedByEmail: "grace@example.com",
    createdAt: "2026-04-25T00:00:00Z",
    updatedAt: "2026-04-25T00:00:00Z",
    deletedAt: null,
    ...overrides,
  };
}

describe("project file formatting", () => {
  test("formats common file metadata for list and preview surfaces", () => {
    expect(formatProjectFileKind(file())).toBe("File");
    expect(formatProjectFileAddedBy(file())).toBe("Grace");
    expect(formatProjectFileBytes(0)).toBe("0 B");
    expect(formatProjectFileBytes(file().sizeBytes)).toBe("41 MB");
    expect(formatProjectFileBytes(null)).toBe("—");
    expect(shortProjectFileId("1234567890abcdef")).toBe("12345678");
  });

  test("labels generated HTML artifacts and derives generation display fields", () => {
    const generated = file({
      kind: "generated_artifact",
      name: "landing.html",
      mimeType: "text/html",
      sourceTaskTitle: "Launch page",
      sourceTaskBrief: "Create launch page",
      sourceTaskCreatedByName: "Awesomic Studio",
      uploadedByName: null,
    });

    expect(formatProjectFileKind(generated)).toBe("HTML");
    expect(isHtmlFile(generated)).toBe(true);
    expect(projectFileGenerationDisplayTitle(generated)).toBe("Launch page");
    expect(projectFileGenerationAuthor(generated)).toBe("Awesomic Studio");
  });

  test("treats uploaded plain-text html as previewable HTML by filename", () => {
    const uploadedHtml = file({ name: "index.html", mimeType: "text/plain" });

    expect(isHtmlFile(uploadedHtml)).toBe(true);
    expect(formatProjectFileKind(uploadedHtml)).toBe("HTML");
  });
});

describe("sumProjectFileBytes", () => {
  it("adds BIGINT strings and numbers alike, because the wire sends both", () => {
    expect(sumProjectFileBytes([{ sizeBytes: "1024" }, { sizeBytes: 512 }])).toBe(1536);
  });

  it("skips files with no usable size instead of returning NaN", () => {
    // A pending upload, an external link, and a malformed value: one bad entry
    // would otherwise turn the whole total into NaN and render as "—".
    expect(
      sumProjectFileBytes([{ sizeBytes: null }, { sizeBytes: "" }, { sizeBytes: "abc" }, { sizeBytes: 100 }]),
    ).toBe(100);
  });

  it("is zero for an empty project", () => {
    expect(sumProjectFileBytes([])).toBe(0);
  });
});
