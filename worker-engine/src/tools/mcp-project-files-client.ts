/**
 * In-sandbox Project Files MCP client.
 *
 * The worker owns DB/storage/auth. This sandbox-safe client forwards list/copy
 * requests to the host broker with the per-sandbox token, then writes returned
 * file bytes into the local task workspace.
 */

import { constants as fsConstants } from "node:fs";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import type { RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import {
  LIST_DELETED_FILES_TOOL_SCHEMA,
  PROJECT_FILE_DELETE_TOOL_SCHEMA,
  PROJECT_FILE_RESTORE_TOOL_SCHEMA,
  PROJECT_FOLDER_DELETE_TOOL_SCHEMA,
  PROJECT_FOLDER_RESTORE_TOOL_SCHEMA,
} from "@/project-files/agent-project-file-organize-tool-schemas.ts";
import {
  MOVE_FILES_NAME_TAKEN_REASON,
  PROJECT_FILE_INTERNAL_ACTION_NAMES,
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
  isBenignMirrorOutcome,
  mirrorMovesInWorkspace,
  workspaceMoveMirrorItemsFromResult,
} from "@/project-files/workspace-move-mirror.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { brokerNoAnswerMessage, isBrokerResponseFailure, parseBrokerResponseBody } from "./broker-response.ts";

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} missing - in-sandbox project files client spawn error`);
  return v;
}

const BROKER_URL = requireEnv("PROJECT_FILES_BROKER_URL");
const TASK_CWD = requireEnv("SOMIC_TASK_CWD");
const REQUEST_TIMEOUT_MS = 60_000;

/**
 * Broker actions that change nothing on the host: the listings, the copy (it
 * only hands file bytes back to this machine), and the delete/restore
 * preparation. Named so a new action counts as one that changes the project
 * until it is listed here.
 */
const PROJECT_FILES_READ_ACTIONS: ReadonlySet<string> = new Set([
  PROJECT_FILE_SYNC_TOOL_NAMES.listProjects,
  PROJECT_FILE_SYNC_TOOL_NAMES.listFiles,
  PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree,
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles,
  PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile,
  PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareRestoreFile,
]);

/** `action` is the broker call that got no answer; a slow change (a folder delete or restore) runs on after it. */
function projectFilesNoAnswerMessage(error: unknown, action: string): string {
  return brokerNoAnswerMessage(
    error,
    REQUEST_TIMEOUT_MS,
    PROJECT_FILES_READ_ACTIONS.has(action)
      ? { changesState: false }
      : {
          changesState: true,
          howToCheck: `Call ${PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree} to see the project as it is now before retrying.`,
        },
  );
}

const server = createStudioMcpServer({ name: "awesomic-project-files", version: "1.0.0" });

/**
 * Organize tools the server registered, so the ones this turn's tree mode
 * withholds can be removed before it connects (`withholdProjectFileOrganizeTools`).
 */
const organizeTools = new Map<ProjectFileOrganizeAction, RegisteredTool>();

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function text(body: unknown, isError = false): ToolResult {
  const rendered = typeof body === "string" ? body : JSON.stringify(body);
  return { content: [{ type: "text", text: rendered }], ...(isError ? { isError: true } : {}) };
}

async function broker(
  action: string,
  payload: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; body: unknown; text: string }> {
  const token = Object.values(PROJECT_FILE_INTERNAL_ACTION_NAMES).includes(
    action as (typeof PROJECT_FILE_INTERNAL_ACTION_NAMES)[keyof typeof PROJECT_FILE_INTERNAL_ACTION_NAMES],
  )
    ? requireEnv("PROJECT_FILES_MUTATION_TOKEN")
    : requireEnv("PROJECT_FILES_BROKER_TOKEN");
  const res = await fetch(BROKER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
      ...runtimeProxySessionHeaders(process.env.SOMIC_SESSION_ID),
    },
    body: JSON.stringify({ action, ...payload }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await res.text();
  const body = parseBrokerResponseBody(res, raw);
  // A success status with a body that is not JSON is no answer either.
  return { ok: res.ok && !isBrokerResponseFailure(body), status: res.status, body, text: raw };
}

async function runBrokerTool(action: string, payload: Record<string, unknown>): Promise<ToolResult> {
  try {
    const res = await broker(action, payload);
    return text(res.body, !res.ok || hasError(res.body));
  } catch (error) {
    return text(
      { error: "project_files_broker_unavailable", message: projectFilesNoAnswerMessage(error, action) },
      true,
    );
  }
}

/**
 * A durable move alone leaves the workspace file at its pre-move path, and
 * path-keyed sync would resurrect it there. Mirror the committed move onto the
 * local workspace so the next sync projects the move instead of reverting it.
 * A mirror conflict (anything but a benign missing source) reverts the durable
 * move through the broker — a committed-but-unmirrored move IS the incident.
 */
async function runBrokerMoveTool(action: string, payload: Record<string, unknown>): Promise<ToolResult> {
  try {
    const res = await broker(action, payload);
    if (!res.ok || hasError(res.body)) return text(res.body, true);
    const mirror = await mirrorMovesInWorkspace(TASK_CWD, workspaceMoveMirrorItemsFromResult(res.body));
    const conflicts = mirror.filter((outcome) => !isBenignMirrorOutcome(outcome));
    if (conflicts.length === 0) {
      const body =
        res.body && typeof res.body === "object" && mirror.length > 0
          ? { ...(res.body as Record<string, unknown>), workspaceMirror: mirror }
          : res.body;
      return text(body);
    }
    const revert = await revertMoveAfterMirrorConflict(action, res.body, conflicts);
    return text(
      {
        error: "workspace_mirror_conflict",
        message: revert.reverted
          ? "the workspace paths could not be mirrored, so the conflicting move was reverted; resolve the listed paths first"
          : "the workspace paths could not be mirrored and the move could not be undone, so the project files and the workspace disagree for the listed paths",
        conflicts,
        reverted: revert.reverted,
        ...(revert.reasons.length > 0 ? { notRevertedBecause: revert.reasons } : {}),
        workspaceMirror: mirror,
      },
      true,
    );
  } catch (error) {
    return text(
      { error: "project_files_broker_unavailable", message: projectFilesNoAnswerMessage(error, action) },
      true,
    );
  }
}

/** Moves a conflicted move back; `reasons` carries every plain answer for what could not be moved back. */
async function revertMoveAfterMirrorConflict(
  action: string,
  resultBody: unknown,
  conflicts: readonly { fileId?: string; fromParentFolderId?: string | null }[],
): Promise<{ reverted: boolean; reasons: string[] }> {
  try {
    if (action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem) {
      const body = (resultBody ?? {}) as Record<string, unknown>;
      if (typeof body.id !== "string" || typeof body.previousName !== "string" || typeof body.kind !== "string") {
        return { reverted: false, reasons: [] };
      }
      const revert = await broker(PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem, {
        kind: body.kind,
        id: body.id,
        name: body.previousName,
      });
      const reverted = revert.ok && !hasError(revert.body);
      return { reverted, reasons: reverted ? [] : bodyMessages(revert.body) };
    }
    if (action === PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder) {
      const body = (resultBody ?? {}) as Record<string, unknown>;
      if (typeof body.folderId !== "string") return { reverted: false, reasons: [] };
      const revert = await broker(PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder, {
        folder_id: body.folderId,
        destination_folder_id: typeof body.previousParentFolderId === "string" ? body.previousParentFolderId : null,
      });
      const reverted = revert.ok && !hasError(revert.body);
      return { reverted, reasons: reverted ? [] : bodyMessages(revert.body) };
    }
    const groups = new Map<string | null, string[]>();
    for (const conflict of conflicts) {
      if (typeof conflict.fileId !== "string") continue;
      const parent = conflict.fromParentFolderId ?? null;
      groups.set(parent, [...(groups.get(parent) ?? []), conflict.fileId]);
    }
    let reverted = groups.size > 0;
    const reasons: string[] = [];
    for (const [parent, fileIds] of groups) {
      const revert = await broker(PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles, {
        file_ids: fileIds,
        destination_folder_id: parent,
      });
      const takenNames = takenNameMessages(revert.body);
      const groupReverted = revert.ok && !hasError(revert.body) && takenNames.length === 0;
      if (!groupReverted) reasons.push(...(takenNames.length > 0 ? takenNames : bodyMessages(revert.body)));
      reverted = reverted && groupReverted;
    }
    return { reverted, reasons };
  } catch {
    return { reverted: false, reasons: [] };
  }
}

server.tool(
  PROJECT_FILE_SYNC_TOOL_NAMES.listProjects,
  "Find projects the current user can open, to reuse their files here. The current project comes first and is marked currentProject. Keywords: other project, brand book, brand kit, logo, assets, template, reuse, import from another project. Next call list_project_files with the chosen project's id; a Studio link like /projects/<uuid> already carries that id.",
  LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA,
  (args) => runBrokerTool(PROJECT_FILE_SYNC_TOOL_NAMES.listProjects, args),
);

server.tool(
  PROJECT_FILE_SYNC_TOOL_NAMES.listFiles,
  "List the live files of a project the current user can view, with id, path, kind, size, and purpose; search by name, path, or purpose. Keywords: files, assets, logo, fonts, images, brand book, reuse, import from another project. Take source_project_id from list_available_projects or a /projects/<uuid> link, pick the file ids the user wants, then call copy_project_files.",
  LIST_PROJECT_FILES_TOOL_SCHEMA,
  (args) => runBrokerTool(PROJECT_FILE_SYNC_TOOL_NAMES.listFiles, args),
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
  async (args) => {
    try {
      const res = await broker(PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles, args);
      if (!res.ok) return text(res.body, true);
      const body = res.body as { files?: unknown; skipped?: unknown };
      const files = parseBrokerFiles(body.files);
      const written = await writeFiles(TASK_CWD, files, args.conflict_strategy ?? "rename");
      return text({
        copied: written.written,
        skipped: [...toSkipped(body.skipped), ...written.skipped],
        note: "Copied files are now workspace-local. Use these paths in generated output; post-turn sync mirrors them into the destination project.",
      });
    } catch (error) {
      return text(
        {
          error: "project_files_broker_unavailable",
          message: projectFilesNoAnswerMessage(error, PROJECT_FILE_SYNC_TOOL_NAMES.copyFiles),
        },
        true,
      );
    }
  },
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree,
  "List this project's live folders and files with their ids, names, parent folders, and fingerprints. Read-only. Keywords: files, folders, project tree, what's in the project, find a file, organize, tidy up, clean up. Call it fresh before moving, renaming, or deleting: file rows carry the exact size/hash/version fingerprint delete_file requires; folder rows carry the fingerprint of everything inside them, required by delete_folder.",
  {},
  () => runBrokerTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.listTree, {}),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles,
  "List one page of recently deleted files and folders in this project, newest first, each with whether it can still be restored; deletions stay restorable for 30 days. Keywords: trash, recently deleted, deleted files, undo delete, recover, restore. File rows go to restore_file; deletedFolders holds the folders removed by delete_folder, which restore_folder brings back. Pass nextCursor as cursor to continue beyond the first page.",
  LIST_DELETED_FILES_TOOL_SCHEMA,
  (args) => runBrokerTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.listDeletedFiles, args),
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
    (args) => runBrokerTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.createFolder, args),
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
    (args) => runBrokerMoveTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFiles, args),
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
    (args) => runBrokerMoveTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.moveFolder, args),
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
    (args) => runBrokerMoveTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.renameItem, args),
  ),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFile,
  "Delete one file from this project's Files; it stays restorable for 30 days through list_deleted_files and restore_file. Keywords: delete, remove, trash, clean up. Pass the exact fingerprint from a fresh list_project_tree; a file changed since is refused. Delete only a file the user explicitly approved deleting; if you picked it yourself, ask first. Afterwards tell them it can be restored. A file under a path the project ignores is removed from Files only: its copy on the project disk stays, so no disk space is freed.",
  PROJECT_FILE_DELETE_TOOL_SCHEMA,
  async (args) => mutateWorkspaceFile("delete", args),
);

server.tool(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFile,
  "Restore one deleted file to its original identity, folder, name, version, and workspace path; deleted parent folders come back with it. Keywords: restore, undo delete, undelete, recover, trash, recently deleted. Take fileId and deletedAt from a list_deleted_files row whose restoreAvailable is true. Never overwrites or renames a collision.",
  PROJECT_FILE_RESTORE_TOOL_SCHEMA,
  async (args) => mutateWorkspaceFile("restore", args),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder,
    "Delete one folder together with every file and subfolder inside it, in one call; restore_folder brings it back within 30 days. Keywords: delete folder, remove, trash, clean up. Pass folder_id and fingerprint from a fresh list_project_tree; a folder whose contents changed since is refused. Delete only a folder the user explicitly approved deleting; if you picked it yourself, ask first. Afterwards tell them it can be restored.",
    PROJECT_FOLDER_DELETE_TOOL_SCHEMA,
    (args) => runBrokerTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.deleteFolder, args),
  ),
);

organizeTools.set(
  PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
  server.tool(
    PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder,
    "Restore one folder deletion from deletedFolders, with exactly the files and subfolders that delete removed; files deleted on their own before stay deleted. Keywords: restore folder, undo delete, undelete, recover, trash, recently deleted. Take folderId and deletedAt from that deletedFolders row of list_deleted_files. Refuses instead of overwriting when the folder was deleted again since, the parent folder is deleted, a live item already uses the folder's name, or 30 days have passed.",
    PROJECT_FOLDER_RESTORE_TOOL_SCHEMA,
    (args) => runBrokerTool(PROJECT_FILE_ORGANIZE_TOOL_NAMES.restoreFolder, args),
  ),
);

interface BrokerFile {
  fileId: string;
  sourceName: string;
  suggestedPath: string;
  mimeType: string;
  sizeBytes: number;
  content: Uint8Array;
}

interface PreparedMutationBody {
  fileId: string;
  workspacePath: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  contentBase64?: string;
  authorization: { operationId: string; receipt: string };
}

export async function mutateWorkspaceFile(
  operation: "delete" | "restore",
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const prepareAction =
    operation === "delete"
      ? PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareDeleteFile
      : PROJECT_FILE_INTERNAL_ACTION_NAMES.prepareRestoreFile;
  const commitAction =
    operation === "delete"
      ? PROJECT_FILE_INTERNAL_ACTION_NAMES.commitDeleteFile
      : PROJECT_FILE_INTERNAL_ACTION_NAMES.commitRestoreFile;
  // The call in flight when the client stopped waiting: only the commit changes the project.
  let inFlight: string = prepareAction;
  try {
    const preparedResponse = await broker(prepareAction, args);
    if (!preparedResponse.ok) return text(preparedResponse.body, true);
    const prepared = parsePreparedMutation(preparedResponse.body, operation);
    inFlight = commitAction;
    const committed = await broker(commitAction, {
      ...args,
      operation_id: prepared.authorization.operationId,
      receipt: prepared.authorization.receipt,
    });
    return text(committed.body, !committed.ok);
  } catch (error) {
    return text(
      { error: "project_files_broker_unavailable", message: projectFilesNoAnswerMessage(error, inFlight) },
      true,
    );
  }
}

function parsePreparedMutation(raw: unknown, operation: "delete" | "restore"): PreparedMutationBody {
  if (!raw || typeof raw !== "object") throw new Error("bad project file prepare response");
  const row = raw as Record<string, unknown>;
  if (
    typeof row.fileId !== "string" ||
    (row.workspacePath !== null && typeof row.workspacePath !== "string") ||
    (row.sizeBytes !== null && typeof row.sizeBytes !== "number") ||
    (row.sha256 !== null && typeof row.sha256 !== "string") ||
    !row.authorization ||
    typeof row.authorization !== "object" ||
    typeof (row.authorization as Record<string, unknown>).operationId !== "string" ||
    typeof (row.authorization as Record<string, unknown>).receipt !== "string" ||
    (operation === "restore" && row.workspacePath !== null && typeof row.contentBase64 !== "string")
  ) {
    throw new Error("bad project file prepare response");
  }
  return {
    fileId: row.fileId,
    workspacePath: row.workspacePath as string | null,
    sizeBytes: row.sizeBytes as number | null,
    sha256: row.sha256 as string | null,
    authorization: row.authorization as { operationId: string; receipt: string },
    ...(typeof row.contentBase64 === "string" ? { contentBase64: row.contentBase64 } : {}),
  };
}

function parseBrokerFiles(raw: unknown): BrokerFile[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): BrokerFile[] => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (
      typeof row.file_id !== "string" ||
      typeof row.source_name !== "string" ||
      typeof row.suggested_path !== "string" ||
      typeof row.mime_type !== "string" ||
      typeof row.size_bytes !== "number" ||
      typeof row.content_base64 !== "string"
    ) {
      return [];
    }
    const content = Buffer.from(row.content_base64, "base64");
    if (content.byteLength !== row.size_bytes) return [];
    return [
      {
        fileId: row.file_id,
        sourceName: row.source_name,
        suggestedPath: row.suggested_path,
        mimeType: row.mime_type,
        sizeBytes: row.size_bytes,
        content: new Uint8Array(content),
      },
    ];
  });
}

async function writeFiles(
  cwdPath: string,
  files: readonly BrokerFile[],
  conflictStrategy: "rename" | "overwrite" | "skip",
): Promise<{
  written: Array<{ fileId: string; sourceName: string; path: string; mimeType: string; sizeBytes: number }>;
  skipped: Array<{ fileId: string; name?: string; reason: string }>;
}> {
  const root = resolve(cwdPath);
  const written: Array<{ fileId: string; sourceName: string; path: string; mimeType: string; sizeBytes: number }> = [];
  const skipped: Array<{ fileId: string; name?: string; reason: string }> = [];
  for (const file of files) {
    const relPath = normalizeWorkspacePath(file.suggestedPath);
    if (!relPath) {
      skipped.push({ fileId: file.fileId, name: file.sourceName, reason: "unsafe_destination_path" });
      continue;
    }
    const finalPath = await resolveConflict(root, relPath, conflictStrategy);
    if (!finalPath) {
      skipped.push({ fileId: file.fileId, name: file.sourceName, reason: "already_exists" });
      continue;
    }
    const abs = resolve(root, finalPath);
    if (!isPathInside(root, abs)) {
      skipped.push({ fileId: file.fileId, name: file.sourceName, reason: "unsafe_destination_path" });
      continue;
    }
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, file.content);
    written.push({
      fileId: file.fileId,
      sourceName: file.sourceName,
      path: finalPath,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
    });
  }
  return { written, skipped };
}

function normalizeWorkspacePath(raw: string): string | null {
  const trimmed = raw.trim().replaceAll("\\", "/").replace(/^\/+/, "");
  if (!trimmed) return null;
  const parts = trimmed.split("/").filter(Boolean);
  if (parts.some((part) => part === "." || part === ".." || part.includes("\0") || part.startsWith("."))) return null;
  return parts.join("/");
}

async function resolveConflict(
  root: string,
  relPath: string,
  strategy: "rename" | "overwrite" | "skip",
): Promise<string | null> {
  if (strategy === "overwrite") return relPath;
  if (!(await exists(join(root, relPath)))) return relPath;
  if (strategy === "skip") return null;
  const dir = dirname(relPath);
  const base = relPath.split("/").at(-1) ?? "file";
  const ext = extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; i <= 999; i += 1) {
    const next = `${dir === "." ? "" : `${dir}/`}${stem} (${i})${ext}`;
    if (!(await exists(join(root, next)))) return next;
  }
  return null;
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, fsConstants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function hasError(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && "error" in body);
}

/**
 * The plain answers of a move back's `name_taken` skips: each one is a file the
 * move back did not undo.
 */
function takenNameMessages(body: unknown): string[] {
  const skipped = body && typeof body === "object" ? (body as { skipped?: unknown }).skipped : undefined;
  if (!Array.isArray(skipped)) return [];
  return skipped.flatMap((entry): string[] => {
    if (!entry || typeof entry !== "object") return [];
    const { reason, message } = entry as { reason?: unknown; message?: unknown };
    if (reason !== MOVE_FILES_NAME_TAKEN_REASON) return [];
    return [typeof message === "string" && message.length > 0 ? message : MOVE_FILES_NAME_TAKEN_REASON];
  });
}

/** The broker's own message for a refused call, when it gave one. */
function bodyMessages(body: unknown): string[] {
  const message = body && typeof body === "object" ? (body as { message?: unknown }).message : undefined;
  return typeof message === "string" && message.length > 0 ? [message] : [];
}

function toSkipped(raw: unknown): Array<{ fileId: string; name?: string; reason: string }> {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): Array<{ fileId: string; name?: string; reason: string }> => {
    if (!item || typeof item !== "object") return [];
    const row = item as Record<string, unknown>;
    if (typeof row.fileId === "string" && typeof row.reason === "string") {
      return [{ fileId: row.fileId, name: typeof row.name === "string" ? row.name : undefined, reason: row.reason }];
    }
    if (typeof row.file_id === "string" && typeof row.reason === "string") {
      return [{ fileId: row.file_id, name: typeof row.name === "string" ? row.name : undefined, reason: row.reason }];
    }
    return [];
  });
}

withholdProjectFileOrganizeTools(organizeTools, parseProjectFilesTreeMode(process.env[PROJECT_FILES_TREE_MODE_ENV]));

if (import.meta.main) {
  const transport = new StdioServerTransport();
  server.connect(transport).catch((err) => {
    console.error("[mcp-project-files-client] failed to connect:", err);
    process.exit(1);
  });
  console.error("[mcp-project-files-client] ready");
}

export { server as mcpProjectFilesClientServer };
