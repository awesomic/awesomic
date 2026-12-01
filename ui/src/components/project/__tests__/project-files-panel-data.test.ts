import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "@/api/files";
import type { ProjectFolder } from "@/api/folders";
import { isCanonicalVideoComposition, orderProjectFilesForList } from "../project-files-panel-data";

function file(partial: Partial<ProjectFile>): ProjectFile {
  return { id: "f", name: "f", kind: "file", parentFolderId: null, externalUrl: null, ...partial } as ProjectFile;
}

function folder(partial: Partial<ProjectFolder>): ProjectFolder {
  return { id: "d", name: "d", parentFolderId: null, ...partial } as ProjectFolder;
}

describe("orderProjectFilesForList", () => {
  test("puts uploaded files before generated artifacts", () => {
    const ordered = orderProjectFilesForList([
      file({ id: "gen", kind: "generated_artifact" }),
      file({ id: "up", kind: "file" }),
    ]);
    expect(ordered.map((f) => f.id)).toEqual(["up", "gen"]);
  });

  test("returns an empty list when there are no files", () => {
    expect(orderProjectFilesForList([])).toEqual([]);
  });
});

test("Open timeline targets only the active canonical composition, not a namesake", () => {
  const composition = file({ name: "composition.json", uploadStatus: "active", metadata: {}, parentFolderId: "video" });
  const folders = [folder({ id: "video", name: "video" })];
  expect(isCanonicalVideoComposition(composition, folders)).toBe(true);
  expect(isCanonicalVideoComposition({ ...composition, parentFolderId: null }, folders)).toBe(false);
  expect(isCanonicalVideoComposition({ ...composition, deletedAt: "now" }, folders)).toBe(false);
  expect(isCanonicalVideoComposition({ ...composition, uploadStatus: "pending" }, folders)).toBe(false);
  expect(isCanonicalVideoComposition(null, folders)).toBe(false);
  expect(isCanonicalVideoComposition({ ...composition, metadata: { sourcePath: "video/composition.json" } }, [])).toBe(
    true,
  );
  expect(
    isCanonicalVideoComposition({ ...composition, metadata: { sourcePath: "video/composition.json" } }, [
      folder({ id: "video", name: "other" }),
    ]),
  ).toBe(false);
});
