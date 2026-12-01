import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";
import {
  buildFilesBreadcrumbs,
  buildGeneratedFileTreeProjection,
  buildGeneratedVirtualFolderId,
  type FilesLocation,
  filesLocationExists,
  filesLocationPath,
  parseGeneratedFilePath,
  resolveFilesLocation,
  resolveFilesTargetLocation,
} from "../generated-file-tree";

function folder(id: string, parentFolderId: string | null = null, name = id, projectId = "project-1"): ProjectFolder {
  return {
    id,
    projectId,
    parentFolderId,
    name,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt: "2026-07-27T00:00:00Z",
    updatedAt: "2026-07-27T00:00:00Z",
    deletedAt: null,
  };
}

function file(
  id: string,
  name = `${id}.txt`,
  parentFolderId: string | null = null,
  projectId = "project-1",
): ProjectFile {
  return {
    id,
    projectId,
    parentFolderId,
    kind: "file",
    name,
    mimeType: "text/plain",
    sizeBytes: 10,
    storagePath: `teams/team-1/projects/${projectId}/files/${id}/v1.txt`,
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
    createdAt: "2026-07-27T00:00:00Z",
    updatedAt: "2026-07-27T00:00:00Z",
    deletedAt: null,
  };
}

function location(partial: Partial<FilesLocation> = {}): FilesLocation {
  return {
    projectId: "project-1",
    realFolderId: null,
    virtualPath: [],
    ...partial,
  };
}

