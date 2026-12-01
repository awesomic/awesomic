import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { isQuestionToolName } from "@/agent/next-turn-question-close.ts";
import type { AgentQuestionRuntime } from "@/agent/questions.ts";
import type { AgentSession } from "@/agent/session.ts";
import { runtimeConfigWithQuestionTool } from "@/queue/agent-runtime-tool-config.ts";
import { listMcpTools } from "../../../tools/__tests__/list-mcp-tools.ts";
import {
  createAgentQuestionMcpServer,
  SOMIC_QUESTION_TOOL,
  SOMIC_SUGGEST_CUSTOM_APP_TOOL,
  SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME,
  SUGGEST_CUSTOM_APP_TOOL_DESCRIPTION,
} from "../question-tool.ts";
import { CUSTOM_APP_NAME_MAX, suggestCustomApp, suggestCustomAppToolResult } from "../suggest-custom-app.ts";

const TASK_ID = "7b1d2c3e-4f50-4a61-8b72-93a4b5c6d7e8";
const ACME_URL = "https://api.acme.example/v1/mcp";

const base = { publicAppUrl: "https://studio.example.test", taskId: TASK_ID, name: "Acme Wiki", url: ACME_URL };

function linkParams(link: string): { url: URL; params: URLSearchParams } {
  const url = new URL(link);
  return { url, params: url.searchParams };
}

describe("suggestCustomApp builds the prefilled Add-app link statically", () => {
  test("a public https server becomes an /apps link carrying the name, the URL and the originating chat", () => {
    const result = suggestCustomApp(base);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const { url, params } = linkParams(result.link);
    expect(url.origin).toBe("https://studio.example.test");
    expect(url.pathname).toBe("/apps");
    expect(params.get("add_url")).toBe(ACME_URL);
    expect(params.get("add_name")).toBe("Acme Wiki");
    expect(params.get("return_to")).toBe(`/tasks/${TASK_ID}`);
    expect([...params.keys()].sort()).toEqual(["add_name", "add_url", "return_to"]);
  });

  test("a trailing slash on the public origin does not double the path, and the name is trimmed", () => {
    const result = suggestCustomApp({ ...base, publicAppUrl: "https://studio.example.test/", name: "  Acme Wiki  " });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.link.startsWith("https://studio.example.test/apps?")).toBe(true);
    expect(linkParams(result.link).params.get("add_name")).toBe("Acme Wiki");
  });

  test.each([
    ["http://api.acme.example/v1/mcp", "must start with https://"],
    ["https://localhost/mcp", "localhost"],
    ["https://127.0.0.1/mcp", "private or internal address"],
    ["https://10.0.0.8/mcp", "private or internal address"],
    ["https://user:pw@api.acme.example/mcp", "username or password"],
    ["not a url", "not a valid URL"],
    ["javascript:alert(1)", "must start with https://"],
  ])("refuses %s with one plain sentence", (url, fragment) => {
    const result = suggestCustomApp({ ...base, url });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.message).toContain(fragment);
  });

  test("the name must be present and at most the server's cap", () => {
    expect(suggestCustomApp({ ...base, name: "   " })).toEqual({ ok: false, message: "The app needs a name." });
    const long = suggestCustomApp({ ...base, name: "x".repeat(CUSTOM_APP_NAME_MAX + 1) });
    expect(long.ok).toBe(false);
    if (long.ok) return;
    expect(long.message).toContain(`${CUSTOM_APP_NAME_MAX} characters or fewer`);
    expect(suggestCustomApp({ ...base, name: "x".repeat(CUSTOM_APP_NAME_MAX) }).ok).toBe(true);
  });

  test("the tool result carries the link and tells the model it cannot add the app or take a key", () => {
    const text = suggestCustomAppToolResult("https://studio.example.test/apps?add_url=x");
    expect(text).toContain("https://studio.example.test/apps?add_url=x");
    expect(text).toContain("click Connect");
    expect(text).toContain("Sign in");
    expect(text).toContain("usable from their next message");
    expect(text).toContain("You cannot add it yourself");
    expect(text).toContain("Never ask for or pass API keys in chat");
  });
});

const runtime = { publicAppUrl: "https://studio.example.test" } as unknown as AgentQuestionRuntime;
const session = { id: "session-1", task_id: TASK_ID } as unknown as AgentSession;

async function callInMemory(server: McpServer, name: string, args: Record<string, unknown>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "suggest-custom-app-test", version: "1.0.0" });
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ type: string; text?: string }>;
    };
  } finally {
    await client.close();
    await server.close();
  }
}

function userServer(): McpServer {
  return createAgentQuestionMcpServer(runtime, session, new AbortController().signal).instance as McpServer;
}

describe("suggest_custom_app on the somic_user server", () => {
  test("is listed next to ask_user_question with a short description and no key argument", async () => {
    const tools = await listMcpTools(userServer());
    expect(tools.map((tool) => tool.name)).toEqual(["ask_user_question", SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME]);
    const tool = tools.find((candidate) => candidate.name === SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME);
    expect(tool?.description).toBe(SUGGEST_CUSTOM_APP_TOOL_DESCRIPTION);
    expect(SUGGEST_CUSTOM_APP_TOOL_DESCRIPTION.length).toBeLessThan(500);
    expect(SUGGEST_CUSTOM_APP_TOOL_DESCRIPTION).toContain("Never ask for or pass API keys in chat");
    expect(Object.keys(tool?.inputSchema.properties ?? {}).sort()).toEqual(["name", "url"]);
    // Codex drops schema keywords, so every bound is also said in words.
    expect(tool?.inputSchema.properties?.name?.description).toContain(`at most ${CUSTOM_APP_NAME_MAX} characters`);
    expect(tool?.inputSchema.properties?.url?.description).toMatch(/at most \d+ characters/);
  });

  test("a valid call returns the link for the session's own chat", async () => {
    const result = await callInMemory(userServer(), SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME, {
      name: "Acme Wiki",
      url: ACME_URL,
    });
    expect(result.isError).toBeFalsy();
    const text = result.content[0]?.text ?? "";
    expect(text).toContain(`return_to=%2Ftasks%2F${TASK_ID}`);
    expect(text).toContain("https://studio.example.test/apps?");
  });

  test("a refused URL comes back as a tool error the model can relay", async () => {
    const result = await callInMemory(userServer(), SOMIC_SUGGEST_CUSTOM_APP_TOOL_NAME, {
      name: "Local",
      url: "http://localhost:3000/mcp",
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe("Error: The server URL must start with https://.");
  });
});

describe("the host Claude lane allows the tool without treating it as a question", () => {
  test("runtimeConfigWithQuestionTool allows both somic_user tools", () => {
    const config = { provider: "claude", allowedTools: ["Read"], mcpServers: {} } as never;
    const out = runtimeConfigWithQuestionTool(config, runtime, session, new AbortController().signal);
    expect(out.allowedTools).toContain(SOMIC_QUESTION_TOOL);
    expect(out.allowedTools).toContain(SOMIC_SUGGEST_CUSTOM_APP_TOOL);
    expect(out.allowedTools).toContain("Read");
  });

  test("the suggest tool never closes a sandboxed provider after its result", () => {
    expect(SOMIC_SUGGEST_CUSTOM_APP_TOOL).toBe("mcp__somic_user__suggest_custom_app");
    expect(isQuestionToolName(SOMIC_SUGGEST_CUSTOM_APP_TOOL)).toBe(false);
    expect(isQuestionToolName(SOMIC_QUESTION_TOOL)).toBe(true);
  });
});
