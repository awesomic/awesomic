/**
 * Per-call telemetry for user-installed MCP connectors.
 *
 * Installed connectors are attached to the provider CLI as remote MCP servers,
 * so the worker never proxies an individual call: the only place a connector
 * invocation is observable is the turn's own event stream. This extractor pairs
 * each `mcp__tool_*` tool_use with its tool_result by `toolUseId` and reports
 * the outcome the admin dashboards read out of `mcp_usage_events`
 * (`success = false OR error_code IS NOT NULL`).
 *
 * It decides namespace membership only. Attributing a call to one installed
 * connector needs the server keys the turn resolved, which live at the write
 * site, so the full runtime tool name is carried through untouched.
 *
 * Deliberately bounded: nothing derived from the connector's response body is
 * carried out of this module. A third-party tool result can contain customer
 * data or secrets, so the outcome is reduced to a fixed error code, and
 * `redacted_summary` is left unset rather than filled with vendor text.
 */

import { isInstalledConnectorToolName } from "@/agent/mcp-runtime-merge.ts";

/** `mcp_usage_events.operation` for one observed connector tool invocation. */
export const MCP_TOOL_CALL_OPERATION = "tool_call";
/** `mcp_usage_events.error_code` for a connector call the provider reported as failed. */
export const MCP_TOOL_CALL_FAILED_ERROR_CODE = "mcp_tool_call_failed";

export interface ExtractedConnectorCall {
  /**
   * Full runtime tool name, as it appears in the transcript. Which connector
   * owns it is settled by `recordMcpToolCallUsage` against the server keys the
   * turn actually resolved — this module cannot split the name on its own.
   */
  toolName: string;
  operation: typeof MCP_TOOL_CALL_OPERATION;
  success: boolean;
  errorCode?: typeof MCP_TOOL_CALL_FAILED_ERROR_CODE;
  durationMs: number;
}

export interface McpConnectorCallExtractorOptions {
  /** Injectable clock; the turn stream carries no wall-clock timestamps. */
  now?: () => number;
}

/** Accepts any event envelope; the content shape is narrowed at runtime. */
interface EnvelopeLike {
  content: unknown;
}

export function createMcpConnectorCallExtractor(options: McpConnectorCallExtractorOptions = {}) {
  const now = options.now ?? Date.now;
  const openCalls = new Map<string, { toolName: string; startedAtMs: number }>();

  return {
    /** Observe one event envelope; returns a connector call once it settles. */
    observe(env: EnvelopeLike): ExtractedConnectorCall | null {
      const content = env.content;
      if (!content || typeof content !== "object") return null;
      const c = content as Record<string, unknown>;
      const toolUseId = c.toolUseId;
      if (typeof toolUseId !== "string") return null;

      if (c.type === "tool_use") {
        const toolName = c.toolName;
        if (typeof toolName !== "string") return null;
        if (!isInstalledConnectorToolName(toolName)) return null;
        openCalls.set(toolUseId, { toolName, startedAtMs: now() });
        return null;
      }

      if (c.type !== "tool_result") return null;
      const open = openCalls.get(toolUseId);
      if (!open) return null;
      openCalls.delete(toolUseId);
      const success = c.isError !== true;
      return {
        toolName: open.toolName,
        operation: MCP_TOOL_CALL_OPERATION,
        success,
        ...(success ? {} : { errorCode: MCP_TOOL_CALL_FAILED_ERROR_CODE }),
        durationMs: Math.max(0, now() - open.startedAtMs),
      };
    },
  };
}
