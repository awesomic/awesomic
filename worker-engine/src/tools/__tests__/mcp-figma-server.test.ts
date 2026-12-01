/**
 * Wire-level cover for the LIVE figma MCP server (`mcp-figma.ts`).
 *
 * `mcp-figma-payloads.test.ts` only proves the extracted payload builders set
 * `isError`. It cannot catch a handler that stops calling them: `isError` is
 * optional on the MCP SDK's `CallToolResult`, so a bare `{ content: [...] }`
 * returned from a registered tool still typechecks. This file closes that gap
 * by driving the real registered handlers over a real MCP transport and
 * asserting `isError` on the protocol result — the exact field the provider
 * maps onto `tool_result.is_error` and `agent_messages.content->>'isError'`,
 * which is what the admin error KPI counts.
 *
 * No DB, Redis, or Figma API is reachable on any path exercised here:
 * target-resolution failures return before the pool is touched, and
 * `loadTeamToken()` reads only `FIGMA_OAUTH_TOKEN` and never touches the
 * pool — there is no team PAT lookup.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// mcp-figma.ts locks its scope at module scope (`requireEnv` x3) and memoizes
// the credential lookup, so the environment has to be settled before the module
// is evaluated — hence the dynamic import below rather than a static one.
process.env.FIGMA_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
process.env.FIGMA_TEAM_ID = "22222222-2222-4222-8222-222222222222";
process.env.FIGMA_ACTOR_USER_ID = "33333333-3333-4333-8333-333333333333";
delete process.env.FIGMA_OAUTH_TOKEN;

const { mcpFigmaServer } = await import("../mcp-figma");

const FIGMA_URL = "https://www.figma.com/design/abcdefghijklmnop1234/Sample";
const FIGMA_URL_WITH_NODE = `${FIGMA_URL}?node-id=12-34`;

// mcpFigmaServer is the module's single live server instance and holds one
// transport at a time, so the whole file shares one connection. Reconnecting
// per test would turn the first failure into a cascade of "already connected"
// errors and hide which assertion actually broke.
let client: Client;

beforeAll(async () => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "mcp-figma-server-test", version: "0" });
  await Promise.all([client.connect(clientTransport), mcpFigmaServer.connect(serverTransport)]);
});

afterAll(async () => {
  await client.close();
});

/** `callTool` returns a compatibility union, so narrow the payload here. */
function errorCode(result: unknown): string {
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) {
    throw new Error("expected MCP content result");
  }
  const content: unknown = result.content[0];
  if (!content || typeof content !== "object" || !("text" in content) || typeof content.text !== "string") {
    throw new Error("expected MCP text content");
  }
  return (JSON.parse(content.text) as { error?: string }).error ?? "";
}

describe("figma MCP server — live handlers report failures as MCP errors", () => {
  test("registers the three figma tools", async () => {
    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([
      "figma_export_frame",
      "figma_get_file",
      "figma_list_frames",
    ]);
  });

  test("a call with no target is an MCP error", async () => {
    const result = await client.callTool({ name: "figma_list_frames", arguments: {} });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe("figma_target_missing");
  });

  test("an unusable Figma link is an MCP error", async () => {
    const result = await client.callTool({ name: "figma_list_frames", arguments: { url: "https://example.com/x" } });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe("figma_url_invalid");
  });

  test("an export with no resolvable node ids is an MCP error", async () => {
    const result = await client.callTool({ name: "figma_export_frame", arguments: { url: FIGMA_URL } });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe("figma_node_ids_missing");
  });

  // The missing-credential branch is the one a payload-module test cannot
  // reach: each handler calls figmaPatMissingPayload() itself, so a handler
  // that stopped doing so would still compile and still pass that test.
  test.each([
    ["figma_list_frames", FIGMA_URL],
    ["figma_get_file", FIGMA_URL],
    ["figma_export_frame", FIGMA_URL_WITH_NODE],
  ])("%s without a credential is an MCP error", async (name, url) => {
    const result = await client.callTool({ name, arguments: { url } });
    expect(result.isError).toBe(true);
    expect(errorCode(result)).toBe("figma_pat_missing");
  });
});
