import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import type { ProjectFolder } from "../../api/folders";

/**
 * Folders-store tests — Sprint 3 §1 (folder 3-dots menu). Covers the store
 * mutations wired by `FolderMenu`:
 *   • renameFolder — optimistic + rollback
 *   • moveFolder   — optimistic reparent + rollback
 *   • deleteFolder — optimistic removal + rollback
 *
 * Imports are relative per AGENTS.md § Conditional gotchas — the static graph here
 * pulls in toast-store via folders-store, and `bun test`'s `@/*` alias is
 * unreliable until the module is cached.
 */

// Stub the api module BEFORE importing the store — the store statically
// binds the api functions inside its closure.
const mocks = {
  createFolder: mock(async (_projectId: string, _input: unknown) => ({}) as ProjectFolder),
  updateFolder: mock(async (_folderId: string, _patch: unknown) => ({}) as ProjectFolder),
  deleteFolder: mock(async (_folderId: string) => undefined),
  listFolders: mock(async (_projectId: string) => [] as ProjectFolder[]),
};

mock.module("../../api/folders", () => ({
  createFolder: (...args: Parameters<typeof mocks.createFolder>) => mocks.createFolder(...args),
  updateFolder: (...args: Parameters<typeof mocks.updateFolder>) => mocks.updateFolder(...args),
  deleteFolder: (...args: Parameters<typeof mocks.deleteFolder>) => mocks.deleteFolder(...args),
  listFolders: (...args: Parameters<typeof mocks.listFolders>) => mocks.listFolders(...args),
  listChildFolders: (...args: Parameters<typeof mocks.listFolders>) => mocks.listFolders(...args),
  buildListFoldersPath: (projectId: string, parentFolderId?: string | null) =>
    parentFolderId
      ? `/projects/${projectId}/folders?${new URLSearchParams({ parent_folder_id: parentFolderId }).toString()}`
      : `/projects/${projectId}/folders`,
  buildCreateFolderRequest: (projectId: string, input: unknown) => ({
    path: `/projects/${projectId}/folders`,
    body: input as Record<string, unknown>,
  }),
}));

// Import after mocking so the store's closure picks up the stubs.
const { useFoldersStore } = await import("../folders-store");

function makeFolder(overrides: Partial<ProjectFolder> = {}): ProjectFolder {
  return {
    id: overrides.id ?? "f1",
    projectId: overrides.projectId ?? "p1",
    parentFolderId: overrides.parentFolderId ?? null,
    name: overrides.name ?? "Moodboard",
    description: overrides.description ?? null,
    sortOrder: overrides.sortOrder ?? 0,
    shareToken: overrides.shareToken ?? null,
    createdBy: overrides.createdBy ?? null,
    createdAt: overrides.createdAt ?? "2026-04-22T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-04-22T00:00:00Z",
    deletedAt: overrides.deletedAt ?? null,
  };
}

beforeEach(() => {
  useFoldersStore.setState({ byProject: {}, loadingByProject: {}, errorByProject: {} });
  mocks.createFolder.mockReset();
  mocks.updateFolder.mockReset();
  mocks.deleteFolder.mockReset();
  mocks.listFolders.mockReset();
});

afterEach(() => {
  useFoldersStore.setState({ byProject: {}, loadingByProject: {}, errorByProject: {} });
});

describe("renameFolder", () => {
  test("optimistic rename applies immediately + reconciles with server", async () => {
    const original = makeFolder({ id: "f1", name: "Moodboard" });
    const renamed = makeFolder({ id: "f1", name: "Brand board", updatedAt: "2026-04-22T01:00:00Z" });
    useFoldersStore.setState({ byProject: { p1: [original] } });
    mocks.updateFolder.mockImplementation(async () => renamed);

    const p = useFoldersStore.getState().renameFolder("p1", "f1", "Brand board");
    // Optimistic — cache updated BEFORE the await resolves.
    expect(useFoldersStore.getState().byProject.p1?.[0]?.name).toBe("Brand board");
    await p;
    // After resolve, the server row (with new updated_at) replaces the draft.
    expect(useFoldersStore.getState().byProject.p1?.[0]?.updatedAt).toBe("2026-04-22T01:00:00Z");
  });

  test("rolls back on api error", async () => {
    const original = makeFolder({ id: "f1", name: "Moodboard" });
    useFoldersStore.setState({ byProject: { p1: [original] } });
    mocks.updateFolder.mockImplementation(async () => {
      throw new Error("name too long");
    });

    await expect(useFoldersStore.getState().renameFolder("p1", "f1", "x".repeat(200))).rejects.toThrow("name too long");
    expect(useFoldersStore.getState().byProject.p1?.[0]?.name).toBe("Moodboard");
  });
});

