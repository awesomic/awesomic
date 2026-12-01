import { z } from "zod/v4";

export const DEFAULT_DELETED_FILES_PAGE_SIZE = 50;
export const MAX_DELETED_FILES_PAGE_SIZE = 100;

/**
 * The page service clamps `limit` into range, so an over-cap value is admitted
 * rather than refused; the cap is stated in words because Codex hands its model
 * a schema without `maximum`.
 */
export const LIST_DELETED_FILES_TOOL_SCHEMA = {
  cursor: z.string().max(500).optional().describe("nextCursor from the previous page; omit for the first page."),
  limit: z
    .number()
    .int()
    .optional()
    .describe(
      `How many deletions to return. Default ${DEFAULT_DELETED_FILES_PAGE_SIZE}; at most ${MAX_DELETED_FILES_PAGE_SIZE} come back.`,
    ),
} as const;

/** Shared by host and in-sandbox MCP servers so destructive tool inputs cannot drift. */
export const PROJECT_FILE_DELETE_TOOL_SCHEMA = {
  file_id: z.string().uuid().describe("Exact file id (a UUID) from the fresh list_project_tree result."),
  name: z.string().min(1).max(120).describe("Exact name from the fresh list_project_tree result."),
  size_bytes: z
    .number()
    .int()
    .nonnegative()
    .nullable()
    .describe("Exact sizeBytes from the fresh list_project_tree result; null only when that row reports null."),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .nullable()
    .describe("Exact sha256 from the fresh list_project_tree result; null only when that row reports null."),
  current_version: z
    .number()
    .int()
    .positive()
    .nullable()
    .describe(
      "Exact currentVersion from the fresh list_project_tree result; never pass null when the row has a version.",
    ),
} as const;

export const PROJECT_FILE_RESTORE_TOOL_SCHEMA = {
  file_id: z.string().uuid().describe("Exact fileId (a UUID) from a list_deleted_files row."),
  expected_deleted_at: z.string().min(1).max(80).describe("Exact deletedAt from that same list_deleted_files row."),
} as const;

export const PROJECT_FOLDER_DELETE_TOOL_SCHEMA = {
  folder_id: z.string().uuid().describe("Exact folder id (a UUID) from the fresh list_project_tree result."),
  fingerprint: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .describe("Exact fingerprint of that folder from the fresh list_project_tree result."),
} as const;

export const PROJECT_FOLDER_RESTORE_TOOL_SCHEMA = {
  folder_id: z.string().uuid().describe("Exact folderId (a UUID) from a deletedFolders row of list_deleted_files."),
  expected_deleted_at: z.string().min(1).max(80).describe("Exact deletedAt from that same deletedFolders row."),
} as const;
