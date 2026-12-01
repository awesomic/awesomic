import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";
import { treeChildSourceName } from "../generated-file-tree";
import {
  buildFolderTrail,
  buildProjectListTreeRows,
  buildProjectListVirtualFolderIds,
  canMoveFolder,
  canRenameProjectListFileName,
  estimateProjectListRowHeight,
  filesInFolder,
  foldersInFolder,
  isDescendantFolder,
  sortProjectFilesNewestFirst,
} from "../project-list-tree";

function folder(id: string, parentFolderId: string | null = null, name = id): ProjectFolder {
  return {
    id,
    projectId: "project-1",
    parentFolderId,
    name,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt: "2026-04-25T00:00:00Z",
    updatedAt: "2026-04-25T00:00:00Z",
    deletedAt: null,
  };
}

function file(id: string, parentFolderId: string | null = null, name = `${id}.txt`): ProjectFile {
  return {
    id,
    projectId: "project-1",
    parentFolderId,
    kind: "file",
    name,
    mimeType: "text/plain",
    sizeBytes: 10,
    storagePath: `teams/team-1/projects/project-1/files/${id}/v1.txt`,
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
    createdAt: "2026-04-25T00:00:00Z",
    updatedAt: "2026-04-25T00:00:00Z",
    deletedAt: null,
  };
}

/** Reverse name order, so a level that ignores the comparator is obvious. */
const byNameDescending = (
  left: Parameters<typeof treeChildSourceName>[0],
  right: Parameters<typeof treeChildSourceName>[0],
) => treeChildSourceName(right).localeCompare(treeChildSourceName(left));

describe("project-list-tree comparator threading", () => {
  test("a caller comparator orders the root level", () => {
    const rows = buildProjectListTreeRows(
      [folder("beta", null, "Beta")],
      [file("f1", null, "Alpha.txt"), file("f2", null, "Zulu.txt")],
      new Set(),
      [],
      undefined,
      byNameDescending,
    );
    expect(
      rows.map((row) => (row.kind === "file" ? row.displayName : row.kind === "folder" ? row.folder.name : row.kind)),
    ).toEqual(["Zulu.txt", "Beta", "Alpha.txt"]);
  });

  test("a caller comparator reaches the children of an expanded real folder", () => {
    const rows = buildProjectListTreeRows(
      [folder("box", null, "Box")],
      [file("f1", "box", "Alpha.txt"), file("f2", "box", "Zulu.txt")],
      new Set(["box"]),
      [],
      undefined,
      byNameDescending,
    );
    const children = rows
      .filter((row) => row.kind === "file")
      .map((row) => (row.kind === "file" ? row.displayName : ""));
    expect(children).toEqual(["Zulu.txt", "Alpha.txt"]);
  });

  test("a caller comparator reaches a projected virtual folder and its files", () => {
    // Slashes in a file name project synthetic folder levels; those levels are
    // materialized separately from the real-folder pass, so they need the same
    // comparator or a nested level silently falls back to name-ascending.
    const rows = buildProjectListTreeRows(
      [],
      [file("f1", null, "slides/Alpha.txt"), file("f2", null, "slides/Zulu.txt"), file("f3", null, "decks/Mike.txt")],
      new Set(),
      [],
      undefined,
      byNameDescending,
    );
    const virtualFolderNames = rows
      .filter((row) => row.kind === "virtual_folder")
      .map((row) => (row.kind === "virtual_folder" ? row.name : ""));
    expect(virtualFolderNames).toEqual(["slides", "decks"]);

    const virtualIds = buildProjectListVirtualFolderIds([
      file("f1", null, "slides/Alpha.txt"),
      file("f2", null, "slides/Zulu.txt"),
    ]);
    const expanded = buildProjectListTreeRows(
      [],
      [file("f1", null, "slides/Alpha.txt"), file("f2", null, "slides/Zulu.txt")],
      virtualIds,
      [],
      undefined,
      byNameDescending,
    );
    const nested = expanded
      .filter((row) => row.kind === "file")
      .map((row) => (row.kind === "file" ? row.displayName : ""));
    expect(nested).toEqual(["Zulu.txt", "Alpha.txt"]);
  });

  test("omitting the comparator keeps the historical name-ascending order", () => {
    const rows = buildProjectListTreeRows(
      [folder("beta", null, "Beta")],
      [file("f1", null, "Alpha.txt"), file("f2", null, "Zulu.txt")],
      new Set(),
    );
    expect(
      rows.map((row) => (row.kind === "file" ? row.displayName : row.kind === "folder" ? row.folder.name : row.kind)),
    ).toEqual(["Alpha.txt", "Beta", "Zulu.txt"]);
  });
});