describe("moveFolder", () => {
  test("optimistic parent swap + server reconcile", async () => {
    const child = makeFolder({ id: "f1", parentFolderId: null });
    const parent = makeFolder({ id: "f2", name: "Section" });
    useFoldersStore.setState({ byProject: { p1: [child, parent] } });
    mocks.updateFolder.mockImplementation(async () => ({ ...child, parentFolderId: "f2" }));

    await useFoldersStore.getState().moveFolder("p1", "f1", "f2");
    expect(useFoldersStore.getState().byProject.p1?.find((f) => f.id === "f1")?.parentFolderId).toBe("f2");
  });

  test("rolls back on api error", async () => {
    const child = makeFolder({ id: "f1", parentFolderId: null });
    useFoldersStore.setState({ byProject: { p1: [child] } });
    mocks.updateFolder.mockImplementation(async () => {
      throw new Error("parent not found");
    });

    await expect(useFoldersStore.getState().moveFolder("p1", "f1", "f999")).rejects.toThrow("parent not found");
    expect(useFoldersStore.getState().byProject.p1?.[0]?.parentFolderId).toBe(null);
  });
});

describe("deleteFolder", () => {
  test("optimistic removal + server confirm", async () => {
    const f = makeFolder({ id: "f1" });
    const g = makeFolder({ id: "f2", name: "Keep me" });
    useFoldersStore.setState({ byProject: { p1: [f, g] } });
    mocks.deleteFolder.mockImplementation(async () => undefined);

    const p = useFoldersStore.getState().deleteFolder("p1", "f1");
    expect(useFoldersStore.getState().byProject.p1?.map((x) => x.id)).toEqual(["f2"]);
    await p;
    expect(mocks.deleteFolder).toHaveBeenCalledTimes(1);
  });

  test("prunes descendant folders — matches backend recursive cascade", async () => {
    // Codex /review round-9 (2026-04-23): `routes/folders.ts::deleteFolder`
    // uses a recursive CTE to soft-delete the whole subtree, but the
    // client used to filter only the clicked id — leaving nested
    // folders visible locally while the server had dropped them.
    const root = makeFolder({ id: "root", parentFolderId: null });
    const child = makeFolder({ id: "child", parentFolderId: "root" });
    const grand = makeFolder({ id: "grand", parentFolderId: "child" });
    const sibling = makeFolder({ id: "sibling", parentFolderId: null });
    useFoldersStore.setState({ byProject: { p1: [root, child, grand, sibling] } });
    mocks.deleteFolder.mockImplementation(async () => undefined);

    await useFoldersStore.getState().deleteFolder("p1", "root");
    const remaining = useFoldersStore.getState().byProject.p1?.map((f) => f.id) ?? [];
    expect(remaining).toEqual(["sibling"]);
  });

  test("rolls back on server error", async () => {
    const f = makeFolder({ id: "f1" });
    useFoldersStore.setState({ byProject: { p1: [f] } });
    mocks.deleteFolder.mockImplementation(async () => {
      throw new Error("forbidden");
    });

    await expect(useFoldersStore.getState().deleteFolder("p1", "f1")).rejects.toThrow("forbidden");
    expect(useFoldersStore.getState().byProject.p1?.map((x) => x.id)).toEqual(["f1"]);
  });
});

describe("fetchFolders", () => {
  test("a stale slow response never overwrites a newer one (last call wins)", async () => {
    const oldFolders = [makeFolder({ id: "old", name: "resurrected" })];
    const newFolders = [makeFolder({ id: "new", name: "current" })];
    let resolveFirst: (folders: ProjectFolder[]) => void = () => {};
    mocks.listFolders
      .mockImplementationOnce(() => new Promise<ProjectFolder[]>((resolve) => (resolveFirst = resolve)))
      .mockImplementationOnce(async () => newFolders);

    const first = useFoldersStore.getState().fetchFolders("p1");
    const second = useFoldersStore.getState().fetchFolders("p1");
    await second;
    expect(useFoldersStore.getState().byProject.p1?.map((f) => f.id)).toEqual(["new"]);

    // The FIRST (older) request resolves last — it must be discarded.
    resolveFirst(oldFolders);
    await first;
    expect(useFoldersStore.getState().byProject.p1?.map((f) => f.id)).toEqual(["new"]);
    expect(useFoldersStore.getState().loadingByProject.p1).toBe(false);
  });

  test("a stale error does not clobber the newer successful state", async () => {
    const newFolders = [makeFolder({ id: "new" })];
    let rejectFirst: (err: Error) => void = () => {};
    mocks.listFolders
      .mockImplementationOnce(() => new Promise<ProjectFolder[]>((_resolve, reject) => (rejectFirst = reject)))
      .mockImplementationOnce(async () => newFolders);

    const first = useFoldersStore.getState().fetchFolders("p1");
    await useFoldersStore.getState().fetchFolders("p1");

    rejectFirst(new Error("stale network failure"));
    await first;
    expect(useFoldersStore.getState().byProject.p1?.map((f) => f.id)).toEqual(["new"]);
    expect(useFoldersStore.getState().errorByProject.p1).toBeNull();
  });
});
