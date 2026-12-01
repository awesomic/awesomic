import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";
import type { GeneratedFileTreeChild } from "../generated-file-tree";
import { buildProjectFilesComparator, compareByNameAscending } from "../project-files-comparator";

function fileChild(
  name: string,
  { size = 10, mime = "text/plain", createdAt = "2026-01-01T00:00:00Z" } = {},
): GeneratedFileTreeChild {
  const file = {
    id: `file-${name}`,
    projectId: "p",
    parentFolderId: null,
    kind: "file",
    name,
    mimeType: mime,
    sizeBytes: size,
    storagePath: `s/${name}`,
    externalUrl: null,
    purpose: null,
    labels: [],
    metadata: {},
    uploadStatus: "active",
    currentVersionId: "v1",
    sourceRunId: null,
    uploadedBy: null,
    uploadedByName: null,
    uploadedByEmail: null,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
  } as unknown as ProjectFile;
  return { kind: "file", file, displayName: name };
}

function folderChild(name: string, createdAt = "2026-01-01T00:00:00Z"): GeneratedFileTreeChild {
  const folder = {
    id: `folder-${name}`,
    projectId: "p",
    parentFolderId: null,
    name,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
  } as unknown as ProjectFolder;
  return { kind: "real_folder", folder, label: name };
}

const order = (children: GeneratedFileTreeChild[], column: "name" | "kind" | "size" | "date", dir: "asc" | "desc") =>
  [...children]
    .sort(buildProjectFilesComparator(column, dir))
    .map((c) => (c.kind === "file" ? c.displayName : c.label));

describe("buildProjectFilesComparator", () => {
  const mixed = [
    fileChild("Alpha.md", { size: 4000, mime: "text/markdown", createdAt: "2026-01-02T00:00:00Z" }),
    folderChild("Zulu", "2026-01-09T00:00:00Z"),
    fileChild("Bravo.html", { size: 2000, mime: "text/html", createdAt: "2026-01-01T00:00:00Z" }),
    folderChild("Alfa", "2026-01-08T00:00:00Z"),
  ];

  test("folders lead in every column and both directions — the grid groups them too", () => {
    for (const column of ["name", "kind", "size", "date"] as const) {
      for (const dir of ["asc", "desc"] as const) {
        const result = order(mixed, column, dir);
        expect(result.slice(0, 2).sort()).toEqual(["Alfa", "Zulu"]);
      }
    }
  });

  test("name orders each group and flips", () => {
    expect(order(mixed, "name", "asc")).toEqual(["Alfa", "Zulu", "Alpha.md", "Bravo.html"]);
    expect(order(mixed, "name", "desc")).toEqual(["Zulu", "Alfa", "Bravo.html", "Alpha.md"]);
  });

  test("size orders files and leaves the sizeless folders on their name", () => {
    expect(order(mixed, "size", "desc")).toEqual(["Zulu", "Alfa", "Alpha.md", "Bravo.html"]);
    expect(order(mixed, "size", "asc")).toEqual(["Alfa", "Zulu", "Bravo.html", "Alpha.md"]);
  });

  test("date reads createdAt for both files and real folders", () => {
    expect(order(mixed, "date", "desc")).toEqual(["Zulu", "Alfa", "Alpha.md", "Bravo.html"]);
    expect(order(mixed, "date", "asc")).toEqual(["Alfa", "Zulu", "Bravo.html", "Alpha.md"]);
  });

  test("a virtual folder has no timestamp, so it falls back to its name", () => {
    const virtual = {
      kind: "virtual_folder" as const,
      id: "generated-folder:slides",
      sourceName: "slides",
      label: "slides",
      path: ["slides"],
      location: { projectId: "p", realFolderId: null, virtualPath: ["slides"] },
      children: [],
      virtualFolders: [],
      files: [],
    };
    const result = order([virtual, folderChild("Alfa", "2026-01-08T00:00:00Z")], "date", "asc");
    expect(result).toEqual(["slides", "Alfa"]);
  });

  test("the comparator is a total order — no pair ever compares equal", () => {
    for (const column of ["name", "kind", "size", "date"] as const) {
      const compare = buildProjectFilesComparator(column, "asc");
      for (const left of mixed) {
        for (const right of mixed) {
          if (left === right) continue;
          expect(compare(left, right)).not.toBe(0);
        }
      }
    }
  });
});

describe("compareByNameAscending", () => {
  test("a destination picker stays alphabetical whatever the view is sorted by", () => {
    const folders = [
      { id: "b", name: "Zulu" },
      { id: "a", name: "Alfa" },
    ];
    expect([...folders].sort(compareByNameAscending).map((f) => f.name)).toEqual(["Alfa", "Zulu"]);
  });
});
