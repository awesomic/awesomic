import { z } from "zod/v4";

export const DEFAULT_PROJECTS_LIMIT = 10;
export const MAX_PROJECTS_LIMIT = 20;
export const DEFAULT_FILES_LIMIT = 50;
export const MAX_FILES_LIMIT = 100;

/**
 * Listing-tool inputs, shared by the host and in-sandbox Project Files MCP
 * servers so both lanes accept the same arguments.
 *
 * The listing service clamps `limit` into range and treats a blank search as
 * no search, so this boundary admits what the service already handles rather
 * than refusing it. Codex hands its model a schema without `maximum` or
 * `minLength`, and its agents routinely send `limit: 100` or `query: ""`.
 */
const searchSchema = (what: string) =>
  z.string().max(200).optional().describe(`Optional search by ${what}. At most 200 characters; empty means no filter.`);

const limitSchema = (fallback: number, max: number) =>
  z.number().int().optional().describe(`How many results to return. Default ${fallback}; at most ${max} come back.`);

export const LIST_AVAILABLE_PROJECTS_TOOL_SCHEMA = {
  query: searchSchema("project name, such as 'brand book'"),
  limit: limitSchema(DEFAULT_PROJECTS_LIMIT, MAX_PROJECTS_LIMIT),
} as const;

export const LIST_PROJECT_FILES_TOOL_SCHEMA = {
  source_project_id: z.string().uuid().describe("UUID of the source project, from list_available_projects."),
  query: searchSchema("file name, path, or purpose"),
  kind: z.string().max(40).optional().describe("Optional project_files.kind filter; empty means any kind."),
  limit: limitSchema(DEFAULT_FILES_LIMIT, MAX_FILES_LIMIT),
} as const;
