import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  SOMIC_STUDIO_DOCS_TOOL_NAMES,
  STUDIO_DOCS_MCP_SERVER,
  STUDIO_DOCS_TOOL_NAMES,
} from "../../agent/capabilities/studio-docs-tool";
import packJson from "../../docs-agent/generated/agent-pack.json";
import { AGENT_DOCS_QUERY_GUIDANCE, parseAgentDocsPack } from "../../docs-agent/pack";
import { DOCS_PILOT_CAPABILITY_IDS } from "../../docs-catalog/pilot";
import { createStudioDocsServer, studioDocsHandlers } from "../mcp-studio-docs";

function body(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) {
    throw new Error("expected MCP content result");
  }
  const content = result.content[0];
  if (
    !content ||
    typeof content !== "object" ||
    !("type" in content) ||
    content.type !== "text" ||
    !("text" in content) ||
    typeof content.text !== "string"
  ) {
    throw new Error("expected MCP text content");
  }
  return JSON.parse(content.text);
}

describe("Studio Docs MCP", () => {
  test("pins the root tool identities", () => {
    expect(STUDIO_DOCS_MCP_SERVER).toBe("studio_docs");
    expect(STUDIO_DOCS_TOOL_NAMES).toEqual({
      search: "search_docs",
      get: "get_doc",
      list: "list_capabilities",
    });
    expect(SOMIC_STUDIO_DOCS_TOOL_NAMES).toEqual([
      "mcp__studio_docs__search_docs",
      "mcp__studio_docs__get_doc",
      "mcp__studio_docs__list_capabilities",
    ]);
  });

  test("returns public bounded results with stable citations", async () => {
    const handlers = studioDocsHandlers(parseAgentDocsPack(packJson), "starter");
    const search = await handlers.search({ query: "landing page" });
    const get = await handlers.get({ id: "create-landing-page" });
    const list = await handlers.list();

    expect(search.isError).toBeUndefined();
    expect(JSON.stringify(body(search))).toContain("doc:create-landing-page");
    expect(body(get)).toMatchObject({
      id: "create-landing-page",
      citation: "doc:create-landing-page",
      availability: "available",
    });
    expect((body(list) as { documents: unknown[] }).documents).toHaveLength(DOCS_PILOT_CAPABILITY_IDS.length);
  });

  test("serves list, search, and get through the real MCP transport", async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "studio-docs-contract-test", version: "1.0.0" });
    const server = createStudioDocsServer(parseAgentDocsPack(packJson), "pro");
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);

      const tools = await client.listTools();
      expect(tools.tools.map(({ name }) => name).sort()).toEqual(
        ["get_doc", "list_capabilities", "search_docs"].sort(),
      );
      // The agent reads the accepted query shape before its first search, not only after a refusal.
      expect(tools.tools.find(({ name }) => name === "search_docs")?.description).toContain(AGENT_DOCS_QUERY_GUIDANCE);
      const search = await client.callTool({ name: "search_docs", arguments: { query: "landing page" } });
      const get = await client.callTool({ name: "get_doc", arguments: { id: "create-landing-page" } });
      const list = await client.callTool({ name: "list_capabilities", arguments: {} });
      expect(JSON.stringify(search.content)).toContain("doc:create-landing-page");
      expect(body(get)).toMatchObject({ id: "create-landing-page" });
      expect(body(list)).toMatchObject({ plan: "pro" });
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("maps invalid inputs to bounded error codes without echoing the input", async () => {
    const handlers = studioDocsHandlers(parseAgentDocsPack(packJson));
    const secretPath = "/Users/private/secret";
    const result = await handlers.search({ query: secretPath });

    expect(result.isError).toBe(true);
    expect(body(result)).toEqual({ error: "AGENT_DOCS_QUERY_INVALID", message: AGENT_DOCS_QUERY_GUIDANCE });
    expect(JSON.stringify(result)).not.toContain(secretPath);
  });

  test("runs a search for an error code that contains underscores", async () => {
    const handlers = studioDocsHandlers(parseAgentDocsPack(packJson));
    const result = await handlers.search({ query: "AMBIGUOUS_SITE_ASSETS delete page" });

    expect(result.isError).toBeUndefined();
    expect(body(result)).toMatchObject({ query: "AMBIGUOUS_SITE_ASSETS delete page" });
  });
});
