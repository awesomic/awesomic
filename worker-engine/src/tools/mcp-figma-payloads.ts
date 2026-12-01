/**
 * Pure failure payloads for the figma MCP tools (mcp-figma.ts).
 *
 * Every Figma tool failure is shaped here so the branching is unit-testable
 * without booting the MCP server (same split as mcp-figma-target.ts and
 * mcp-figma-export-cache.ts).
 */

import { FigmaApiError } from "@/integrations/figma-client.ts";

export type FigmaToolErrorResult = {
  content: Array<{ type: "text"; text: string }>;
  isError: true;
};

/**
 * Shape one Figma failure as an MCP error result.
 *
 * `isError` is not decoration: it rides the MCP result onto the persisted
 * `tool_result` envelope (`agent_messages.content->>'isError'`), which is the
 * only signal the admin error KPI and the chat-health page count
 * (`admin-errors.ts`, `admin-chat-health.ts`). A failure returned without it is
 * invisible to those measurements, so no Figma failure path may omit it.
 */
export function figmaErrorPayload(error: string, message: string): FigmaToolErrorResult {
  return { content: [{ type: "text", text: JSON.stringify({ error, message }) }], isError: true };
}

export function figmaPatMissingPayload(): FigmaToolErrorResult {
  return figmaErrorPayload(
    "figma_pat_missing",
    "No Figma credentials are available for this task. Connect the Figma Tool for this project (Tools → Figma), or a team admin can add a Personal Access Token in Team Settings → Figma.",
  );
}

export function figmaNotFoundPayload(fileId: string): FigmaToolErrorResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: "figma_file_not_found",
          file_id: fileId,
          message:
            "No Figma reference with that id exists in this project. Use list_project_files to find figma entries (metadata.source='figma'), or pass the figma.com link via the `url` parameter instead.",
        }),
      },
    ],
    isError: true,
  };
}

export function figmaApiErrorPayload(err: unknown): FigmaToolErrorResult {
  if (err instanceof FigmaApiError) {
    return {
      content: [
        { type: "text", text: JSON.stringify({ error: "figma_api_error", status: err.status, message: err.message }) },
      ],
      isError: true,
    };
  }
  return {
    content: [
      { type: "text", text: JSON.stringify({ error: "figma_unexpected_error", message: (err as Error).message }) },
    ],
    isError: true,
  };
}
