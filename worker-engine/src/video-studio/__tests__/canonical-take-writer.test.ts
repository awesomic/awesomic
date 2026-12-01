import { describe, expect, mock, test } from "bun:test";
import { writeCanonicalTake } from "../canonical-take-writer.ts";

describe("canonical take writer", () => {
  test("rejects empty output before calling the shared project-file writer", async () => {
    const writeFile = mock(async () => ({
      fileId: "unused",
      versionId: "unused",
      path: "unused",
      storagePath: "unused",
      created: true,
    }));
    await expect(
      writeCanonicalTake(
        { client: {} as never, writeFile },
        {
          projectId: "project",
          teamId: "team",
          shotId: "shot",
          bytes: new Uint8Array(),
          mimeType: "video/mp4",
          jobId: "10000000-0000-4000-8000-000000000001",
          extension: "mp4",
        },
      ),
    ).rejects.toThrow("empty");
    expect(writeFile).not.toHaveBeenCalled();
  });

  test("uses the shared writer and the canonical shot path", async () => {
    const writeFile = mock(async (_pool, input) => ({
      fileId: "file-1",
      versionId: "version-1",
      path: input.path,
      storagePath: "stored/file-1",
      created: false,
    }));
    const result = await writeCanonicalTake(
      { client: {} as never, writeFile },
      {
        projectId: "project",
        teamId: "team",
        shotId: "shot-1",
        bytes: new Uint8Array([1, 2]),
        mimeType: "video/mp4",
        jobId: "10000000-0000-4000-8000-000000000001",
        extension: "mp4",
      },
    );
    expect(result).toEqual({
      fileId: "file-1",
      versionId: "version-1",
      path: "video/assets/shots/shot-1/take-10000000-0000-4000-8000-000000000001.mp4",
      storagePath: "stored/file-1",
      sizeBytes: 2,
      created: false,
    });
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  test("surfaces when the shared writer created the project file row", async () => {
    const writeFile = mock(async (_pool, input) => ({
      fileId: "file-2",
      versionId: "version-2",
      path: input.path,
      storagePath: "stored/file-2",
      created: true,
    }));
    const result = await writeCanonicalTake(
      { client: {} as never, writeFile },
      {
        projectId: "project",
        teamId: "team",
        shotId: "shot-2",
        bytes: new Uint8Array([1]),
        mimeType: "video/mp4",
        jobId: "10000000-0000-4000-8000-000000000001",
        extension: "mp4",
      },
    );

    expect(result.created).toBe(true);
  });
});
