import { describe, expect, test } from "bun:test";
import { buildWorkspaceUploadDeletionNotice } from "../workspace-upload-deletion-notice.ts";

describe("workspace upload deletion notice", () => {
  test("uses the confirmation-required wire copy and stable path ordering", () => {
    expect(buildWorkspaceUploadDeletionNotice(["z image.png", "a/image.png"])).toBe(
      "2 user-uploaded files need your confirmation to delete: `a/image.png`, `z image.png`",
    );
  });

  test("returns no notice when no uploaded deletion was skipped", () => {
    expect(buildWorkspaceUploadDeletionNotice([])).toBeNull();
  });
});
