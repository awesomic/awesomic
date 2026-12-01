/**
 * Stable failure codes for Studio's workspace-file MCP tools.
 *
 * A failed MCP tool call reaches the admin Errors page as an `error_events`
 * row whose `structured_cause` is always NULL (`api/routes/admin-errors.ts`
 * only fills that column for synthetic worker error rows), so the only thing
 * `ERROR_CAUSE_SQL` can classify is the tool's own error payload text. While
 * every catch site answered with `JSON.stringify({ error: error.message })`,
 * that text was a human sentence with a path in it and the failure landed in
 * `other` — see the preserved production sample in `admin-error-causes.test.ts`.
 *
 * The fix is the one already used by `mcp-figma.ts`
 * (`figma_file_not_found`, `figma_api_error`) and `mcp-project-files-client.ts`
 * (`project_files_broker_unavailable`, `workspace_mirror_conflict`): the error
 * names its own kind, and the payload carries that name next to the unchanged
 * human message.
 *
 * Two rules keep the codes safe to classify on:
 *   - A code is an enum member. Caller data is never interpolated into it, so
 *     a code can never carry a path, id, or prompt fragment into the admin UI.
 *   - A code is only emitted when the thrown error declares one. An unrecognised
 *     failure keeps the exact pre-existing `{ error: message }` payload rather
 *     than being guessed into a bucket it may not belong to — the same reason
 *     `admin-error-causes.ts` reversed its "file not found" widening.
 */

/** Every code the workspace-file MCP tools may put on the wire. */
export const MCP_TOOL_ERROR_CODES = Object.freeze([
  /** The MCP was spawned without its server-derived workspace root. */
  "workspace_root_unset",
  /** Workspace confinement refused the agent-supplied path. */
  "workspace_path_rejected",
  /** The file the quality gate was asked to score does not exist or is not a regular file. */
  "quality_target_missing",
] as const);

export type McpToolErrorCode = (typeof MCP_TOOL_ERROR_CODES)[number];

const CODE_SET: ReadonlySet<string> = new Set(MCP_TOOL_ERROR_CODES);

/** Implemented by errors that name their own failure kind for the MCP wire. */
export interface CodedMcpToolError {
  readonly code: McpToolErrorCode;
}

export type McpToolErrorPayload = { error: string } | { error: McpToolErrorCode; message: string };

/**
 * The declared code an error carries, or null.
 *
 * Validated against the frozen set rather than trusted: `code` is a common
 * property name (Node's `ErrnoException` uses it for `ENOENT`), so an
 * unrelated error must not be able to smuggle an arbitrary string onto the
 * wire as if it were part of this taxonomy.
 */
export function mcpToolErrorCode(error: unknown): McpToolErrorCode | null {
  if (!error || typeof error !== "object") return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && CODE_SET.has(code) ? (code as McpToolErrorCode) : null;
}

/**
 * Build the wire payload for a failed MCP tool call.
 *
 * The human message is preserved exactly as it was; the code is added beside
 * it. When the error declares no code the payload is byte-identical to the one
 * this helper replaced, so nothing is reclassified on a guess.
 */
export function mcpToolErrorPayload(error: unknown, fallbackMessage: string): McpToolErrorPayload {
  const message = error instanceof Error && error.message ? error.message : fallbackMessage;
  const code = mcpToolErrorCode(error);
  return code === null ? { error: message } : { error: code, message };
}
