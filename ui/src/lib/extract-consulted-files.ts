/**
 * Pure helper: pull consulted file_ids out of MCP `project_files.*` tool
 * events (T3.3 / FINAL-PLAN §1.2 #3). Used by the FilesConsultedChip and
 * by the live aggregator that feeds `consulted-store`.
 *
 * Recognised input shapes (the MCP server uses different field names per
 * tool, so we accept the common synonyms):
 *   - `file_id: "<uuid>"`              — single-file calls (read, get_metadata)
 *   - `fileId: "<uuid>"`               — same, after SSE camelization boundary
 *   - `file_ids: ["<uuid>", ...]`      — multi-file calls (read_multiple)
 *   - `fileIds: ["<uuid>", ...]`       — same, after SSE camelization boundary
 *   - `ids: ["<uuid>", ...]`           — listing-style calls
 *
 * `list_project_files` doesn't return file IDs in its INPUT (it lists),
 * so it intentionally contributes nothing. Output-side parsing is a v1.5
 * concern — the chip says "consulted" not "listed", and listing without
 * subsequent reads doesn't count as a consultation.
 */

const PROJECT_FILES_TOOL_PREFIX = "project_files";

export interface ConsultedToolEvent {
  type: string;
  payload: {
    action?: string;
    name?: string;
    input?: Record<string, unknown> | undefined;
  };
}

export function isProjectFilesTool(name: string | undefined): boolean {
  if (typeof name !== "string") return false;
  // MCP tool names typically render as `mcp__<server>__<tool>` or
  // `<server>.<tool>` — accept both shapes.
  return (
    name.startsWith(`${PROJECT_FILES_TOOL_PREFIX}.`) ||
    name.startsWith(`mcp__${PROJECT_FILES_TOOL_PREFIX}__`) ||
    name === PROJECT_FILES_TOOL_PREFIX
  );
}

function pushIdsFromValue(out: Set<string>, value: unknown): void {
  if (typeof value === "string" && value.length > 0) out.add(value);
  else if (Array.isArray(value)) {
    for (const v of value) if (typeof v === "string" && v.length > 0) out.add(v);
  }
}

export function extractConsultedFileIdsFromInput(input: Record<string, unknown> | undefined): string[] {
  if (!input) return [];
  const out = new Set<string>();
  pushIdsFromValue(out, input.file_id);
  pushIdsFromValue(out, input.fileId);
  pushIdsFromValue(out, input.file_ids);
  pushIdsFromValue(out, input.fileIds);
  pushIdsFromValue(out, input.ids);
  return [...out];
}

export function extractConsultedFileIds(events: Iterable<ConsultedToolEvent>): string[] {
  const out = new Set<string>();
  for (const event of events) {
    if (event.type !== "tool") continue;
    if (event.payload.action !== "call") continue;
    if (!isProjectFilesTool(event.payload.name)) continue;
    for (const id of extractConsultedFileIdsFromInput(event.payload.input)) out.add(id);
  }
  return [...out];
}
