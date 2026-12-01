import { describe, expect, test } from "bun:test";
import type { AgentRuntimeCapabilityConfig } from "@/agent/capabilities/runtime-config.ts";
import { ValidationError } from "@/shared/index.ts";
import { mcpServerKeyForSlug, mergeRuntimeMcpConfig, parseInstalledConnectorToolName } from "../mcp-runtime-merge.ts";

const baseConfig: AgentRuntimeCapabilityConfig = {
  provider: "codex",
  allowedTools: ["Read"],
  mcpServers: {
    browser: { type: "stdio", command: "bun", args: ["run", "browser.ts"] },
  },
  settingSources: ["project"],
  permissionMode: "acceptEdits",
};

describe("mergeRuntimeMcpConfig", () => {
  test("derives Codex-safe installed tool server keys from catalog slugs", () => {
    expect(mcpServerKeyForSlug("docs")).toBe("tool_docs");
    expect(mcpServerKeyForSlug("github-prs")).toBe("tool_github_prs");
  });

  test("parses an installed connector runtime tool name against the keys attached this turn", () => {
    expect(parseInstalledConnectorToolName("mcp__tool_docs__search", ["tool_docs"])).toEqual({
      serverKey: "tool_docs",
      connectorToolName: "search",
    });
    expect(
      parseInstalledConnectorToolName("mcp__tool_github_prs__list_pull_requests", ["tool_github_prs", "tool_docs"]),
    ).toEqual({
      serverKey: "tool_github_prs",
      connectorToolName: "list_pull_requests",
    });
    // The attached key decides the split, so a vendor tool name containing "__"
    // cannot be absorbed into the server key.
    expect(parseInstalledConnectorToolName("mcp__tool_docs__search__v2", ["tool_docs"])).toEqual({
      serverKey: "tool_docs",
      connectorToolName: "search__v2",
    });
  });

  test("parses a repeated-hyphen slug whose server key contains the runtime separator", () => {
    // `mcp_servers.slug` permits repeated hyphens, and every hyphen becomes `_`,
    // so the server key itself can contain the `__` that separates it from the
    // tool name. Only the attached key set can tell the two apart.
    expect(mcpServerKeyForSlug("foo--bar")).toBe("tool_foo__bar");
    expect(parseInstalledConnectorToolName("mcp__tool_foo__bar__search", ["tool_foo__bar"])).toEqual({
      serverKey: "tool_foo__bar",
      connectorToolName: "search",
    });
  });

  test("keeps every punctuation character parseMcpToolManifest permits in a vendor tool name", () => {
    for (const connectorToolName of ["search-docs", "search.v2", "notion:search", "a-b.c:d_e"]) {
      expect(parseInstalledConnectorToolName(`mcp__tool_docs__${connectorToolName}`, ["tool_docs"])).toEqual({
        serverKey: "tool_docs",
        connectorToolName,
      });
    }
  });

  test("refuses to guess when two attached server keys both explain one runtime tool name", () => {
    // `tool_foo` publishing `bar__search` and `tool_foo__bar` publishing `search`
    // produce the identical runtime name. Misattributed telemetry is worse than
    // none, so the call is reported as unparseable instead of guessed.
    expect(parseInstalledConnectorToolName("mcp__tool_foo__bar__search", ["tool_foo", "tool_foo__bar"])).toBeNull();
  });

  test("rejects built-in, unattached, and empty-tool names", () => {
    expect(parseInstalledConnectorToolName("Read", ["tool_docs"])).toBeNull();
    expect(parseInstalledConnectorToolName("mcp__browser__browse_url", ["browser", "tool_docs"])).toBeNull();
    expect(parseInstalledConnectorToolName("mcp__tool_docs__", ["tool_docs"])).toBeNull();
    expect(parseInstalledConnectorToolName("mcp__tool_other__search", ["tool_docs"])).toBeNull();
  });

  test("round-trips every runtime tool name the merge produces for a repeated-hyphen slug", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: mcpServerKeyForSlug("foo--bar"),
        transportKind: "streamable_http",
        endpointUrl: "https://foo.example.test/mcp",
        requiresGateway: false,
        sourceKind: "catalog",
        toolManifest: [
          { name: "search-docs", label: "Search docs", capabilityClass: "search", defaultPolicy: "always_allow" },
          { name: "read.page", label: "Read page", capabilityClass: "read", defaultPolicy: "always_allow" },
        ],
      },
    ]);
    const serverKeys = Object.keys(result.mcpServers ?? {});

    expect(
      result.allowedTools.flatMap((tool) => {
        const parsed = parseInstalledConnectorToolName(tool, serverKeys);
        return parsed ? [parsed] : [];
      }),
    ).toEqual([
      { serverKey: "tool_foo__bar", connectorToolName: "search-docs" },
      { serverKey: "tool_foo__bar", connectorToolName: "read.page" },
    ]);
  });

  test("adds a read-only installed remote MCP without mutating the base config", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: "tool_docs",
        sourceKind: "catalog",
        transportKind: "streamable_http",
        endpointUrl: "https://docs.example.test/mcp",
        requiresGateway: false,
        toolManifest: [{ name: "search", label: "Search", capabilityClass: "search", defaultPolicy: "always_allow" }],
      },
    ]);

    expect(result).not.toBe(baseConfig);
    expect(baseConfig.mcpServers).not.toHaveProperty("tool_docs");
    expect(result.mcpServers?.tool_docs).toMatchObject({ type: "http", url: "https://docs.example.test/mcp" });
    expect(result.allowedTools).toContain("mcp__tool_docs__search");
  });

  test("direct remote MCP can carry denied write tools without allowing them", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: "tool_figma",
        sourceKind: "catalog",
        transportKind: "streamable_http",
        endpointUrl: "https://mcp.figma.com/mcp",
        requiresGateway: false,
        toolManifest: [
          {
            name: "get_design_context",
            label: "Get design context",
            capabilityClass: "read",
            defaultPolicy: "always_allow",
          },
          { name: "use_figma", label: "Use Figma", capabilityClass: "write", defaultPolicy: "always_deny" },
        ],
      },
    ]);

    expect(result.mcpServers?.tool_figma).toMatchObject({ type: "http", url: "https://mcp.figma.com/mcp" });
    expect(result.allowedTools).toContain("mcp__tool_figma__get_design_context");
    expect(result.allowedTools).not.toContain("mcp__tool_figma__use_figma");
    expect(result.disallowedTools).toContain("mcp__tool_figma__use_figma");
  });

  test("allows write-capable installed MCP only through the Awesomic gateway", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: "tool_design",
        sourceKind: "catalog",
        transportKind: "somic_gateway",
        endpointUrl: "https://tools.somic.test/mcp/design",
        requiresGateway: true,
        toolManifest: [
          { name: "create_asset", label: "Create asset", capabilityClass: "write", defaultPolicy: "always_ask" },
          { name: "delete_asset", label: "Delete asset", capabilityClass: "delete", defaultPolicy: "always_ask" },
        ],
      },
    ]);

    expect(result.mcpServers?.tool_design).toMatchObject({
      type: "http",
      url: "https://tools.somic.test/mcp/design",
      alwaysLoad: true,
    });
    expect(result.allowedTools).toContain("mcp__tool_design__create_asset");
    expect(result.allowedTools).not.toContain("mcp__tool_design__delete_asset");
  });

  test("injects decrypted auth headers and eagerly loads installed remote tools", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: "tool_docs",
        sourceKind: "catalog",
        transportKind: "streamable_http",
        endpointUrl: "https://docs.example.test/mcp",
        requiresGateway: false,
        headers: { Authorization: "Bearer sk-live-123" },
        toolManifest: [{ name: "search", label: "Search", capabilityClass: "search", defaultPolicy: "always_allow" }],
      },
    ]);

    expect(result.mcpServers?.tool_docs).toEqual({
      type: "http",
      url: "https://docs.example.test/mcp",
      alwaysLoad: true,
      headers: { Authorization: "Bearer sk-live-123" },
    });
  });

  test("onInvalid skips a bad descriptor while keeping the valid ones", () => {
    const skipped: Array<{ key: string; message: string }> = [];
    const result = mergeRuntimeMcpConfig(
      baseConfig,
      [
        {
          serverKey: "tool_internal",
          sourceKind: "catalog",
          transportKind: "streamable_http",
          endpointUrl: "https://10.0.0.5/mcp",
          requiresGateway: false,
          toolManifest: [{ name: "search", label: "Search", capabilityClass: "read", defaultPolicy: "always_allow" }],
        },
        {
          serverKey: "tool_docs",
          sourceKind: "catalog",
          transportKind: "streamable_http",
          endpointUrl: "https://docs.example.test/mcp",
          requiresGateway: false,
          toolManifest: [{ name: "search", label: "Search", capabilityClass: "read", defaultPolicy: "always_allow" }],
        },
      ],
      { onInvalid: (key, err) => skipped.push({ key, message: err.message }) },
    );

    expect(skipped).toHaveLength(1);
    expect(skipped[0]?.key).toBe("tool_internal");
    expect(result.mcpServers).not.toHaveProperty("tool_internal");
    expect(result.mcpServers).toHaveProperty("tool_docs");
    expect(result.allowedTools).toContain("mcp__tool_docs__search");
  });

  test("rejects collisions, arbitrary stdio, and direct write-capable remote MCP", () => {
    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "browser",
          sourceKind: "catalog",
          transportKind: "streamable_http",
          endpointUrl: "https://example.test/mcp",
          requiresGateway: false,
          toolManifest: [{ name: "search", label: "Search", capabilityClass: "read", defaultPolicy: "always_allow" }],
        },
      ]),
    ).toThrow(ValidationError);

    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "tool_shell",
          sourceKind: "catalog",
          transportKind: "stdio",
          endpointUrl: null,
          requiresGateway: false,
          toolManifest: [{ name: "run", label: "Run", capabilityClass: "admin", defaultPolicy: "always_deny" }],
        },
      ]),
    ).toThrow("stdio");

    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "tool_ordinal",
          sourceKind: "catalog",
          transportKind: "streamable_http",
          endpointUrl: "https://app.tryordinal.com/mcp",
          requiresGateway: false,
          toolManifest: [
            { name: "schedule_post", label: "Schedule", capabilityClass: "schedule", defaultPolicy: "always_ask" },
          ],
        },
      ]),
    ).toThrow("read-only");
  });

  test("rejects remote MCP endpoints blocked by egress policy", () => {
    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "tool_internal",
          sourceKind: "catalog",
          transportKind: "streamable_http",
          endpointUrl: "https://10.0.0.5/mcp",
          requiresGateway: false,
          toolManifest: [{ name: "search", label: "Search", capabilityClass: "read", defaultPolicy: "always_allow" }],
        },
      ]),
    ).toThrow("egress policy");
  });

  test("directly attaches team-private write tools with headers", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: "tool_team_writer",
        sourceKind: "team_private",
        transportKind: "streamable_http",
        endpointUrl: "https://writer.example.test/mcp",
        requiresGateway: false,
        headers: { Authorization: "Bearer team-test-token" },
        toolManifest: [
          { name: "create_note", label: "Create note", capabilityClass: "write", defaultPolicy: "always_ask" },
        ],
      },
    ]);

    expect(result.mcpServers?.tool_team_writer).toEqual({
      type: "http",
      url: "https://writer.example.test/mcp",
      alwaysLoad: true,
      headers: { Authorization: "Bearer team-test-token" },
    });
    expect(result.allowedTools).toContain("mcp__tool_team_writer__create_note");
  });

  test("keeps the direct read-only floor for an identical catalog descriptor", () => {
    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "tool_catalog_writer",
          sourceKind: "catalog",
          transportKind: "streamable_http",
          endpointUrl: "https://writer.example.test/mcp",
          requiresGateway: false,
          headers: { Authorization: "Bearer catalog-test-token" },
          toolManifest: [
            { name: "create_note", label: "Create note", capabilityClass: "write", defaultPolicy: "always_ask" },
          ],
        },
      ]),
    ).toThrow("Direct remote MCP is limited to read-only tools");
  });

  test("keeps gateway, stdio, and built-in collision guards for team-private descriptors", () => {
    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "tool_oauth_writer",
          sourceKind: "team_private",
          transportKind: "streamable_http",
          endpointUrl: "https://writer.example.test/mcp",
          requiresGateway: true,
          toolManifest: [
            { name: "create_note", label: "Create note", capabilityClass: "write", defaultPolicy: "always_ask" },
          ],
        },
      ]),
    ).toThrow("Secret-bearing or write-capable MCP tools must use the Awesomic gateway");

    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "tool_shell",
          sourceKind: "team_private",
          transportKind: "stdio",
          endpointUrl: null,
          requiresGateway: false,
          toolManifest: [],
        },
      ]),
    ).toThrow("stdio");

    expect(() =>
      mergeRuntimeMcpConfig(baseConfig, [
        {
          serverKey: "browser",
          sourceKind: "team_private",
          transportKind: "streamable_http",
          endpointUrl: "https://writer.example.test/mcp",
          requiresGateway: false,
          toolManifest: [],
        },
      ]),
    ).toThrow(ValidationError);
  });

  test("excludes always-deny team-private tools from allowed tools", () => {
    const result = mergeRuntimeMcpConfig(baseConfig, [
      {
        serverKey: "tool_team_admin",
        sourceKind: "team_private",
        transportKind: "streamable_http",
        endpointUrl: "https://admin.example.test/mcp",
        requiresGateway: false,
        toolManifest: [
          { name: "update_item", label: "Update", capabilityClass: "write", defaultPolicy: "always_ask" },
          { name: "delete_item", label: "Delete", capabilityClass: "delete", defaultPolicy: "always_deny" },
        ],
      },
    ]);

    expect(result.allowedTools).toContain("mcp__tool_team_admin__update_item");
    expect(result.allowedTools).not.toContain("mcp__tool_team_admin__delete_item");
    expect(result.disallowedTools).toContain("mcp__tool_team_admin__delete_item");
  });
});
