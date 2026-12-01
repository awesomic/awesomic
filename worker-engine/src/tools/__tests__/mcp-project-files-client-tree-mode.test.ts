import { describe, expect, test } from "bun:test";
import {
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  PROJECT_FILES_TREE_MODE_ENV,
  type ProjectFilesTreeMode,
} from "@/project-files/agent-project-file-sync-contract.ts";
import { listSpawnedMcpTools, PROJECT_FILES_SPAWN_ENV } from "./list-mcp-tools.ts";

const SERVERS = {
  sandbox: new URL("../mcp-project-files-client.ts", import.meta.url).pathname,
  host: new URL("../mcp-project-files.ts", import.meta.url).pathname,
};

/** The roster a turn's provider hands its model: each server reads its tree mode once, at startup. */
async function listedTools(server: keyof typeof SERVERS, mode: ProjectFilesTreeMode | undefined): Promise<string[]> {
  const tools = await listSpawnedMcpTools(SERVERS[server], {
    ...PROJECT_FILES_SPAWN_ENV,
    ...(mode ? { [PROJECT_FILES_TREE_MODE_ENV]: mode } : {}),
  });
  return tools.map((tool) => tool.name);
}

const { createFolder, moveFiles, moveFolder, renameItem, deleteFolder, restoreFolder } =
  PROJECT_FILE_ORGANIZE_TOOL_NAMES;
const ALL_ORGANIZE = Object.values(PROJECT_FILE_ORGANIZE_TOOL_NAMES);

describe("project_files servers offer only the organize tools the turn's tree mode can serve", () => {
  // Production: create_folder on a migrated shared-workspace project always answered 409
  // PROJECT_WORKSPACE_FILES_MUTATION_UNAVAILABLE (20 refusals in 11 chats over 14 days).
  for (const server of ["sandbox", "host"] as const) {
    test(`${server} server: the roster differs by mode`, async () => {
      const files = await listedTools(server, undefined);
      const onDrive = await listedTools(server, "shared_tree_on_drive");
      const offDrive = await listedTools(server, "shared_tree");

      expect(files).toEqual(expect.arrayContaining(ALL_ORGANIZE));
      expect(onDrive.filter((name) => !files.includes(name))).toEqual([]);
      expect(files.filter((name) => !onDrive.includes(name)).sort()).toEqual(
        [createFolder, moveFiles, moveFolder, renameItem].sort(),
      );
      expect(files.filter((name) => !offDrive.includes(name)).sort()).toEqual(
        [createFolder, moveFiles, moveFolder, renameItem, deleteFolder, restoreFolder].sort(),
      );
    }, 30_000);
  }
});
