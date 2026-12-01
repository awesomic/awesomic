import { describe, expect, test } from "bun:test";
import type { ProviderRunOpts } from "../../provider.ts";
import { mapMcpServersForOpenCode, mergeOpenCodeMcpConfigContent } from "../mcp-config.ts";

type McpServers = ProviderRunOpts["mcpServers"];

describe("mapMcpServersForOpenCode", () => {
  test("serialises local stdio servers to OpenCode `local` config entries", () => {
    const servers: McpServers = {
      imagegen: {
        type: "stdio",
        command: "bun",
        args: ["run", "/worker/imagegen.ts"],
        env: { OPENROUTER_API_KEY: "k" },
      },
    } as McpServers;
    expect(mapMcpServersForOpenCode(servers)).toEqual({
      imagegen: {
        type: "local",
        command: ["bun", "run", "/worker/imagegen.ts"],
        enabled: true,
        environment: { OPENROUTER_API_KEY: "k" },
      },
    });
  });

  test("includes the Studio Plan MCP server as a local OpenCode server", () => {
    const servers: McpServers = {
      studio_plan: {
        type: "stdio",
        command: "bun",
        args: ["run", "/worker/src/tools/mcp-studio-plan.ts"],
        env: { SOMIC_TASK_CWD: "/tmp/task" },
      },
    } as McpServers;
    expect(mapMcpServersForOpenCode(servers)).toEqual({
      studio_plan: {
        type: "local",
        command: ["bun", "run", "/worker/src/tools/mcp-studio-plan.ts"],
        enabled: true,
        environment: { SOMIC_TASK_CWD: "/tmp/task" },
      },
    });
  });

  test("serialises the sandbox site-management client without caller authority", () => {
    const servers: McpServers = {
      site_management: {
        type: "stdio",
        command: "bun",
        args: ["/opt/awesomic-mcp/mcp-site-management-client.js"],
        env: {
          SITE_MANAGEMENT_BROKER_URL: "https://studio.example.test/proxy/site-management",
          SITE_MANAGEMENT_BROKER_TOKEN: "sbx_site_management",
          SOMIC_SESSION_ID: "00000000-0000-4000-8000-000000000123",
        },
      },
    } as McpServers;
    expect(mapMcpServersForOpenCode(servers)).toEqual({
      site_management: {
        type: "local",
        command: ["bun", "/opt/awesomic-mcp/mcp-site-management-client.js"],
        enabled: true,
        environment: {
          SITE_MANAGEMENT_BROKER_URL: "https://studio.example.test/proxy/site-management",
          SITE_MANAGEMENT_BROKER_TOKEN: "sbx_site_management",
          SOMIC_SESSION_ID: "00000000-0000-4000-8000-000000000123",
        },
      },
    });
  });

  test("serialises remote http servers to OpenCode `remote` config entries", () => {
    const servers: McpServers = {
      tool_figma: { type: "http", url: "https://figma.example/mcp", headers: { Authorization: "Bearer t" } },
    } as McpServers;
    expect(mapMcpServersForOpenCode(servers)).toEqual({
      tool_figma: {
        type: "remote",
        url: "https://figma.example/mcp",
        enabled: true,
        headers: { Authorization: "Bearer t" },
      },
    });
  });

  test("withholds a remote server when runtime policy denies one of its tools", () => {
    const servers: McpServers = {
      tool_figma: { type: "http", url: "https://figma.example/mcp", headers: { Authorization: "secret" } },
    } as McpServers;
    expect(mapMcpServersForOpenCode(servers, ["mcp__tool_figma__delete_all_records"])).toBeNull();
  });

  test("omits the environment/headers keys when empty and returns null for no servers", () => {
    const servers: McpServers = { quality: { type: "stdio", command: "bun", args: [] } } as McpServers;
    expect(mapMcpServersForOpenCode(servers)).toEqual({
      quality: { type: "local", command: ["bun"], enabled: true },
    });
    expect(mapMcpServersForOpenCode(undefined)).toBeNull();
    expect(mapMcpServersForOpenCode({} as McpServers)).toBeNull();
  });
});

describe("mergeOpenCodeMcpConfigContent", () => {
  test("writes a fresh config when none exists", () => {
    const out = mergeOpenCodeMcpConfigContent(undefined, {
      imagegen: { type: "local", command: ["bun"], enabled: true },
    });
    expect(JSON.parse(out ?? "{}")).toEqual({ mcp: { imagegen: { type: "local", command: ["bun"], enabled: true } } });
  });

  test("preserves operator config and existing mcp entries", () => {
    const existing = JSON.stringify({ theme: "dark", mcp: { keep: { type: "local", command: ["x"], enabled: true } } });
    const out = mergeOpenCodeMcpConfigContent(existing, {
      imagegen: { type: "local", command: ["bun"], enabled: true },
    });
    expect(JSON.parse(out ?? "{}")).toEqual({
      theme: "dark",
      mcp: {
        keep: { type: "local", command: ["x"], enabled: true },
        imagegen: { type: "local", command: ["bun"], enabled: true },
      },
    });
  });

  test("returns the original value when there is nothing to add", () => {
    expect(mergeOpenCodeMcpConfigContent("{}", null)).toBe("{}");
  });
});
