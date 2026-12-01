import { describe, expect, it } from "bun:test";
import type { ProjectFile } from "../../api/files";
import type { ProjectFolder } from "../../api/folders";
import { indexProjectFilesByPath, projectFolderPaths } from "../project-file-path";

function file(overrides: Partial<ProjectFile>): ProjectFile {
  return {
    id: "file-1",
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: "index.html",
    mimeType: "text/html",
    sizeBytes: 12,
    storagePath: "teams/team-1/projects/project-1/files/file-1",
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

function folder(id: string, name: string, parentFolderId: string | null = null): ProjectFolder {
  return {
    id,
    projectId: "project-1",
    parentFolderId,
    name,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt: "2026-04-25T00:00:00.000Z",
    updatedAt: "2026-04-25T00:00:00.000Z",
    deletedAt: null,
  };
}

describe("indexProjectFilesByPath", () => {
  it("keys every live file by its full project path, whatever its type", () => {
    const index = indexProjectFilesByPath(
      [
        file({ id: "page", name: "index.html", parentFolderId: "site" }),
        file({ id: "make", name: "Makefile", mimeType: null }),
        file({ id: "zip", name: "assets.zip", parentFolderId: "dist", mimeType: "application/zip" }),
      ],
      [folder("site", "site"), folder("dist", "build", "site")],
    );

    expect([...index.keys()].sort()).toEqual(["Makefile", "site/build/assets.zip", "site/index.html"]);
    expect(index.get("Makefile")?.id).toBe("make");
  });

  it("follows the live folder chain over a stale source-path stamp", () => {
    const index = indexProjectFilesByPath(
      [file({ id: "moved", name: "hero.png", parentFolderId: "img", metadata: { sourcePath: "old/hero.png" } })],
      [folder("img", "images")],
    );

    expect(index.has("images/hero.png")).toBe(true);
    expect(index.has("old/hero.png")).toBe(false);
  });

  it("falls back to the stamp, then the legacy slash-in-name row", () => {
    const index = indexProjectFilesByPath(
      [
        file({ id: "stamped", name: "plan.md", metadata: { sourcePath: "docs/plan.md" } }),
        file({ id: "legacy", name: "slides/slide-1.html" }),
      ],
      [],
    );

    expect(index.get("docs/plan.md")?.id).toBe("stamped");
    expect(index.get("slides/slide-1.html")?.id).toBe("legacy");
  });

  it("leaves out deleted rows and link rows", () => {
    const index = indexProjectFilesByPath(
      [
        file({ id: "gone", name: "old.html", deletedAt: "2026-05-01T00:00:00.000Z" }),
        file({ id: "link", name: "Figma", kind: "link", storagePath: null, externalUrl: "https://figma.com/x" }),
      ],
      [],
    );

    expect(index.size).toBe(0);
  });

  it("lets a folder-chain claim win a path another row only claims by stamp", () => {
    const index = indexProjectFilesByPath(
      [
        file({ id: "stale", name: "index.html", metadata: { sourcePath: "site/index.html" } }),
        file({ id: "live", name: "index.html", parentFolderId: "site" }),
      ],
      [folder("site", "site")],
    );

    expect(index.get("site/index.html")?.id).toBe("live");
  });

  it("keeps a path two different files claim equally, without picking one", () => {
    const index = indexProjectFilesByPath(
      [
        file({ id: "a", name: "logo.png", storagePath: "blob-a" }),
        file({ id: "b", name: "logo.png", storagePath: "blob-b" }),
      ],
      [],
    );

    expect(index.has("logo.png")).toBe(true);
    expect(index.get("logo.png")).toBeNull();
  });
});

describe("projectFolderPaths", () => {
  it("names real folders and every parent a file's path implies", () => {
    const paths = projectFolderPaths(
      [
        file({ id: "slide", name: "slides/slide-1.html", parentFolderId: "deck" }),
        file({ id: "stamped", name: "plan.md", metadata: { sourcePath: "docs/2026/plan.md" } }),
      ],
      [folder("deck", "deck"), folder("empty", "empty")],
    );

    expect([...paths].sort()).toEqual(["deck", "deck/slides", "docs", "docs/2026", "empty"]);
  });
});
