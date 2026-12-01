import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ProjectFile } from "../../api/files";
import type { ProjectFolder } from "../../api/folders";

const listChildFolders = mock(async (_projectId: string, _parentId: string | null): Promise<ProjectFolder[]> => []);
const listFiles = mock(
  async (_params: unknown): Promise<{ files: ProjectFile[]; nextCursor: string | null }> => ({
    files: [],
    nextCursor: null,
  }),
);
// The one-row folder check (`limit: 1`) is answered separately so each test
// states whether the path is a virtual folder.
const folderProbe = mock(
  async (_params: unknown): Promise<{ files: ProjectFile[]; nextCursor: string | null }> => ({
    files: [],
    nextCursor: null,
  }),
);

// `mock.module` is process-global with no undo: spread the real modules and
// answer from the mocks only while this file runs, so later files in the same
// process keep the real API wrappers.
// Snapshot: bun rebinds the live namespace once the module is mocked.
const realFolders = { ...(await import("../../api/folders")) };
const realFiles = { ...(await import("../../api/files")) };
let mocksActive = false;
beforeAll(() => {
  mocksActive = true;
});
afterAll(() => {
  mocksActive = false;
});
mock.module(new URL("../../api/folders.ts", import.meta.url).pathname, () => ({
  ...realFolders,
  listChildFolders: (...args: Parameters<typeof realFolders.listChildFolders>) =>
    mocksActive ? listChildFolders(...args) : realFolders.listChildFolders(...args),
}));
mock.module(new URL("../../api/files.ts", import.meta.url).pathname, () => ({
  ...realFiles,
  listFiles: (...args: Parameters<typeof realFiles.listFiles>) =>
    mocksActive ? (args[0].limit === 1 ? folderProbe(args[0]) : listFiles(args[0])) : realFiles.listFiles(...args),
}));

import { clearProjectPathCache, peekProjectPath, resolveProjectPath } from "../project-path-resolver";

const folder = (id: string, name: string, parentFolderId: string | null): ProjectFolder => ({
  id,
  projectId: "p1",
  parentFolderId,
  name,
  description: null,
  sortOrder: 0,
  shareToken: null,
  createdBy: null,
  createdAt: "now",
  updatedAt: "now",
  deletedAt: null,
});

