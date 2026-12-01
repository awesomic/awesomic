import { describe, expect, test } from "bun:test";
import {
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  parseProjectFilesTreeMode,
  projectFilesTreeMode,
  withheldProjectFileOrganizeTools,
  withholdProjectFileOrganizeTools,
} from "../agent-project-file-sync-contract.ts";

const { createFolder, moveFiles, moveFolder, renameItem, deleteFolder, restoreFolder } =
  PROJECT_FILE_ORGANIZE_TOOL_NAMES;

describe("project files tree mode", () => {
  test("only a migrated shared-workspace project (rollout state enabled) leaves the Files mode", () => {
    for (const rolloutState of [null, undefined, "applied", "rolled_back", "quiesced", "failed"]) {
      expect(projectFilesTreeMode({ rolloutState, projectOnDrive: true })).toBe("files");
      expect(projectFilesTreeMode({ rolloutState, projectOnDrive: false })).toBe("files");
    }
    expect(projectFilesTreeMode({ rolloutState: "enabled", projectOnDrive: true })).toBe("shared_tree_on_drive");
    expect(projectFilesTreeMode({ rolloutState: "enabled", projectOnDrive: false })).toBe("shared_tree");
  });

  test("each mode withholds exactly the organize tools its fence refuses", () => {
    expect(withheldProjectFileOrganizeTools("files")).toEqual([]);
    expect(withheldProjectFileOrganizeTools("shared_tree_on_drive")).toEqual([
      createFolder,
      moveFiles,
      moveFolder,
      renameItem,
    ]);
    expect(withheldProjectFileOrganizeTools("shared_tree")).toEqual([
      createFolder,
      moveFiles,
      moveFolder,
      renameItem,
      deleteFolder,
      restoreFolder,
    ]);
  });

  test("absent env keeps every tool; a value naming no mode fails closed to the narrowest mode", () => {
    expect(parseProjectFilesTreeMode(undefined)).toBe("files");
    expect(parseProjectFilesTreeMode("")).toBe("files");
    expect(parseProjectFilesTreeMode("shared_tree_on_drive")).toBe("shared_tree_on_drive");
    expect(parseProjectFilesTreeMode("drive")).toBe("shared_tree");
  });

  test("withholding removes only the withheld registrations", () => {
    const removed: string[] = [];
    const registered = new Map(
      Object.values(PROJECT_FILE_ORGANIZE_TOOL_NAMES).map((name) => [name, { remove: () => removed.push(name) }]),
    );
    withholdProjectFileOrganizeTools(registered, "shared_tree_on_drive");
    expect(removed).toEqual([createFolder, moveFiles, moveFolder, renameItem]);
  });
});
