/**
 * MCP Project Files server.
 *
 * Lets an agent list accessible projects, list files in a selected source
 * project, and copy selected files into the current task workspace. The copy
 * lands in a normal syncable workspace path, so the existing post-turn
 * workspace sync mirrors it into the destination project_files table.
 */

import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import pg from "pg";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import type { PgPool } from "@/db/pool.ts";
import {
  commitProjectFileDeleteForAgent,
  commitProjectFileRestoreForAgent,
  createProjectFolderForAgent,
  deleteProjectFolderForAgent,
  listDeletedProjectFilesPageForAgent,
  listProjectTreeForAgent,
  prepareProjectFileDeleteForAgent,
  prepareProjectFileRestoreForAgent,
  requireDurableOnlyProjectFileMutation,
  restoreProjectFolderForAgent,
} from "@/project-files/agent-project-file-organize.ts";
import {
  LIST_DELETED_FILES_TOOL_SCHEMA,
  PROJECT_FILE_DELETE_TOOL_SCHEMA,
  PROJECT_FILE_RESTORE_TOOL_SCHEMA,
  PROJECT_FOLDER_DELETE_TOOL_SCHEMA,
  PROJECT_FOLDER_RESTORE_TOOL_SCHEMA,
} from "@/project-files/agent-project-file-organize-tool-schemas.ts";
import {
  listAvailableProjectsForAgent,
  listProjectFilesForAgent,
  loadProjectFileSyncScope,
  type ProjectFileCopyConflictStrategy,
  prepareProjectFileCopiesForAgent,
  writeProjectFileCopiesToWorkspace,
} from "@/project-files/agent-project-file-sync.ts";
import {
  PROJECT_FILE_ORGANIZE_TOOL_NAMES,
  PROJECT_FILE_SYNC_TOOL_NAMES,
  PROJECT_FILES_TREE_MODE_ENV,
  type ProjectFileOrganizeAction,
  parseProjectFilesTreeMode,
  withholdProjectFileOrganizeTools,
} from "@/project-files/agent-project-file-sync-contract.ts";
import {
  LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA,
  LIST_PROJECT_FILES_TOOL_SCHEMA,
} from "@/project-files/agent-project-file-sync-tool-schemas.ts";
import {
  moveProjectFilesWithWorkspaceMirror,
  moveProjectFolderWithWorkspaceMirror,
  renameProjectItemWithWorkspaceMirror,
} from "@/project-files/move-with-mirror.ts";
import { WorkerError } from "@/shared/errors.ts";

const { Pool } = pg;

const server = createStudioMcpServer({
  name: "awesomic-project-files",
  version: "1.0.0",
});

/**
 * Organize tools the server registered, so the ones this turn's tree mode
 * withholds can be removed before it connects (`withholdProjectFileOrganizeTools`).
 */
const organizeTools = new Map<ProjectFileOrganizeAction, RegisteredTool>();

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
let pool: PgPool | null = null;

function text(body: unknown, isError = false): ToolResult {
  const rendered = typeof body === "string" ? body : JSON.stringify(body);
  return { content: [{ type: "text", text: rendered }], ...(isError ? { isError: true } : {}) };
}

function getPool(): PgPool {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for project file tools");
  if (!pool) {
    const created = new Pool({
      connectionString: databaseUrl,
      max: 2,
      idleTimeoutMillis: 5_000,
      connectionTimeoutMillis: 5_000,
    });
    created.on("error", (err: Error) => {
      console.error("MCP Project Files pool error:", err);
    });
    pool = created;
  }
  return pool;
}

async function scope() {
  return loadProjectFileSyncScope(getPool(), {
    taskId: process.env.SOMIC_TASK_ID,
    sessionId: process.env.SOMIC_SESSION_ID ?? "",
    messageId: process.env.SOMIC_MESSAGE_ID ?? "",
  });
}

async function runTool(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return text(await fn());
  } catch (error) {
    return text(
      error instanceof WorkerError ? error.toJSON() : { error: error instanceof Error ? error.message : String(error) },
      true,
    );
  }
}

