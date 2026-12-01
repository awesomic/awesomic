import { describe, expect, test } from "bun:test";
import type { McpToolManifestItem } from "../mcp-manifest.ts";
import { canAttachMcpDirectly, deriveMcpToolPermissions } from "../mcp-permissions.ts";

describe("deriveMcpToolPermissions", () => {
  test("keeps read/search allow but escalates write-like actions to ask or deny", () => {
    const manifest: McpToolManifestItem[] = [
      { name: "get_analytics", label: "Read analytics", capabilityClass: "read", defaultPolicy: "always_allow" },
      { name: "schedule_post", label: "Schedule post", capabilityClass: "schedule", defaultPolicy: "always_allow" },
      { name: "delete_post", label: "Delete post", capabilityClass: "delete", defaultPolicy: "always_ask" },
    ];

    expect(deriveMcpToolPermissions(manifest)).toEqual([
      { toolName: "get_analytics", capabilityClass: "read", policy: "always_allow" },
      { toolName: "schedule_post", capabilityClass: "schedule", policy: "always_ask" },
      { toolName: "delete_post", capabilityClass: "delete", policy: "always_deny" },
    ]);
  });

  test("only read/search always-allow tools can attach directly", () => {
    expect(
      canAttachMcpDirectly([
        { name: "search", label: "Search", capabilityClass: "search", defaultPolicy: "always_allow" },
      ]),
    ).toBe(true);
    expect(
      canAttachMcpDirectly([
        { name: "draft", label: "Draft", capabilityClass: "draft", defaultPolicy: "always_allow" },
      ]),
    ).toBe(false);
  });

  test("allows direct attach when write-capable tools are denied", () => {
    expect(
      canAttachMcpDirectly([
        { name: "get_metadata", label: "Get metadata", capabilityClass: "read", defaultPolicy: "always_allow" },
        { name: "use_figma", label: "Use Figma", capabilityClass: "write", defaultPolicy: "always_deny" },
      ]),
    ).toBe(true);
  });
});