describe("generated-file-tree", () => {
  test("parses only safe slash-delimited generated paths", () => {
    expect(parseGeneratedFilePath("AI Workshop/slides/slide-01.html")).toEqual([
      "AI Workshop",
      "slides",
      "slide-01.html",
    ]);
    expect(parseGeneratedFilePath("README.md")).toBeNull();

    for (const malformed of [
      "\\server\\file.txt",
      "images\\hero.png",
      "images%2fhero.png",
      "images%2Fhero.png",
      "images%5chero.png",
      "images%5Chero.png",
      "/absolute.txt",
      "trailing/",
      "images//hero.png",
      "./local.txt",
      "../secret.txt",
      "images/./hero.png",
      "images/../hero.png",
    ]) {
      expect(parseGeneratedFilePath(malformed)).toBeNull();
    }
  });

  test("builds recursive shared prefixes while preserving file identity and stored names", () => {
    const slide = file("slide", "AI Workshop/slides/slide-01.html");
    const image = file("image", "AI Workshop/images/hero.png");
    const readme = file("readme", "README.md");

    const projection = buildGeneratedFileTreeProjection({
      location: location(),
      folders: [],
      files: [image, readme, slide],
    });

    expect(projection.virtualFolders.map((item) => item.sourceName)).toEqual(["AI Workshop"]);
    expect(projection.files).toEqual([{ file: readme, displayName: "README.md" }]);

    const workshop = projection.virtualFolders[0];
    if (!workshop) throw new Error("workshop folder missing");
    expect(workshop.children.filter((item) => item.kind === "virtual_folder").map((item) => item.sourceName)).toEqual([
      "images",
      "slides",
    ]);
    const slides = workshop.children.find((item) => item.kind === "virtual_folder" && item.sourceName === "slides");
    if (!slides || slides.kind !== "virtual_folder") throw new Error("slides folder missing");
    expect(slides.files).toHaveLength(1);
    expect(slides.files[0]).toEqual({ file: slide, displayName: "slide-01.html" });
    expect(slides.files[0]?.file).toBe(slide);
    expect(slides.files[0]?.file.name).toBe("AI Workshop/slides/slide-01.html");
  });

  test("scopes projection and virtual IDs by project and explicit real parent", () => {
    const files = [
      file("p1-root", "images/root.png"),
      file("p1-folder", "images/folder.png", "real-parent"),
      file("p2-root", "images/other.png", null, "project-2"),
    ];

    const rootProjection = buildGeneratedFileTreeProjection({
      location: location(),
      folders: [],
      files,
    });
    const folderProjection = buildGeneratedFileTreeProjection({
      location: location({ realFolderId: "real-parent" }),
      folders: [folder("real-parent")],
      files,
    });
    const otherProjectProjection = buildGeneratedFileTreeProjection({
      location: location({ projectId: "project-2" }),
      folders: [],
      files,
    });

    const rootId = rootProjection.virtualFolders[0]?.id;
    const folderId = folderProjection.virtualFolders[0]?.id;
    const otherProjectId = otherProjectProjection.virtualFolders[0]?.id;
    if (!rootId || !folderId || !otherProjectId) throw new Error("scoped virtual folder missing");
    expect(new Set([rootId, folderId, otherProjectId]).size).toBe(3);
    expect(rootId).toBe(buildGeneratedVirtualFolderId(location(), ["images"]));
    expect(rootId).toContain("root");
    expect(folderId).toContain(encodeURIComponent("real-parent"));
    expect(buildGeneratedVirtualFolderId(location({ realFolderId: "root" }), ["images"])).not.toBe(rootId);
  });

  test("keeps exact case-sensitive paths distinct and suffixes every case-insensitive virtual collision", () => {
    const folders = [folder("real-images", null, "images")];
    const files = [
      file("direct-docs", "docs"),
      file("upper", "Images/upper.png"),
      file("lower", "images/lower.png"),
      file("docs-child", "Docs/nested.txt"),
    ];

    const projection = buildGeneratedFileTreeProjection({
      location: location(),
      folders,
      files,
    });

    expect(projection.realFolders).toEqual(folders);
    expect(projection.virtualFolders.map((item) => [item.sourceName, item.label])).toEqual([
      ["Docs", "Docs (generated)"],
      ["Images", "Images (generated)"],
      ["images", "images (generated)"],
    ]);
    expect(new Set(projection.virtualFolders.map((item) => item.id)).size).toBe(3);
  });

  test("only exposes real child folders at a non-virtual location", () => {
    const folders = [folder("real-child", null, "real"), folder("nested-real", "real-child", "nested")];
    const files = [file("leaf", "generated/path.txt")];

    const root = buildGeneratedFileTreeProjection({ location: location(), folders, files });
    const generated = buildGeneratedFileTreeProjection({
      location: location({ virtualPath: ["generated"] }),
      folders,
      files,
    });

    expect(root.realFolders.map((item) => item.id)).toEqual(["real-child"]);
    expect(generated.realFolders).toEqual([]);
    expect(generated.files.map((item) => item.displayName)).toEqual(["path.txt"]);
  });

  test("orders folders and files deterministically regardless of input order", () => {
    const folders = [folder("folder-b", null, "same"), folder("folder-a", null, "Alpha")];
    const files = [file("file-z", "same"), file("file-a", "alpha.txt"), file("virtual-b", "Zoo/b.txt")];

    const forward = buildGeneratedFileTreeProjection({
      location: location(),
      folders,
      files,
    });
    const reverse = buildGeneratedFileTreeProjection({
      location: location(),
      folders: [...folders].reverse(),
      files: [...files].reverse(),
    });

    const signature = (projection: typeof forward) =>
      projection.children.map((item) =>
        item.kind === "real_folder"
          ? `${item.kind}:${item.folder.name}:${item.folder.id}`
          : item.kind === "file"
            ? `${item.kind}:${item.displayName}:${item.file.id}`
            : `${item.kind}:${item.sourceName}:${item.id}`,
      );
    expect(signature(forward)).toEqual(signature(reverse));
    expect(signature(forward)).toEqual([
      "real_folder:Alpha:folder-a",
      `virtual_folder:Zoo:${buildGeneratedVirtualFolderId(location(), ["Zoo"])}`,
      "file:alpha.txt:file-a",
      "real_folder:same:folder-b",
      "file:same:file-z",
    ]);
  });

  test("builds project-bound real and virtual breadcrumbs", () => {
    const folders = [
      folder("root", null, "Root"),
      folder("child", "root", "Child"),
      folder("foreign", null, "Foreign", "project-2"),
    ];
    const current = location({ realFolderId: "child", virtualPath: ["AI Workshop", "slides"] });

    const crumbs = buildFilesBreadcrumbs(current, folders);

    expect(crumbs.map((crumb) => [crumb.kind, crumb.label])).toEqual([
      ["root", "Files"],
      ["real_folder", "Root"],
      ["real_folder", "Child"],
      ["virtual_folder", "AI Workshop"],
      ["virtual_folder", "slides"],
    ]);
    expect(crumbs.at(-1)?.location).toEqual(current);
    expect(crumbs.every((crumb) => crumb.location.projectId === "project-1")).toBe(true);
  });

  test("checks exact location existence and falls back to the nearest existing virtual ancestor", () => {
    const files = [file("hero", "AI Workshop/images/hero.png"), file("slide", "AI Workshop/slides/one.html")];
    const stale = location({ virtualPath: ["AI Workshop", "slides", "removed"] });

    expect(filesLocationExists(location({ virtualPath: ["AI Workshop", "slides"] }), [], files)).toBe(true);
    expect(filesLocationExists(location({ virtualPath: ["ai workshop", "slides"] }), [], files)).toBe(false);
    expect(filesLocationExists(location({ projectId: "project-2", virtualPath: ["AI Workshop"] }), [], files)).toBe(
      false,
    );
    expect(resolveFilesLocation(stale, [], files)).toEqual(location({ virtualPath: ["AI Workshop", "slides"] }));
  });

  test("falls back from a removed virtual tree to its containing real folder, then project root if needed", () => {
    const real = folder("real");
    const removedVirtual = location({ realFolderId: "real", virtualPath: ["removed", "nested"] });

    expect(resolveFilesLocation(removedVirtual, [real], [])).toEqual(location({ realFolderId: "real" }));
    expect(resolveFilesLocation(removedVirtual, [], [])).toEqual(location());
  });

  test("resolves exact durable and virtual folder targets inside the current project", () => {
    const folders = [folder("workshop", null, "AI Workshop"), folder("assets", "workshop", "Assets")];
    const files = [
      file("slide", "slides/slide-01.html", "workshop"),
      file("hero", "images/hero.png", "assets"),
      file("foreign", "Foreign/slides/foreign.html", null, "project-2"),
    ];

    expect(resolveFilesTargetLocation("AI Workshop/slides", "project-1", folders, files)).toEqual(
      location({ realFolderId: "workshop", virtualPath: ["slides"] }),
    );
    expect(resolveFilesTargetLocation("AI Workshop/Assets/images", "project-1", folders, files)).toEqual(
      location({ realFolderId: "assets", virtualPath: ["images"] }),
    );
    expect(resolveFilesTargetLocation("Foreign/slides", "project-1", folders, files)).toBeNull();
    expect(resolveFilesTargetLocation("Foreign/slides", "project-2", folders, files)).toEqual(
      location({ projectId: "project-2", virtualPath: ["Foreign", "slides"] }),
    );
  });

  test("fails closed for not-found, case mismatch, and case-insensitive collisions", () => {
    const folders = [
      folder("upper", null, "Workshop"),
      folder("lower", null, "workshop"),
      folder("safe", null, "Safe"),
      folder("real-images", "safe", "images"),
    ];
    const files = [
      file("virtual-images", "images/hero.png", "safe"),
      file("virtual-upper", "Slides/one.html"),
      file("virtual-lower", "slides/two.html"),
    ];

    expect(resolveFilesTargetLocation("missing", "project-1", folders, files)).toBeNull();
    expect(resolveFilesTargetLocation("SAFE", "project-1", folders, files)).toBeNull();
    expect(resolveFilesTargetLocation("Workshop", "project-1", folders, files)).toBeNull();
    expect(resolveFilesTargetLocation("Safe/images", "project-1", folders, files)).toBeNull();
    expect(resolveFilesTargetLocation("Slides", "project-1", folders, files)).toBeNull();
  });
});

describe("filesLocationPath", () => {
  const folders = [folder("brand", null, "Brand"), folder("logos", "brand", "Logos")];

  test("names the root as an empty path", () => {
    expect(filesLocationPath({ projectId: "project-1", realFolderId: null, virtualPath: [] }, folders)).toBe("");
  });

  test("joins real folders and generated sub-folders into one project path", () => {
    expect(
      filesLocationPath({ projectId: "project-1", realFolderId: "logos", virtualPath: ["exports", "png"] }, folders),
    ).toBe("Brand/Logos/exports/png");
  });

  test("round-trips through resolveFilesTargetLocation", () => {
    const location: FilesLocation = { projectId: "project-1", realFolderId: "logos", virtualPath: [] };
    const path = filesLocationPath(location, folders);
    expect(resolveFilesTargetLocation(path, "project-1", folders, [])).toEqual(location);
  });
});
