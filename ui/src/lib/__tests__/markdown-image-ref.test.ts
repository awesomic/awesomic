import { describe, expect, it } from "bun:test";
import type { ProjectFile } from "../../api/files";
import { markdownMediaKind, markdownMediaProjectFile, markdownMediaWorkspacePath } from "../markdown-image-ref";

function stamped(id: string, sourcePath: string): ProjectFile {
  return {
    id,
    projectId: "project-1",
    parentFolderId: null,
    kind: "generated_artifact",
    name: sourcePath.split("/").pop() ?? sourcePath,
    mimeType: null,
    sizeBytes: 12,
    storagePath: `teams/team-1/projects/project-1/files/${id}`,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: { sourcePath },
    uploadStatus: "active",
    currentVersionId: "version-1",
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt: "2026-10-19T00:00:00.000Z",
    updatedAt: "2026-10-19T00:00:00.000Z",
    deletedAt: null,
  };
}

describe("markdownMediaWorkspacePath", () => {
  it("resolves a reference against the Markdown file's folder, decoding it once", () => {
    expect(markdownMediaWorkspacePath("images/hero.png", "reports/launch.md")).toBe("reports/images/hero.png");
    expect(markdownMediaWorkspacePath("./shots/a%20b.JPG", "reports/launch.md")).toBe("reports/shots/a b.JPG");
    expect(markdownMediaWorkspacePath("../delivery/after.webp", "reports/launch.md")).toBe("delivery/after.webp");
    expect(markdownMediaWorkspacePath("hero.png?v=2#top", "launch.md")).toBe("hero.png");
  });

  it("refuses web addresses, root-absolute paths, and escapes from the project", () => {
    for (const reference of [
      "https://tracker.example/pixel.png",
      "//tracker.example/pixel.png",
      "data:image/png;base64,AAAA",
      "/etc/hero.png",
      "../../outside.png",
      "images%2F..%2F..%2F..%2Fx.png",
    ]) {
      expect(markdownMediaWorkspacePath(reference, "reports/launch.md")).toBeNull();
    }
  });

  it("shows raster images and video only, so a document or an SVG download never paints a broken frame", () => {
    for (const reference of ["notes.md", "page.html", "logo.svg", "song.mp3", "images/"]) {
      expect(markdownMediaWorkspacePath(reference, "launch.md")).toBeNull();
    }
    for (const reference of [
      "a.png",
      "a.jpeg",
      "a.jpg",
      "a.webp",
      "a.gif",
      "a.avif",
      "clip.mp4",
      "clip.webm",
      "clip.MOV",
    ]) {
      expect(markdownMediaWorkspacePath(reference, "launch.md")).toBe(reference);
    }
  });
});

describe("markdownMediaKind", () => {
  it("names an image or a video by extension, ignoring a query or fragment", () => {
    expect(markdownMediaKind("thread-media/01-anything-you-make.gif")).toBe("image");
    expect(markdownMediaKind("film/supernova-v41-web.mp4?v=2#t=3")).toBe("video");
    expect(markdownMediaKind("notes.md")).toBeNull();
    expect(markdownMediaKind("01-anything-you-make")).toBeNull();
  });

  it("classifies a percent-encoded reference by its decoded path, as the resolvers read it", () => {
    expect(markdownMediaKind("film%2Flaunch%2Emp4")).toBe("video");
    expect(markdownMediaKind("shots%2Fhero%2Epng")).toBe("image");
    expect(markdownMediaKind("broken%E0%A4%A.mp4")).toBe("video");
  });
});

describe("markdownMediaProjectFile", () => {
  const markdown = stamped("md", "reports/launch.md");
  const hero = stamped("hero", "reports/images/hero.png");
  const logo = stamped("logo", "reports/images/logo.svg");

  it("finds the project file an image reference names", () => {
    expect(markdownMediaProjectFile("images/hero.png", markdown, [markdown, hero, logo], [])?.id).toBe("hero");
  });

  it("returns null for a missing file or a format the preview does not show", () => {
    expect(markdownMediaProjectFile("images/missing.png", markdown, [markdown, hero], [])).toBeNull();
    expect(markdownMediaProjectFile("images/logo.svg", markdown, [markdown, hero, logo], [])).toBeNull();
  });
});
