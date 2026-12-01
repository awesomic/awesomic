import { afterAll, describe, expect, it, mock } from "bun:test";
import type { ProjectFile } from "@/api/files";
import type { CreateFolderInput, ProjectFolder } from "@/api/folders";

const copyCalls: Array<{ fileId: string; target: string | null }> = [];
// bun's mock.module is process-global and leaks into later test files. Mock the
// FULL upload-file surface (not just copyFileToFolder) so a downstream file that
// imports uploadFileToProject doesn't hit "export not found" (AGENTS.md § Conditional gotchas).
// Spread the real module: a stub that enumerates exports hands every later
// file in this process a namespace missing whatever it did not list.
// And the stubs only act while this file runs: once it is done they hand every
// call back to the real module, so upload-file.test.ts later in the same
// process exercises the real uploader, not "not used in this test".
const realUploadFile = await import("../upload-file");
// Taken as values before the mock: the namespace itself is a live binding that the
// mock rewires, so delegating through it would call the stub again.
const { copyFileToFolder: realCopyFileToFolder, uploadFileToProject: realUploadFileToProject } = realUploadFile;
let stubbing = true;
afterAll(() => {
  stubbing = false;
});
mock.module("@/lib/upload-file", () => ({
  ...realUploadFile,
  copyFileToFolder: (projectId: string, file: ProjectFile, target: string | null) => {
    if (!stubbing) return realCopyFileToFolder(projectId, file, target);
    copyCalls.push({ fileId: file.id, target });
    return Promise.resolve({ ...file, id: `copy-${file.id}` });
  },
  uploadFileToProject: (...args: Parameters<typeof realUploadFileToProject>) =>
    stubbing ? Promise.reject(new Error("not used in this test")) : realUploadFileToProject(...args),
}));

// Dynamic import so the mock above is registered before duplicate-folder.ts
// (and its `@/lib/upload-file` import) is evaluated.
const { copyFolderTree, duplicateFolderInPlace } = await import("../duplicate-folder");

function folder(id: string, parentFolderId: string | null, name = id): ProjectFolder {
  return { id, parentFolderId, name } as ProjectFolder;
}
function file(id: string, parentFolderId: string | null, storagePath: string | null): ProjectFile {
  return { id, parentFolderId, storagePath, name: `${id}.png` } as ProjectFile;
}

function makeCtx(folders: ProjectFolder[], files: ProjectFile[]) {
  const created: Array<{ name: string; parentFolderId: string | null }> = [];
  let seq = 0;
  const createFolder = (_projectId: string, input: CreateFolderInput): Promise<ProjectFolder> => {
    seq += 1;
    const parentFolderId = input.parentFolderId ?? null;
    created.push({ name: input.name, parentFolderId });
    return Promise.resolve(folder(`new-${seq}`, parentFolderId, input.name));
  };
  return { ctx: { projectId: "p1", folders, files, createFolder }, created };
}

describe("copyFolderTree", () => {
  it("deep-copies the subtree: folders recreated, only files with bytes copied", async () => {
    copyCalls.length = 0;
    const folders = [folder("A", null), folder("B", "A")];
    const files = [file("f1", "A", "s/f1"), file("f2", "B", "s/f2"), file("f3", "A", null)];
    const { ctx, created } = makeCtx(folders, files);

    const top = await duplicateFolderInPlace("A", ctx);

    // Top renamed "(Copy)" at the same parent (root); child keeps its name.
    expect(created).toEqual([
      { name: "A (Copy)", parentFolderId: null },
      { name: "B", parentFolderId: "new-1" },
    ]);
    expect(top.name).toBe("A (Copy)");
    // f3 has no storagePath → skipped; f1/f2 copied into the new folders.
    expect(copyCalls).toEqual([
      { fileId: "f1", target: "new-1" },
      { fileId: "f2", target: "new-2" },
    ]);
  });

  it("rejects when a folder creation fails mid-copy", async () => {
    copyCalls.length = 0;
    const folders = [folder("A", null), folder("B", "A")];
    let calls = 0;
    const ctx = {
      projectId: "p1",
      folders,
      files: [] as ProjectFile[],
      createFolder: () => {
        calls += 1;
        if (calls === 2) return Promise.reject(new Error("boom"));
        return Promise.resolve(folder(`new-${calls}`, null, "x"));
      },
    };
    await expect(copyFolderTree("A", null, ctx)).rejects.toThrow("boom");
  });

  it("deletes the folder it just created when a child fails mid-copy", async () => {
    copyCalls.length = 0;
    const folders = [folder("A", null), folder("B", "A")];
    const deleted: string[] = [];
    let calls = 0;
    const ctx = {
      projectId: "p1",
      folders,
      files: [] as ProjectFile[],
      createFolder: () => {
        calls += 1;
        if (calls === 2) return Promise.reject(new Error("boom"));
        return Promise.resolve(folder(`new-${calls}`, null, "x"));
      },
      deleteFolder: (_projectId: string, folderId: string) => {
        deleted.push(folderId);
        return Promise.resolve();
      },
    };

    await expect(copyFolderTree("A", null, ctx)).rejects.toThrow("boom");
    // The half-built "A (Copy)" is removed again; the original error survives.
    expect(deleted).toEqual(["new-1"]);
  });

  it("does not mask the original error when the rollback itself fails", async () => {
    copyCalls.length = 0;
    const folders = [folder("A", null), folder("B", "A")];
    const { ctx } = makeCtx(folders, []);
    const failing = {
      ...ctx,
      deleteFolder: () => Promise.reject(new Error("delete also failed")),
      createFolder: (() => {
        let calls = 0;
        return () => {
          calls += 1;
          if (calls === 2) return Promise.reject(new Error("boom"));
          return Promise.resolve(folder(`new-${calls}`, null, "x"));
        };
      })(),
    };
    // A failing rollback must not mask the real reason the copy failed.
    await expect(copyFolderTree("A", null, failing)).rejects.toThrow("boom");
  });

  it("terminates on a cyclic cache instead of recursing forever", async () => {
    copyCalls.length = 0;
    // Corrupt cache: A is its own grandparent (A→B→A).
    const folders = [folder("A", "B"), folder("B", "A")];
    const { ctx, created } = makeCtx(folders, []);
    const top = await copyFolderTree("A", null, ctx);
    expect(top.name).toBe("A");
    // Each folder created exactly once; the visited guard stops the loop.
    expect(created.length).toBe(2);
  });
});
