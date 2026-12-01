import { afterEach, describe, expect, mock, test } from "bun:test";
import { listFiles, type ProjectFile } from "../../api/files";
import { mergeOpenFolderFiles, openFolderListParams } from "../use-open-folder-files";

function file(id: string): ProjectFile {
  return { id, projectId: "project-a", name: `${id}.txt` } as ProjectFile;
}

// User job: open one folder in a big project while the rest is still loading.
describe("openFolderListParams", () => {
  test("a real folder asks for that folder only", () => {
    expect(openFolderListParams("project-a", { projectId: "project-a", realFolderId: "f1", virtualPath: [] })).toEqual({
      projectId: "project-a",
      folderId: "f1",
    });
  });

  test("a path-named folder at the root asks for the root files under that path", () => {
    expect(
      openFolderListParams("project-a", { projectId: "project-a", realFolderId: null, virtualPath: ["a", "b"] }),
    ).toEqual({ projectId: "project-a", rootOnly: true, pathPrefix: "a/b" });
  });

  test("the project root and a location from another project ask for nothing extra", () => {
    expect(openFolderListParams("project-a", { projectId: "project-a", realFolderId: null, virtualPath: [] })).toBe(
      null,
    );
    expect(openFolderListParams("project-a", { projectId: "project-b", realFolderId: "f1", virtualPath: [] })).toBe(
      null,
    );
    expect(openFolderListParams(null, null)).toBe(null);
  });
});

describe("mergeOpenFolderFiles", () => {
  test("adds the open folder's files the catalog has not reached, once each", () => {
    const catalog = [file("1"), file("2")];
    const merged = mergeOpenFolderFiles(catalog, [file("2"), file("3")]);
    expect(merged.map((entry) => entry.id)).toEqual(["1", "2", "3"]);
  });

  test("keeps the catalog array itself when nothing is new, so views do not re-render", () => {
    const catalog = [file("1")];
    expect(mergeOpenFolderFiles(catalog, [])).toBe(catalog);
    expect(mergeOpenFolderFiles(catalog, [file("1")])).toBe(catalog);
  });
});

describe("listFiles folder scope on the wire", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("sends folder_id=root and path_prefix for a path-named folder at the root", async () => {
    // `request` reads the auth token from localStorage; Bun's test env has none.
    (globalThis as unknown as { localStorage: Pick<Storage, "getItem"> }).localStorage ??= { getItem: () => null };
    const urls: string[] = [];
    globalThis.fetch = mock(async (url: string) => {
      urls.push(url);
      return Response.json({ files: [], next_cursor: null });
    }) as unknown as typeof fetch;

    await listFiles({ projectId: "project-a", rootOnly: true, pathPrefix: "agent-context/a b" });

    const query = new URL(urls[0] ?? "", "http://local").searchParams;
    expect(query.get("folder_id")).toBe("root");
    expect(query.get("path_prefix")).toBe("agent-context/a b");
  });
});