server.tool(
  PROJECT_FILE_SYNC_TOOL_NAMES.listProjects,
  "Find projects the current user can open, to reuse their files here. The current project comes first and is marked currentProject. Keywords: other project, brand book, brand kit, logo, assets, template, reuse, import from another project. Next call list_project_files with the chosen project's id; a Studio link like /projects/<uuid> already carries that id.",
  LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA,
  (args) =>
    runTool(async () => ({
      projects: await listAvailableProjectsForAgent(getPool(), await scope(), {
        query: args.query,
        limit: args.limit,
      }),
    })),
);

server.tool(
  PROJECT_FILE_SYNC_TOOL_NAMES.listFiles,
  "List the live files of a project the current user can view, with id, path, kind, size, and purpose; search by name, path, or purpose. Keywords: files, assets, logo, fonts, images, brand book, reuse, import from another project. Take source_project_id from list_available_projects or a /projects/<uuid> link, pick the file ids the user wants, then call copy_project_files.",
  LIST_PROJECT_FILES_TOOL_SCHEMA,
  (args) =>
    runTool(async () => ({
      files: await listProjectFilesForAgent(getPool(), await scope(), {
        sourceProjectId: args.source_project_id,
        query: args.query,
        kind: args.kind,
        limit: args.limit,
      }),
    })),
);