const file = (id: string, name: string, parentFolderId: string | null): ProjectFile => ({
  id,
  projectId: "p1",
  parentFolderId,
  kind: "file",
  name,
  mimeType: "text/plain",
  sizeBytes: 1,
  storagePath: null,
  externalUrl: null,
  purpose: null,
  labels: [],
  metadata: {},
  uploadStatus: "active",
  currentVersionId: null,
  sourceRunId: null,
  uploadedBy: null,
  uploadedByName: null,
  uploadedByEmail: null,
  createdAt: "now",
  updatedAt: "now",
  deletedAt: null,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

beforeEach(() => {
  clearProjectPathCache("p1");
  listChildFolders.mockReset();
  listFiles.mockReset();
  folderProbe.mockReset();
  folderProbe.mockResolvedValue({ files: [], nextCursor: null });
  listChildFolders.mockResolvedValue([]);
  listFiles.mockResolvedValue({ files: [], nextCursor: null });
});

describe("resolveProjectPath", () => {
  test("returns a real folder without listing files", async () => {
    listChildFolders.mockResolvedValue([folder("docs", "docs", null)]);
    expect(await resolveProjectPath("p1", "docs")).toEqual({
      kind: "folder",
      location: { projectId: "p1", realFolderId: "docs", virtualPath: [] },
    });
    expect(listChildFolders).toHaveBeenCalledTimes(1);
    expect(listFiles).toHaveBeenCalledTimes(0);
  });

  test("walks real folders and resolves their file with one final file request", async () => {
    listChildFolders.mockImplementation(async (_projectId, parentId) => {
      if (parentId === null) return [folder("docs", "docs", null)];
      if (parentId === "docs") return [folder("specs", "specs", "docs")];
      return [];
    });
    listFiles.mockResolvedValue({ files: [file("a", "a.md", "specs")], nextCursor: null });

    expect(await resolveProjectPath("p1", "docs/specs/a.md")).toEqual({
      kind: "file",
      file: file("a", "a.md", "specs"),
      location: { projectId: "p1", realFolderId: "specs", virtualPath: [] },
    });
    expect(listChildFolders).toHaveBeenCalledTimes(3);
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  test("resolves virtual files and folders inside the deepest real folder", async () => {
    listChildFolders.mockImplementation(async (_projectId, parentId) =>
      parentId === null ? [folder("site", "site", null)] : [],
    );
    listFiles.mockResolvedValue({ files: [file("index", "pages/index.html", "site")], nextCursor: null });

    expect(await resolveProjectPath("p1", "site/pages/index.html")).toMatchObject({
      kind: "file",
      location: { projectId: "p1", realFolderId: "site", virtualPath: ["pages"] },
    });
    expect(listFiles).toHaveBeenCalledWith({
      projectId: "p1",
      folderId: "site",
      pathPrefix: "pages",
      q: "pages/index.html",
      limit: 1000,
    });
    clearProjectPathCache("p1");
    folderProbe.mockResolvedValue({ files: [file("index", "pages/index.html", "site")], nextCursor: null });
    expect(await resolveProjectPath("p1", "site/pages")).toEqual({
      kind: "folder",
      location: { projectId: "p1", realFolderId: "site", virtualPath: ["pages"] },
    });
  });

  test("re-requests the same path so settled answers cannot become stale", async () => {
    listFiles.mockResolvedValue({ files: [file("readme", "README.md", null)], nextCursor: null });
    expect(await resolveProjectPath("p1", "README.md")).toMatchObject({ kind: "file" });
    listFiles.mockResolvedValue({ files: [], nextCursor: null });
    expect(await resolveProjectPath("p1", "README.md")).toEqual({ kind: "missing" });

    expect(listChildFolders).toHaveBeenCalledTimes(2);
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(listFiles).toHaveBeenCalledWith({ projectId: "p1", rootOnly: true, q: "README.md", limit: 1000 });
  });

  test("shares one fresh walk between concurrent resolves", async () => {
    const folders = deferred<ProjectFolder[]>();
    listChildFolders.mockImplementation(() => folders.promise);

    const first = resolveProjectPath("p1", "README.md");
    const second = resolveProjectPath("p1", "README.md");
    expect(listChildFolders).toHaveBeenCalledTimes(1);

    folders.resolve([]);
    await expect(Promise.all([first, second])).resolves.toEqual([{ kind: "missing" }, { kind: "missing" }]);
    expect(listFiles).toHaveBeenCalledTimes(1);
  });

  test("keeps the last settled result as a peek hint until cleared", async () => {
    listFiles.mockResolvedValue({ files: [file("readme", "README.md", null)], nextCursor: null });
    const target = await resolveProjectPath("p1", "README.md");
    expect(peekProjectPath("p1", "README.md")).toEqual(target);

    listFiles.mockResolvedValue({ files: [], nextCursor: null });
    const missing = await resolveProjectPath("p1", "README.md");
    expect(peekProjectPath("p1", "README.md")).toEqual(missing);

    clearProjectPathCache("p1");
    expect(peekProjectPath("p1", "README.md")).toBeUndefined();
  });

  test("treats duplicate exact file names as missing", async () => {
    listFiles.mockResolvedValue({
      files: [file("first", "README.md", null), file("second", "README.md", null)],
      nextCursor: null,
    });

    expect(await resolveProjectPath("p1", "README.md")).toEqual({ kind: "missing" });
  });

  test("rejects invalid path segments without requests", async () => {
    for (const path of ["", ".", "docs/../secret", "docs\\secret"]) {
      expect(await resolveProjectPath("p1", path)).toEqual({ kind: "missing" });
    }
    expect(listChildFolders).toHaveBeenCalledTimes(0);
    expect(listFiles).toHaveBeenCalledTimes(0);
  });

  test("follows every page before calling a path missing", async () => {
    listFiles
      .mockResolvedValueOnce({ files: [file("newer", "notes/README.md.bak", null)], nextCursor: "c1" })
      .mockResolvedValueOnce({ files: [file("older", "notes/README.md", null)], nextCursor: null });

    expect(await resolveProjectPath("p1", "notes/README.md")).toMatchObject({ kind: "file", file: { id: "older" } });
    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(listFiles.mock.calls[1]?.[0]).toMatchObject({ cursor: "c1", q: "notes/README.md" });
  });

  test("answers a virtual folder with many children from one row", async () => {
    listChildFolders.mockImplementation(async (_projectId, parentId) =>
      parentId === null ? [folder("site", "site", null)] : [],
    );
    // 20,000 path-named rows sit under site/pages; the folder check needs only one of them.
    folderProbe.mockResolvedValue({ files: [file("p0", "pages/0.html", "site")], nextCursor: "more" });

    expect(await resolveProjectPath("p1", "site/pages")).toEqual({
      kind: "folder",
      location: { projectId: "p1", realFolderId: "site", virtualPath: ["pages"] },
    });
    expect(folderProbe).toHaveBeenCalledTimes(1);
    expect(folderProbe).toHaveBeenCalledWith({ projectId: "p1", folderId: "site", pathPrefix: "pages", limit: 1 });
    expect(listFiles).toHaveBeenCalledTimes(0);
  });

  test("reports missing after the page cap instead of paging on", async () => {
    let page = 0;
    listFiles.mockImplementation(async () => {
      page += 1;
      return { files: [file(`near-${page}`, `notes/README.md.${page}`, null)], nextCursor: `c${page}` };
    });

    expect(await resolveProjectPath("p1", "notes/README.md")).toEqual({ kind: "missing" });
    expect(listFiles).toHaveBeenCalledTimes(3);
  });

  test("asks the server again on the next tap after a miss", async () => {
    expect(await resolveProjectPath("p1", "README.md")).toEqual({ kind: "missing" });
    listFiles.mockResolvedValue({ files: [file("readme", "README.md", null)], nextCursor: null });
    expect(await resolveProjectPath("p1", "README.md")).toMatchObject({ kind: "file", file: { id: "readme" } });
  });
});
