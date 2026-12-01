import { describe, expect, mock, test } from "bun:test";
import type { ProjectFile } from "../../../api/files";
import { type DeletedProjectFileReceipt, restoreDeletedFileReceipts } from "../use-undoable-file-delete";

function projectFile(id: string, name = `${id}.txt`): ProjectFile {
  return {
    id,
    projectId: "project-1",
    parentFolderId: null,
    kind: "file",
    name,
    mimeType: "text/plain",
    sizeBytes: 1,
    storagePath: `projects/project-1/${name}`,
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
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T00:00:00.000Z",
    deletedAt: null,
  };
}

describe("restoreDeletedFileReceipts", () => {
  test("restores each file with its exact tombstone receipt and preserves order", async () => {
    const deleted: DeletedProjectFileReceipt[] = [
      { file: projectFile("file-1"), deletedAt: "2026-08-01T01:00:00.000Z" },
      { file: projectFile("file-2"), deletedAt: "2026-08-01T02:00:00.000Z" },
    ];
    const restore = mock(async (fileId: string, expectedDeletedAt: string) =>
      projectFile(fileId, `${expectedDeletedAt}.txt`),
    );

    const result = await restoreDeletedFileReceipts(deleted, restore);

    expect(restore.mock.calls).toEqual([
      ["file-1", "2026-08-01T01:00:00.000Z"],
      ["file-2", "2026-08-01T02:00:00.000Z"],
    ]);
    expect(result.restored.map((file) => file.id)).toEqual(["file-1", "file-2"]);
    expect(result.failed).toBe(0);
  });

  test("keeps successful restores visible when another receipt fails", async () => {
    const deleted: DeletedProjectFileReceipt[] = [
      { file: projectFile("file-1"), deletedAt: "deleted-1" },
      { file: projectFile("file-2"), deletedAt: "deleted-2" },
      { file: projectFile("file-3"), deletedAt: "deleted-3" },
    ];
    const restore = mock(async (fileId: string) => {
      if (fileId === "file-2") throw new Error("stale tombstone");
      return projectFile(fileId);
    });

    await expect(restoreDeletedFileReceipts(deleted, restore)).resolves.toEqual({
      restored: [projectFile("file-1"), projectFile("file-3")],
      failed: 1,
    });
  });
});