server.tool(
  PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles,
  "Copy chosen files from another project into this one; the source project is not changed. Files keep their source folder layout under project-sync/<source-project-name>/ unless destination_dir names another folder, and are added to this project after the turn. Keywords: copy, import, reuse, bring over, brand book, logo, assets, fonts. Up to 20 files, 25 MB each and 60 MB in total; larger ones come back as skipped. Do not use for secrets or credentials.",
  {
    source_project_id: z.string().uuid().describe("UUID of the source project, from list_available_projects."),
    file_ids: z
      .array(z.string().uuid())
      .min(1)
      .max(20)
      .describe("UUIDs of the files to copy, from list_project_files; 1 to 20 per call."),
    destination_dir: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Folder to copy into, relative to the workspace root, e.g. 'brand/logos'; no hidden or secret-like folders. At most 200 characters. Default project-sync/<source-project-name>.",
      ),
    conflict_strategy: z
      .enum(["rename", "overwrite", "skip"])
      .optional()
      .describe(
        "When a file already exists at the destination path: rename (default) saves the copy as 'name (1).ext', overwrite replaces the existing file, skip leaves it and reports the copy skipped. Use overwrite only when the user wants the existing file replaced.",
      ),
  },
  (args) =>
    runTool(async () => {
      const cwd = process.env.SOMIC_TASK_CWD;
      if (!cwd) throw new Error("SOMIC_TASK_CWD is required for copy_project_files");
      const prepared = await prepareProjectFileCopiesForAgent(getPool(), await scope(), {
        sourceProjectId: args.source_project_id,
        fileIds: args.file_ids,
        destinationDir: args.destination_dir,
      });
      const written = await writeProjectFileCopiesToWorkspace(
        cwd,
        prepared.files,
        (args.conflict_strategy ?? "rename") as ProjectFileCopyConflictStrategy,
      );
      return {
        copied: written.written,
        skipped: [...prepared.skipped, ...written.skipped],
        note: "Copied files are now workspace-local. Use these paths in generated output; post-turn sync mirrors them into the destination project.",
      };
    }),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree,
  "List this project's live folders and files with their ids, names, parent folders, and fingerprints. Read-only. Keywords: files, folders, project tree, what's in the project, find a file, organize, tidy up, clean up. Call it fresh before moving, renaming, or deleting: file rows carry the exact size/hash/version fingerprint delete_file requires; folder rows carry the fingerprint of everything inside them, required by delete_folder.",
  {},
  () => runTool(async () => await listProjectTreeForAgent(getPool(), await scope())),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles,
  "List one page of recently deleted files and folders in this project, newest first, each with whether it can still be restored; deletions stay restorable for 30 days. Keywords: trash, recently deleted, deleted files, undo delete, recover, restore. File rows go to restore_file; deletedFolders holds the folders removed by delete_folder, which restore_folder brings back. Pass nextCursor as cursor to continue beyond the first page.",
  LIST_DELETED_FILES_TOOL_SCHEMA,
  (args) => runTool(async () => listDeletedProjectFilesPageForAgent(getPool(), await scope(), args)),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder,
    "Create a folder in this project, at the root or nested under an existing folder. Keywords: new folder, group, organize. Then move files into it with move_files.",
    {
      name: z
        .string()
        .min(1)
        .max(120)
        .describe("Folder name, e.g. 'Logos' or 'Brand Guidelines'. At most 120 characters."),
      parent_folder_id: z
        .string()
        .uuid()
        .optional()
        .describe("UUID of the folder to nest under, from list_project_tree. Omit to create it at the project root."),
    },
    (args) =>
      runTool(async () =>
        createProjectFolderForAgent(getPool(), await scope(), {
          name: args.name,
          parentFolderId: args.parent_folder_id,
        }),
      ),
  ),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles,
    "Move files into a folder, or back to the project root when destination_folder_id is omitted. Keywords: move, put in a folder, file away, sort. Take file ids from a fresh list_project_tree.",
    {
      file_ids: z
        .array(z.string().uuid())
        .min(1)
        .max(50)
        .describe("UUIDs of the files to move, from list_project_tree; 1 to 50 per call."),
      destination_folder_id: z
        .string()
        .uuid()
        .optional()
        .describe("UUID of the target folder, from list_project_tree. Omit to move the files to the project root."),
    },
    (args) =>
      runTool(async () =>
        moveProjectFilesWithWorkspaceMirror(
          getPool(),
          await scope(),
          { fileIds: args.file_ids, destinationFolderId: args.destination_folder_id },
          process.env.SOMIC_TASK_CWD ?? null,
        ),
      ),
  ),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder,
    "Move a folder with everything inside it into another folder, or to the project root when destination_folder_id is omitted. Keywords: move folder, reorganize, nest, restructure. Take folder ids from a fresh list_project_tree.",
    {
      folder_id: z.string().uuid().describe("UUID of the folder to move, from list_project_tree."),
      destination_folder_id: z
        .string()
        .uuid()
        .optional()
        .describe("UUID of the target folder, from list_project_tree. Omit to move the folder to the project root."),
    },
    (args) =>
      runTool(async () =>
        moveProjectFolderWithWorkspaceMirror(
          getPool(),
          await scope(),
          { folderId: args.folder_id, destinationFolderId: args.destination_folder_id },
          process.env.SOMIC_TASK_CWD ?? null,
        ),
      ),
  ),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem,
    "Rename one file or folder in this project. Keywords: rename, change name, retitle, clearer name. Take its id from a fresh list_project_tree; name is the new name only, not a path.",
    {
      kind: z
        .enum(["file", "folder"])
        .describe("'file' for an id from the files of list_project_tree, 'folder' for one from its folders."),
      id: z.string().uuid().describe("UUID of the file or folder, from list_project_tree."),
      name: z
        .string()
        .min(1)
        .max(120)
        .describe("The new name only, not a path, e.g. 'logo-dark.svg'. At most 120 characters."),
    },
    (args) =>
      runTool(async () =>
        renameProjectItemWithWorkspaceMirror(
          getPool(),
          await scope(),
          { kind: args.kind, id: args.id, name: args.name },
          process.env.SOMIC_TASK_CWD ?? null,
        ),
      ),
  ),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFile,
  "Delete one file from this project's Files; it stays restorable for 30 days through list_deleted_files and restore_file. Keywords: delete, remove, trash, clean up. Pass the exact fingerprint from a fresh list_project_tree; a file changed since is refused. Delete only a file the user explicitly approved deleting; if you picked it yourself, ask first. Afterwards tell them it can be restored. A file under a path the project ignores is removed from Files only: its copy on the project disk stays, so no disk space is freed.",
  PROJECT_FILE_DELETE_TOOL_SCHEMA,
  (args) =>
    runTool(async () => {
      const mutationScope = await scope();
      const fingerprint = {
        fileId: args.file_id,
        name: args.name,
        sizeBytes: args.size_bytes,
        sha256: args.sha256,
        currentVersion: args.current_version,
      };
      const prepared = await prepareProjectFileDeleteForAgent(getPool(), mutationScope, fingerprint);
      requireDurableOnlyProjectFileMutation(prepared);
      return commitProjectFileDeleteForAgent(getPool(), mutationScope, fingerprint);
    }),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFile,
  "Restore one deleted file to its original identity, folder, name, version, and workspace path; deleted parent folders come back with it. Keywords: restore, undo delete, undelete, recover, trash, recently deleted. Take fileId and deletedAt from a list_deleted_files row whose restoreAvailable is true. Never overwrites or renames a collision.",
  PROJECT_FILE_RESTORE_TOOL_SCHEMA,
  (args) =>
    runTool(async () => {
      const mutationScope = await scope();
      const input = {
        fileId: args.file_id,
        expectedDeletedAt: args.expected_deleted_at,
      };
      const prepared = await prepareProjectFileRestoreForAgent(getPool(), mutationScope, input);
      requireDurableOnlyProjectFileMutation(prepared);
      const restored = await commitProjectFileRestoreForAgent(getPool(), mutationScope, input);
      return {
        fileId: restored.fileId,
        name: restored.name,
        parentFolderId: restored.parentFolderId,
        sizeBytes: restored.sizeBytes,
        sha256: restored.sha256,
        currentVersion: restored.currentVersion,
        restored: true,
      };
    }),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
    "Delete one folder together with every file and subfolder inside it, in one call; restore_folder brings it back within 30 days. Keywords: delete folder, remove, trash, clean up. Pass folder_id and fingerprint from a fresh list_project_tree; a folder whose contents changed since is refused. Delete only a folder the user explicitly approved deleting; if you picked it yourself, ask first. Afterwards tell them it can be restored.",
    PROJECT_FOLDER_DELETE_TOOL_SCHEMA,
    (args) =>
      runTool(async () =>
        deleteProjectFolderForAgent(getPool(), await scope(), {
          folderId: args.folder_id,
          expectedFingerprint: args.fingerprint,
        }),
      ),
  ),
);

