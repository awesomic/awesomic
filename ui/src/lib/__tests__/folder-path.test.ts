import { describe, expect, test } from "bun:test";
import type { ProjectFolder } from "@/api/folders";
import { buildFolderPathsById } from "../folder-path";

function folder(id: string, parentFolderId: string | null, name: string): ProjectFolder {
  return {
    id,
    projectId: "p",
    parentFolderId,
    name,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt: "2026-10-13T00:00:00.000Z",
    updatedAt: "2026-10-13T00:00:00.000Z",
    deletedAt: null,
  };
}

describe("buildFolderPathsById", () => {
  test("gives a folder at any depth its full path", () => {
    for (const depth of [68, 200]) {
      const folders = Array.from({ length: depth }, (_, index) =>
        folder(`f${index}`, index === 0 ? null : `f${index - 1}`, `d${index + 1}`),
      );
      const expected = Array.from({ length: depth }, (_, index) => `d${index + 1}`).join("/");
      expect(buildFolderPathsById(folders).get(`f${depth - 1}`)).toBe(expected);
    }
  });

  test("a chain far deeper than the call stack still resolves", () => {
    const depth = 100_000;
    const folders = Array.from({ length: depth }, (_, index) =>
      folder(`f${index}`, index === 0 ? null : `f${index - 1}`, "d"),
    );
    const paths = buildFolderPathsById(folders);
    expect(paths.size).toBe(depth);
    expect(paths.get(`f${depth - 1}`)).toBe(Array.from({ length: depth }, () => "d").join("/"));
  });

  test("siblings keep depth-first order", () => {
    const paths = buildFolderPathsById([
      folder("a", null, "a"),
      folder("b", null, "b"),
      folder("a1", "a", "a1"),
      folder("a2", "a", "a2"),
      folder("a1x", "a1", "x"),
    ]);
    expect([...paths]).toEqual([
      ["a", "a"],
      ["a1", "a/a1"],
      ["a1x", "a/a1/x"],
      ["a2", "a/a2"],
      ["b", "b"],
    ]);
  });

  test("a parent loop gets no path and does not hang the walk", () => {
    const paths = buildFolderPathsById([
      folder("root", null, "root"),
      folder("a", "c", "a"),
      folder("b", "a", "b"),
      folder("c", "b", "c"),
    ]);
    expect([...paths]).toEqual([["root", "root"]]);
  });
});
