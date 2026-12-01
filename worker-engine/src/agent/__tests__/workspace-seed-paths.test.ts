import { describe, expect, test } from "bun:test";
import { internalWorkspaceSeedPath, legacyOwnedWorkspaceSeedPath } from "../workspace-seed-paths.ts";

describe("workspace seed paths", () => {
  test("places platform-owned project files and imports below .studio", () => {
    expect(internalWorkspaceSeedPath("project-files/file.pdf")).toBe(".studio/refs/project-files/file.pdf");
    expect(internalWorkspaceSeedPath("imports/import-id/file.txt")).toBe(".studio/refs/imports/import-id/file.txt");
  });

  test("maps only legacy platform-owned buckets into the internal tree", () => {
    expect(legacyOwnedWorkspaceSeedPath("references/project-files/file.pdf", "project_files:file-id")).toBe(
      ".studio/refs/project-files/file.pdf",
    );
    expect(legacyOwnedWorkspaceSeedPath("references/generated-artifacts/site.html", "project_files:file-id")).toBe(
      ".studio/refs/generated-artifacts/site.html",
    );
    expect(legacyOwnedWorkspaceSeedPath("references/references/brief.md", "project_files:file-id")).toBe(
      ".studio/refs/references/brief.md",
    );
    expect(legacyOwnedWorkspaceSeedPath("references/fonts/Brand/font.woff2", "project_files:file-id")).toBe(
      ".studio/refs/fonts/Brand/font.woff2",
    );
    expect(legacyOwnedWorkspaceSeedPath("imports/import-id/file.txt", "imports:import-id")).toBe(
      ".studio/refs/imports/import-id/file.txt",
    );
  });

  test("does not claim user-created reference or import paths", () => {
    expect(legacyOwnedWorkspaceSeedPath("references/ads/example.png", "agent_write")).toBeNull();
    expect(legacyOwnedWorkspaceSeedPath("imports/notes.md", "project_files:file-id")).toBeNull();
    expect(legacyOwnedWorkspaceSeedPath("references/project-files/user.md", "agent_write")).toBeNull();
  });
});
