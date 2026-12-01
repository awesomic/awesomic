import { describe, expect, test } from "bun:test";
import { listMcpTools } from "./list-mcp-tools.ts";

// Both servers read their spawn scope once, at import; lend them one for the
// import and put the environment back so no other test inherits it.
const scope = {
  TEMPLATES_RAG_BROKER_URL: "https://studio.example/proxy/templates-rag",
  TEMPLATES_RAG_BROKER_TOKEN: "scoped",
  RAG_TEMPLATES_RUN_ID: "11111111-2222-4333-8444-555555555555",
  RAG_TEMPLATES_PHASE: "agent_turn",
  RAG_TEMPLATES_ROLE: "agent",
  OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY ?? "test-key",
};
const previous = Object.fromEntries(Object.keys(scope).map((key) => [key, process.env[key]]));
Object.assign(process.env, scope);
const { mcpTemplatesRagClientServer, templatesRagToolResult } = await import("../mcp-templates-rag-client.ts");
const { mcpTemplatesRagServer } = await import("../mcp-templates-rag.ts");
for (const [key, value] of Object.entries(previous)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

const NGINX_502 =
  "<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>\r\n<center><h1>502 Bad Gateway</h1></center>\r\n<hr><center>nginx</center>\r\n</body>\r\n</html>\r\n";
const html = (status: number) => ({ ok: status < 400, status, headers: new Headers({ "content-type": "text/html" }) });
const json = (status: number) => ({
  ok: status < 400,
  status,
  headers: new Headers({ "content-type": "application/json" }),
});
const parsed = (result: { content: { text: string }[] }) => JSON.parse(result.content[0]?.text ?? "{}");

describe("templates RAG tool result", () => {
  test("a gateway's HTML 502 page is named for the agent, not pasted", () => {
    const result = templatesRagToolResult("pricing page", html(502), NGINX_502);

    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).not.toContain("<html>");
    expect(parsed(result)).toEqual({
      query: "pricing page",
      results: [],
      error: "templates_broker_unavailable",
      message: "The service answered HTTP 502 with an HTML page (text/html) instead of JSON.",
    });
  });

  test("an HTML page with a success status is an error too, not forwarded as the result", () => {
    const result = templatesRagToolResult("pricing page", html(200), "<!DOCTYPE html><html></html>");

    expect(result.isError).toBe(true);
    expect(parsed(result).message).toBe("The service answered HTTP 200 with an HTML page (text/html) instead of JSON.");
  });

  test("a JSON null with a success status is a named error, not a crash", () => {
    const result = templatesRagToolResult("q", json(200), "null");

    expect(result.isError).toBe(true);
    expect(parsed(result).message).toBe(
      "The service answered HTTP 200 with JSON null (application/json) instead of a JSON object: null",
    );
  });

  test("the host's JSON answer is forwarded as sent, flagged when it carries an error", () => {
    const ok = '{"query":"q","results":[{"id":"t1"}]}';
    expect(templatesRagToolResult("q", json(200), ok)).toEqual({ content: [{ type: "text", text: ok }] });

    const limited = '{"query":"q","results":[],"error":"rate_limited"}';
    expect(templatesRagToolResult("q", json(200), limited).isError).toBe(true);
  });
});

/**
 * Agents in Vercel Sandbox load the client; host agents load the host server.
 * Each keeps its own inline copy of the description and schema, so the two
 * listings are compared to keep the agent's view identical on both.
 */
describe("search_templates_rag: the sandbox client copy matches the host copy", () => {
  test("both copies list the same tool, description and input schema", async () => {
    const hostTools = await listMcpTools(mcpTemplatesRagServer);
    const clientTools = await listMcpTools(mcpTemplatesRagClientServer);

    expect(hostTools.map((tool) => tool.name)).toEqual(["search_templates_rag"]);
    expect(clientTools).toEqual(hostTools);
  });
});
