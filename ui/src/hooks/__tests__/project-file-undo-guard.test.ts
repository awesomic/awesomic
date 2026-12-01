import { describe, expect, mock, test } from "bun:test";
import { restoreProjectFileIfCurrent } from "../project-file-undo-guard";

describe("restoreProjectFileIfCurrent", () => {
  test("does not restore a prior project's file after the user switches projects", async () => {
    const restore = mock(async () => ({ id: "file-1" }));

    const result = await restoreProjectFileIfCurrent({
      currentProjectId: () => "project-2",
      receiptProjectId: "project-1",
      restore,
    });

    expect(result).toBeNull();
    expect(restore).not.toHaveBeenCalled();
  });

  test("restores while the receipt project is still current", async () => {
    const restored = { id: "file-1" };
    const restore = mock(async () => restored);

    await expect(
      restoreProjectFileIfCurrent({
        currentProjectId: () => "project-1",
        receiptProjectId: "project-1",
        restore,
      }),
    ).resolves.toBe(restored);
    expect(restore).toHaveBeenCalledTimes(1);
  });
});
