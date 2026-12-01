import { describe, expect, test } from "bun:test";
import { FigmaApiError } from "@/integrations/figma-client.ts";
import {
  type FigmaToolErrorResult,
  figmaApiErrorPayload,
  figmaErrorPayload,
  figmaNotFoundPayload,
  figmaPatMissingPayload,
} from "../mcp-figma-payloads.ts";

/**
 * The admin error KPI and the chat-health page only count a tool failure when
 * the persisted envelope satisfies `content->>'isError' = 'true'`
 * (admin-errors.ts, admin-chat-health.ts). That field is carried straight from
 * the MCP result's `isError`, so a Figma failure that omits it is silently
 * exempt from the error rate the founder tracks.
 */
function countedByErrorKpi(result: FigmaToolErrorResult): boolean {
  const persisted = { type: "tool_result", output: result.content, isError: Boolean(result.isError) };
  return String(persisted.isError) === "true";
}

function decode(result: FigmaToolErrorResult): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>;
}

describe("figma MCP failure payloads", () => {
  test("a generic target failure is an MCP error", () => {
    const payload = figmaErrorPayload("figma_target_missing", "pass file_id or url");
    expect(decode(payload).error).toBe("figma_target_missing");
    expect(payload.isError).toBe(true);
    expect(countedByErrorKpi(payload)).toBe(true);
  });

  test("a missing Figma credential is an MCP error", () => {
    const payload = figmaPatMissingPayload();
    expect(decode(payload).error).toBe("figma_pat_missing");
    expect(payload.isError).toBe(true);
    expect(countedByErrorKpi(payload)).toBe(true);
  });

  test("an unknown project reference is an MCP error", () => {
    const payload = figmaNotFoundPayload("55555555-5555-4555-8555-555555555555");
    expect(decode(payload)).toMatchObject({
      error: "figma_file_not_found",
      file_id: "55555555-5555-4555-8555-555555555555",
    });
    expect(payload.isError).toBe(true);
    expect(countedByErrorKpi(payload)).toBe(true);
  });

  test("an upstream Figma status failure is an MCP error carrying the status", () => {
    const payload = figmaApiErrorPayload(new FigmaApiError(403, "Invalid token"));
    expect(decode(payload)).toMatchObject({ error: "figma_api_error", status: 403 });
    expect(payload.isError).toBe(true);
    expect(countedByErrorKpi(payload)).toBe(true);
  });

  test("an unexpected throw is an MCP error", () => {
    const payload = figmaApiErrorPayload(new Error("socket hang up"));
    expect(decode(payload)).toMatchObject({ error: "figma_unexpected_error", message: "socket hang up" });
    expect(payload.isError).toBe(true);
    expect(countedByErrorKpi(payload)).toBe(true);
  });
});