// Like delete_folder above, the host server changes Files only; a Drive project's agent restores through the broker.
organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
    "Restore one folder deletion from deletedFolders, with exactly the files and subfolders that delete removed; files deleted on their own before stay deleted. Keywords: restore folder, undo delete, undelete, recover, trash, recently deleted. Take folderId and deletedAt from that deletedFolders row of list_deleted_files. Refuses instead of overwriting when the folder was deleted again since, the parent folder is deleted, a live item already uses the folder's name, or 30 days have passed.",
    PROJECT_FOLDER_RESTORE_TOOL_SCHEMA,
    (args) =>
      runTool(async () =>
        restoreProjectFolderForAgent(getPool(), await scope(), {
          folderId: args.folder_id,
          expectedDeletedAt: args.expected_deleted_at,
          drive: null,
        }),
      ),
  ),
);

withholdProjectFileOrganizeTools(organizeTools, parseProjectFilesTreeMode(process.env[PROJECT_FILES_TREE_MODE_ENV]));

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("MCP Project Files server started on stdio");
}

process.once("SIGINT", () => {
  void pool?.end().finally(() => process.exit(0));
});
process.once("SIGTERM", () => {
  void pool?.end().finally(() => process.exit(0));
});

main().catch((error: unknown) => {
  console.error("Failed to start MCP Project Files server:", error);
  process.exit(1);
});

export { server as mcpProjectFilesServer };