describe("project-list-tree", () => {
  test("sortProjectFilesNewestFirst puts newest generation rows first", () => {
    const oldRun = file("old-run");
    const newRun = {
      ...file("new-run"),
      updatedAt: "2026-04-25T03:00:00Z",
    };

    expect(sortProjectFilesNewestFirst([oldRun, newRun]).map((item) => item.id)).toEqual(["new-run", "old-run"]);
  });

  test("buildFolderTrail returns the root-to-current breadcrumb", () => {
    const folders = [folder("root", null, "Root"), folder("child", "root", "Child"), folder("grand", "child", "Grand")];

    expect(buildFolderTrail(folders, "grand").map((item) => item.name)).toEqual(["Root", "Child", "Grand"]);
  });

  test("folder views only expose direct children of the current storage parent", () => {
    const folders = [folder("folder-5"), folder("nested", "folder-5"), folder("root-sibling")];
    const files = [
      file("root-file"),
      file("video", "folder-5"),
      file("link", "folder-5"),
      file("nested-file", "nested"),
    ];

    expect(foldersInFolder(folders, null).map((item) => item.id)).toEqual(["folder-5", "root-sibling"]);
    expect(filesInFolder(files, null).map((item) => item.id)).toEqual(["root-file"]);
    expect(foldersInFolder(folders, "folder-5").map((item) => item.id)).toEqual(["nested"]);
    expect(filesInFolder(files, "folder-5").map((item) => item.id)).toEqual(["video", "link"]);
  });

  test("tree rows keep nested storage children hidden until their folder is expanded", () => {
    const folders = [folder("folder-5"), folder("nested", "folder-5"), folder("root-sibling")];
    const files = [file("root-file"), file("video", "folder-5"), file("nested-file", "nested")];
    const pending = [
      {
        id: "task-running",
        title: null,
        brief: "Design in progress",
        status: "running",
        updatedAt: "2026-04-25T04:00:00Z",
      },
    ];

    const collapsed = buildProjectListTreeRows(folders, files, new Set(), pending);
    expect(
      collapsed.map((row) =>
        row.kind === "folder"
          ? row.folder.id
          : row.kind === "file"
            ? row.file.id
            : row.kind === "pending_generation"
              ? row.generation.id
              : "empty",
      ),
    ).toEqual(["task-running", "folder-5", "root-file", "root-sibling"]);
    expect(collapsed.find((row) => row.kind === "pending_generation")?.depth).toBe(0);

    const expanded = buildProjectListTreeRows(folders, files, new Set(["folder-5"]));
    expect(
      expanded.map((row) => (row.kind === "folder" ? row.folder.id : row.kind === "file" ? row.file.id : "empty")),
    ).toEqual(["folder-5", "nested", "video", "root-file", "root-sibling"]);
    expect(expanded.find((row) => row.kind === "file" && row.file.id === "video")?.depth).toBe(1);
  });

  test("slash-delimited file names render as expandable virtual folders", () => {
    const files = [
      file("hero", null, "images/hero.png"),
      file("logo", null, "images/brand/logo.svg"),
      file("readme", null, "README.md"),
    ];

    const collapsed = buildProjectListTreeRows([], files, new Set());
    const imagesFolder = collapsed.find((row) => row.kind === "virtual_folder" && row.name === "images");

    expect(imagesFolder).toMatchObject({ depth: 0, expanded: false, hasChildren: true });
    expect(collapsed.filter((row) => row.kind === "file").map((row) => row.displayName)).toEqual(["README.md"]);

    if (!imagesFolder || imagesFolder.kind !== "virtual_folder") throw new Error("images virtual folder missing");
    const imagesExpanded = buildProjectListTreeRows([], files, new Set([imagesFolder.id]));
    const brandFolder = imagesExpanded.find((row) => row.kind === "virtual_folder" && row.name === "brand");
    const heroRow = imagesExpanded.find((row) => row.kind === "file" && row.file.id === "hero");

    expect(brandFolder).toMatchObject({ depth: 1, expanded: false, hasChildren: true });
    expect(heroRow).toMatchObject({ depth: 1, displayName: "hero.png" });
    expect(heroRow?.file.name).toBe("images/hero.png");

    if (!brandFolder || brandFolder.kind !== "virtual_folder") throw new Error("brand virtual folder missing");
    const allExpanded = buildProjectListTreeRows([], files, new Set([imagesFolder.id, brandFolder.id]));
    expect(allExpanded.find((row) => row.kind === "file" && row.file.id === "logo")).toMatchObject({
      depth: 2,
      displayName: "logo.svg",
    });
  });

  test("a virtual location renders only direct children with original file records", () => {
    const files = [
      file("slide", null, "AI Workshop/slides/slide-01.html"),
      file("cover", null, "AI Workshop/cover.png"),
      file("other", null, "Other/readme.md"),
    ];

    const rows = buildProjectListTreeRows([], files, new Set(), [], {
      projectId: "project-1",
      realFolderId: null,
      virtualPath: ["AI Workshop"],
    });

    expect(
      rows.map((row) =>
        row.kind === "virtual_folder"
          ? `folder:${row.name}`
          : row.kind === "file"
            ? `file:${row.displayName}`
            : row.kind,
      ),
    ).toEqual(["file:cover.png", "folder:slides"]);
    const cover = rows.find((row) => row.kind === "file");
    expect(cover?.file).toBe(files[1]);
    expect(cover?.file.name).toBe("AI Workshop/cover.png");
    const slides = rows.find((row) => row.kind === "virtual_folder");
    expect(slides?.location.virtualPath).toEqual(["AI Workshop", "slides"]);
  });

  test("virtual folder ids stay scoped to the real parent folder", () => {
    const folders = [folder("one"), folder("two")];
    const files = [file("one-logo", "one", "images/logo.svg"), file("two-logo", "two", "images/logo.svg")];

    const rows = buildProjectListTreeRows(folders, files, new Set(["one", "two"]));
    const imagesFolders = rows.filter((row) => row.kind === "virtual_folder" && row.name === "images");

    expect(imagesFolders).toHaveLength(2);
    expect(new Set(imagesFolders.map((row) => row.id)).size).toBe(2);
    expect(imagesFolders.map((row) => row.depth)).toEqual([1, 1]);
    expect(
      buildProjectListTreeRows(folders, files, new Set(["one", "two"]))
        .filter((row) => row.kind === "virtual_folder")
        .map((row) => row.id),
    ).toEqual(imagesFolders.map((row) => row.id));
  });

  test("virtual folder ids remain discoverable while their real parent is collapsed", () => {
    const files = [file("logo", "real-parent", "images/brand/logo.svg")];
    const virtualFolderIds = buildProjectListVirtualFolderIds(files);
    const expandedRows = buildProjectListTreeRows(
      [folder("real-parent")],
      files,
      new Set(["real-parent", ...virtualFolderIds]),
    );
    const renderedVirtualIds = expandedRows.filter((row) => row.kind === "virtual_folder").map((row) => row.id);

    expect(buildProjectListTreeRows([folder("real-parent")], files, new Set())).toHaveLength(1);
    expect([...virtualFolderIds]).toEqual(renderedVirtualIds);
  });

  test("real folders stay first and disambiguate a colliding virtual folder", () => {
    const folders = [folder("real-images", null, "images"), folder("real-docs", null, "docs")];
    const files = [file("generated", null, "images/generated.png"), file("readme", null, "README.md")];

    const rows = buildProjectListTreeRows(folders, files, new Set());

    expect(
      rows.map((row) =>
        row.kind === "folder"
          ? `folder:${row.folder.name}`
          : row.kind === "virtual_folder"
            ? `virtual:${row.name}`
            : row.kind === "file"
              ? `file:${row.displayName}`
              : row.kind,
      ),
    ).toEqual(["file:README.md", "folder:docs", "folder:images", "virtual:images (generated)"]);
  });

  test("malformed slash paths fall back to ordinary file rows", () => {
    const malformed = [
      file("empty-segment", null, "images//broken.png"),
      file("leading-segment", null, "/absolute.txt"),
      file("parent-segment", null, "../secret.txt"),
      file("current-segment", null, "./local.txt"),
      file("trailing-segment", null, "images/"),
      file("backslash", null, "images\\secret.txt"),
      file("encoded-slash", null, "images%2Fsecret/file.txt"),
    ];

    const rows = buildProjectListTreeRows([], malformed, new Set());

    expect(rows.map((row) => row.kind)).toEqual(["file", "file", "file", "file", "file", "file", "file"]);
    expect(rows.filter((row) => row.kind === "file").map((row) => row.displayName)).toEqual([
      "../secret.txt",
      "./local.txt",
      "/absolute.txt",
      "images%2Fsecret/file.txt",
      "images/",
      "images//broken.png",
      "images\\secret.txt",
    ]);
  });

  test("rename is disabled when the backend would strip a path separator", () => {
    expect(canRenameProjectListFileName("images/hero.png")).toBe(false);
    expect(canRenameProjectListFileName("images\\hero.png")).toBe(false);
    expect(canRenameProjectListFileName("README.md")).toBe(true);
  });

  test("expanded empty folders render an explicit empty row", () => {
    const rows = buildProjectListTreeRows([folder("empty-folder")], [], new Set(["empty-folder"]));

    expect(rows.map((row) => row.kind)).toEqual(["folder", "empty"]);
    expect(rows[1]?.depth).toBe(1);
  });

  test("isDescendantFolder detects nested targets for drag guards", () => {
    const folders = [folder("root"), folder("child", "root"), folder("grand", "child")];

    expect(isDescendantFolder(folders, "grand", "root")).toBe(true);
    expect(isDescendantFolder(folders, "child", "grand")).toBe(false);
  });

  test("canMoveFolder rejects self, same-parent, and descendant drops", () => {
    const folders = [folder("root"), folder("child", "root"), folder("grand", "child"), folder("other")];

    expect(canMoveFolder(folders, "root", "root")).toBe(false);
    expect(canMoveFolder(folders, "child", "root")).toBe(false);
    expect(canMoveFolder(folders, "root", "grand")).toBe(false);
    expect(canMoveFolder(folders, "child", "other")).toBe(true);
  });

  test("every row kind uses the same compact row height", () => {
    const generated = { ...file("generated"), kind: "generated_artifact" as const, name: "generated.html" };
    const pendingRow = {
      kind: "pending_generation" as const,
      generation: {
        id: "task-running",
        title: "Running",
        brief: "Running",
        status: "running",
        updatedAt: "2026-04-25T04:00:00Z",
      },
      depth: 0,
    };
    const generatedRow = { kind: "file" as const, file: generated, displayName: generated.name, depth: 0 };
    const folderRow = { kind: "folder" as const, folder: folder("f"), depth: 0, expanded: false, hasChildren: false };

    const height = estimateProjectListRowHeight(folderRow);
    expect(estimateProjectListRowHeight(pendingRow)).toBe(height);
    expect(estimateProjectListRowHeight(generatedRow)).toBe(height);
  });
});
