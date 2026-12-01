/**
 * Pure target resolution for the figma MCP tools (mcp-figma.ts).
 *
 * Tools accept either an attached project file (`file_id` =
 * project_files.id) or any figma.com file/design/proto/board link
 * (`url`). This module owns every decision the tool handlers make about
 * that input so the branching is unit-testable without booting the MCP
 * server (same split as mcp-figma-export-cache.ts).
 */

import { canonicalFigmaUrl, parseFigmaUrl } from "@/integrations/figma-client.ts";

export interface FigmaTargetInput {
  file_id?: string | undefined;
  url?: string | undefined;
}

export type FigmaTargetResolution =
  | { kind: "file_id"; fileId: string }
  | { kind: "url"; fileKey: string; nodeId: string | null; sourceUrl: string }
  | { kind: "error"; error: "figma_target_missing" | "figma_url_invalid"; message: string };

/**
 * Decide what a tool call targets. `file_id` wins when both are given —
 * it is the stronger claim (an attached, project-scoped reference).
 */
export function resolveFigmaTarget(input: FigmaTargetInput): FigmaTargetResolution {
  if (input.file_id) return { kind: "file_id", fileId: input.file_id };
  const url = input.url?.trim();
  if (!url) {
    return {
      kind: "error",
      error: "figma_target_missing",
      message:
        "Pass either file_id (a project_files.id for an attached Figma reference) or url (a figma.com file/design/proto/board link).",
    };
  }
  const parts = parseFigmaUrl(url);
  if (!parts) {
    return {
      kind: "error",
      error: "figma_url_invalid",
      message:
        "Not a recognizable Figma URL. Accepted forms: https://www.figma.com/(file|design|proto|board)/<file-key>/...",
    };
  }
  return {
    kind: "url",
    fileKey: parts.fileKey,
    nodeId: normalizeFigmaNodeId(parts.nodeId),
    sourceUrl: canonicalFigmaUrl(parts),
  };
}

/**
 * Figma URLs deep-link with `node-id=12-34`; the REST API wants `12:34`.
 * project_files.metadata.node_id stores the raw URL form, so both the
 * url and file_id paths need this.
 */
export function normalizeFigmaNodeId(raw: string | null): string | null {
  if (!raw) return null;
  return raw.replace("-", ":");
}

/**
 * Node ids for figma_export_frame: explicit `node_ids` win; otherwise
 * fall back to the target's own node-id (url deep-link or the stored
 * metadata.node_id of an attached file). Explicit ids are normalized
 * too — agents echo the dash form straight from pasted URLs. Null
 * means the caller must list frames first.
 */
export function resolveExportNodeIds(explicit: string[] | undefined, targetNodeId: string | null): string[] | null {
  if (explicit && explicit.length > 0) return explicit.map((id) => normalizeFigmaNodeId(id) ?? id);
  const fallback = normalizeFigmaNodeId(targetNodeId);
  return fallback ? [fallback] : null;
}
