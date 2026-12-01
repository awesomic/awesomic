import { describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { PROJECT_VM_SESSION_CEILING_MS } from "@/sandbox/timeout-deadline.ts";
import {
  filterAllowedTools,
  RemoteMcpProxy,
  remoteEndpointFromEnv,
  remoteMcpAllowedToolsFromEnv,
  remoteMcpHeadersFromEnv,
  unapprovedToolCallResult,
} from "../mcp-remote-proxy.ts";

describe("mcp-remote-proxy helpers", () => {
  test("builds headers from env references without exposing missing or invalid entries", () => {
    expect(
      remoteMcpHeadersFromEnv({
        SOMIC_REMOTE_MCP_HEADER_ENV_JSON: JSON.stringify({
          Authorization: "REMOTE_AUTH",
          "X-Api-Key": "REMOTE_API_KEY",
          "Bad Header": "REMOTE_BAD",
          Missing: "REMOTE_MISSING",
        }),
        REMOTE_AUTH: "Bearer token",
        REMOTE_API_KEY: "sk-live",
        REMOTE_BAD: "bad",
      }),
    ).toEqual({
      Authorization: "Bearer token",
      "X-Api-Key": "sk-live",
    });
  });

  test("parses allowed tools and filters tools/list results", () => {
    const allowed = remoteMcpAllowedToolsFromEnv({
      SOMIC_REMOTE_MCP_ALLOWED_TOOLS_JSON: JSON.stringify(["ordinal_search_content", 123, "ordinal_get_analytics"]),
    });

    expect([...allowed]).toEqual(["ordinal_search_content", "ordinal_get_analytics"]);
    expect(
      filterAllowedTools(
        {
          tools: [
            { name: "ordinal_create_post", inputSchema: { type: "object" } },
            { name: "ordinal_search_content", inputSchema: { type: "object" } },
          ],
        },
        allowed,
      ),
    ).toEqual({
      tools: [{ name: "ordinal_search_content", inputSchema: { type: "object" } }],
    });
  });

  test("validates remote endpoint env before the stdio server starts", () => {
    expect(remoteEndpointFromEnv({ SOMIC_REMOTE_MCP_ENDPOINT_URL: "https://app.tryordinal.com/mcp" })).toBe(
      "https://app.tryordinal.com/mcp",
    );
    expect(() => remoteEndpointFromEnv({})).toThrow("SOMIC_REMOTE_MCP_ENDPOINT_URL is required");
    expect(() => remoteEndpointFromEnv({ SOMIC_REMOTE_MCP_ENDPOINT_URL: "https://localhost/mcp" })).toThrow(
      "remote MCP endpoint blocked",
    );
  });

  test("returns an MCP error result for unapproved tool calls", () => {
    expect(unapprovedToolCallResult("ordinal_create_post")).toEqual({
      content: [{ type: "text", text: "Tool ordinal_create_post is not approved for this Somic turn." }],
      isError: true,
    });
  });
});

describe("RemoteMcpProxy host egress", () => {
  const publicLookup = (async () => [{ address: "93.184.216.34", family: 4 }]) as never;

  test("refuses an endpoint that resolves to a private address before any request", async () => {
    const requests: string[] = [];
    const proxy = new RemoteMcpProxy("https://mcp.example.com/mcp", {}, 1_000, {
      lookup: (async () => [{ address: "169.254.169.254", family: 4 }]) as never,
      fetch: async (input) => {
        requests.push(String(input));
        return new Response(null, { status: 500 });
      },
    });

    await expect(proxy.listTools({})).rejects.toThrow("private network address");
    expect(requests).toEqual([]);
    await proxy.close();
  });

  test("sends every request to the pinned address and refuses a redirect to metadata", async () => {
    const seen: Array<{ url: string; host: string | null; redirect: RequestRedirect | undefined }> = [];
    const proxy = new RemoteMcpProxy("https://mcp.example.com/mcp", { "X-Api-Key": "k" }, 1_000, {
      lookup: publicLookup,
      fetch: async (input, init) => {
        seen.push({ url: String(input), host: new Headers(init?.headers).get("host"), redirect: init?.redirect });
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      },
    });

    await expect(proxy.listTools({})).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(new URL(request.url).hostname).toBe("93.184.216.34");
      expect(request.host).toBe("mcp.example.com");
      expect(request.redirect).toBe("error");
    }
    expect(seen.some((request) => request.url.includes("169.254.169.254"))).toBe(false);
    await proxy.close();
  });

  test("a tool call runs to the session ceiling while connect and tools/list keep the setup timeout", async () => {
    const timeouts: Record<string, unknown> = {};
    const connect = spyOn(Client.prototype, "connect").mockImplementation(async (_transport, options) => {
      timeouts.connect = options?.timeout;
    });
    const request = spyOn(Client.prototype, "request").mockImplementation((async (
      req: { method: string },
      _schema: unknown,
      options?: { timeout?: number; maxTotalTimeout?: number },
    ) => {
      timeouts[req.method] = [options?.timeout, options?.maxTotalTimeout];
      return req.method === "tools/list" ? { tools: [] } : { content: [] };
    }) as never);
    try {
      const proxy = new RemoteMcpProxy("https://mcp.example.com/mcp", {}, 30_000, { lookup: publicLookup });
      await proxy.listTools({});
      await proxy.callTool({ name: "slow_tool" });
      await proxy.close();
    } finally {
      connect.mockRestore();
      request.mockRestore();
    }
    expect(timeouts).toEqual({
      connect: 30_000,
      "tools/list": [30_000, 30_000],
      "tools/call": [PROJECT_VM_SESSION_CEILING_MS, PROJECT_VM_SESSION_CEILING_MS],
    });
  });
});
