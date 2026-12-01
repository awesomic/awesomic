import { describe, expect, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import type { ProjectFolder } from "../../../api/folders";
import {
  buildProjectListDeletePlan,
  executeProjectListDeletePlan,
  projectListSelectionKey,
  withoutProjectListSelectionKeys,
} from "../project-list-delete-plan";

function folder(id: string, parentFolderId: string | null = null): ProjectFolder {
  return {
    id,
    projectId: "project-1",
    parentFolderId,
    name: id,
    description: null,
    sortOrder: 0,
    shareToken: null,
    createdBy: null,
    createdAt: "2026-04-25T00:00:00Z",
    updatedAt: "2026-04-25T00:00:00Z",
    deletedAt: null,
  };
}

function file(id: string, parentFolderId: string | null = null): ProjectFile {
  return {
    id,
    projectId: "project-1",
    parentFolderId,
    kind: "file",
    name: `${id}.txt`,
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

describe("project-list-delete-plan", () => {
  test("waits for each deletion before sending the next request", async () => {
    let inFlight = 0;
    let peak = 0;
    const removed = await executeProjectListDeletePlan(
      { folderIds: [], fileIds: ["first", "second", "third"], selectedCount: 3, deleteCount: 3 },
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        inFlight -= 1;
        return true;
      },
      () => undefined,
    );
    expect(peak).toBe(1);
    expect(removed.size).toBe(3);
  });
  test("excludes selected descendants covered by a selected ancestor folder", () => {
    const folders = [folder("root"), folder("child", "root"), folder("sibling")];
    const files = [
      file("root-file", "root"),
      file("child-file", "child"),
      file("sibling-file", "sibling"),
      file("top"),
    ];
    const selected = new Set([
      projectListSelectionKey("folder", "root"),
      projectListSelectionKey("folder", "child"),
      projectListSelectionKey("file", "root-file"),
      projectListSelectionKey("file", "child-file"),
      projectListSelectionKey("file", "sibling-file"),
      projectListSelectionKey("file", "top"),
    ]);

    const plan = buildProjectListDeletePlan({
      folders,
      files,
      selectedItemKeys: selected,
    });

    expect(plan.folderIds).toEqual(["root"]);
    expect(plan.fileIds).toEqual(["sibling-file", "top"]);
    expect(plan.selectedCount).toBe(6);
    expect(plan.deleteCount).toBe(3);
  });

  test("ignores stale or malformed selection keys", () => {
    const plan = buildProjectListDeletePlan({
      folders: [folder("existing-folder")],
      files: [file("existing-file")],
      selectedItemKeys: new Set([
        projectListSelectionKey("folder", "missing-folder"),
        projectListSelectionKey("file", "existing-file"),
        "invalid",
      ]),
    });

    expect(plan.folderIds).toEqual([]);
    expect(plan.fileIds).toEqual(["existing-file"]);
    expect(plan.selectedCount).toBe(1);
    expect(plan.deleteCount).toBe(1);
  });

  test("removes only successful file deletions plus completed folders from selection", async () => {
    const removed = await executeProjectListDeletePlan(
      {
        folderIds: ["folder-ok"],
        fileIds: ["file-ok", "file-failed", "file-rejected"],
        selectedCount: 4,
        deleteCount: 4,
      },
      async (fileId) => {
        if (fileId === "file-rejected") throw new Error("network");
        return fileId === "file-ok";
      },
      async () => undefined,
    );
    expect([...removed]).toEqual([
      projectListSelectionKey("file", "file-ok"),
      projectListSelectionKey("folder", "folder-ok"),
    ]);
    expect([
      ...withoutProjectListSelectionKeys(new Set([projectListSelectionKey("file", "file-ok"), "keep"]), removed),
    ]).toEqual(["keep"]);
  });

  test("continues past a rejected folder deletion and leaves failed folders selected", async () => {
    const removed = await executeProjectListDeletePlan(
      {
        folderIds: ["folder-rejected", "folder-ok"],
        fileIds: ["file-ok"],
        selectedCount: 3,
        deleteCount: 3,
      },
      async () => true,
      async (folderId) => {
        if (folderId === "folder-rejected") throw new Error("network");
      },
    );
    expect([...removed]).toEqual([
      projectListSelectionKey("file", "file-ok"),
      projectListSelectionKey("folder", "folder-ok"),
    ]);
  });
});

describe("buildProjectListDeletePlan under a folder-deletion refusal", () => {
  /**
   * A shared-workspace project accepts a file delete but refuses every mutation
   * that moves a path, folder deletion included. The plan has to drop selected
   * folders rather than let the caller attempt them.
   */
  test("leaves selected folders out of the plan", () => {
    const folders = [folder("folder-a")];
    const files = [file("file-loose")];
    const plan = buildProjectListDeletePlan({
      folders,
      files,
      selectedItemKeys: new Set([
        projectListSelectionKey("folder", "folder-a"),
        projectListSelectionKey("file", "file-loose"),
      ]),
      canDeleteFolders: false,
    });

    expect(plan.folderIds).toEqual([]);
    expect(plan.fileIds).toEqual(["file-loose"]);
    expect(plan.deleteCount).toBe(1);
  });

  /**
   * A selected folder normally absorbs its children, which is why they are
   * pruned from the plan. With folder deletion refused that pruning would strip
   * files the person is allowed to delete, so the children must survive on
   * their own.
   */
  test("keeps the files inside a selected folder deletable in their own right", () => {
    const folders = [folder("folder-a")];
    const files = [file("file-inside", "folder-a")];
    const selectedItemKeys = new Set([
      projectListSelectionKey("folder", "folder-a"),
      projectListSelectionKey("file", "file-inside"),
    ]);

    const refused = buildProjectListDeletePlan({ folders, files, selectedItemKeys, canDeleteFolders: false });
    expect(refused.folderIds).toEqual([]);
    expect(refused.fileIds).toEqual(["file-inside"]);

    // Control: with folder deletion allowed the child is still absorbed.
    const allowed = buildProjectListDeletePlan({ folders, files, selectedItemKeys });
    expect(allowed.folderIds).toEqual(["folder-a"]);
    expect(allowed.fileIds).toEqual([]);
  });

  test("a folder-only selection produces nothing to delete", () => {
    const plan = buildProjectListDeletePlan({
      folders: [folder("folder-a")],
      files: [],
      selectedItemKeys: new Set([projectListSelectionKey("folder", "folder-a")]),
      canDeleteFolders: false,
    });

    expect(plan.deleteCount).toBe(0);
  });
});
