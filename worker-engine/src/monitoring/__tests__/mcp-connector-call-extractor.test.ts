import { describe, expect, test } from "bun:test";
import {
  createMcpConnectorCallExtractor,
  MCP_TOOL_CALL_FAILED_ERROR_CODE,
  MCP_TOOL_CALL_OPERATION,
} from "../mcp-connector-call-extractor.ts";

function toolUse(toolUseId: string, toolName: string) {
  return { content: { type: "tool_use", toolUseId, toolName, input: { query: "pricing" } } };
}

function toolResult(toolUseId: string, isError: boolean) {
  return { content: { type: "tool_result", toolUseId, isError, output: "connector returned 502" } };
}

describe("createMcpConnectorCallExtractor", () => {
  test("pairs a failed installed connector call with its tool use", () => {
    let nowMs = 1_000;
    const extractor = createMcpConnectorCallExtractor({ now: () => nowMs });

    expect(extractor.observe(toolUse("tu-1", "mcp__tool_docs__search"))).toBeNull();
    nowMs = 1_250;
    expect(extractor.observe(toolResult("tu-1", true))).toEqual({
      toolName: "mcp__tool_docs__search",
      operation: MCP_TOOL_CALL_OPERATION,
      success: false,
      errorCode: MCP_TOOL_CALL_FAILED_ERROR_CODE,
      durationMs: 250,
    });
  });

  test("records a successful connector call without an error code", () => {
    let nowMs = 5_000;
    const extractor = createMcpConnectorCallExtractor({ now: () => nowMs });

    extractor.observe(toolUse("tu-2", "mcp__tool_github_prs__list_pull_requests"));
    nowMs = 5_010;
    expect(extractor.observe(toolResult("tu-2", false))).toEqual({
      toolName: "mcp__tool_github_prs__list_pull_requests",
      operation: MCP_TOOL_CALL_OPERATION,
      success: true,
      durationMs: 10,
    });
  });

  test("reports a repeated-hyphen server key and a punctuated vendor tool name verbatim", () => {
    // The extractor decides only that a call is in the installed-connector
    // namespace. Which connector owns `tool_foo__bar` vs `tool_foo` is settled
    // where the turn's resolved server keys are known, not here.
    let nowMs = 2_000;
    const extractor = createMcpConnectorCallExtractor({ now: () => nowMs });

    extractor.observe(toolUse("tu-7", "mcp__tool_foo__bar__search-docs"));
    nowMs = 2_030;
    expect(extractor.observe(toolResult("tu-7", true))).toEqual({
      toolName: "mcp__tool_foo__bar__search-docs",
      operation: MCP_TOOL_CALL_OPERATION,
      success: false,
      errorCode: MCP_TOOL_CALL_FAILED_ERROR_CODE,
      durationMs: 30,
    });
  });

  test("ignores built-in Studio MCP tools and non-tool envelopes", () => {
    const extractor = createMcpConnectorCallExtractor();

    extractor.observe(toolUse("tu-3", "mcp__imagegen__generate_image"));
    expect(extractor.observe(toolResult("tu-3", true))).toBeNull();
    extractor.observe(toolUse("tu-4", "Read"));
    expect(extractor.observe(toolResult("tu-4", true))).toBeNull();
    expect(extractor.observe({ content: { type: "message", text: "hi" } })).toBeNull();
    expect(extractor.observe({ content: null })).toBeNull();
  });

  test("never emits a call for a tool result the turn never opened", () => {
    const extractor = createMcpConnectorCallExtractor();

    expect(extractor.observe(toolResult("tu-unknown", true))).toBeNull();
  });

  test("does not re-emit a call when a tool result id repeats", () => {
    const extractor = createMcpConnectorCallExtractor();

    extractor.observe(toolUse("tu-5", "mcp__tool_docs__search"));
    expect(extractor.observe(toolResult("tu-5", true))).not.toBeNull();
    expect(extractor.observe(toolResult("tu-5", true))).toBeNull();
  });

  test("clamps a non-monotonic clock to a non-negative duration", () => {
    let nowMs = 9_000;
    const extractor = createMcpConnectorCallExtractor({ now: () => nowMs });

    extractor.observe(toolUse("tu-6", "mcp__tool_docs__search"));
    nowMs = 8_000;
    expect(extractor.observe(toolResult("tu-6", false))?.durationMs).toBe(0);
  });
});
