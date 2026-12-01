import { describe, expect, it } from "bun:test";

import { shouldShowWorkspaceNativeBadge } from "../files-workspace-badge";

describe("FilesWorkspace workspace-native badge", () => {
  it("shows the shell badge in grid view for a workspace-native project", () => {
    expect(shouldShowWorkspaceNativeBadge("grid", true)).toBe(true);
  });

  it("leaves list view to ProjectFilesPanel and keeps legacy projects unbadged", () => {
    expect(shouldShowWorkspaceNativeBadge("list", true)).toBe(false);
    expect(shouldShowWorkspaceNativeBadge("grid", false)).toBe(false);
  });
});
