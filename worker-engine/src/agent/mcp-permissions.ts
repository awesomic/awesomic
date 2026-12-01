import type { McpCapabilityClass, McpPermissionPolicy, McpToolManifestItem } from "./mcp-manifest.ts";

export interface McpToolPermission {
  toolName: string;
  capabilityClass: McpCapabilityClass;
  policy: McpPermissionPolicy;
}

const DEFAULT_POLICY_BY_CAPABILITY: Record<McpCapabilityClass, McpPermissionPolicy> = {
  read: "always_allow",
  search: "always_allow",
  draft: "always_allow",
  write: "always_ask",
  publish: "always_ask",
  schedule: "always_ask",
  delete: "always_deny",
  admin: "always_deny",
};

export function deriveMcpToolPermissions(
  manifest: readonly McpToolManifestItem[],
  overrides: ReadonlyMap<string, McpPermissionPolicy> = new Map(),
): McpToolPermission[] {
  return manifest.map((tool) => {
    const policy =
      overrides.get(tool.name) ?? safestPolicy(tool.defaultPolicy, DEFAULT_POLICY_BY_CAPABILITY[tool.capabilityClass]);
    return {
      toolName: tool.name,
      capabilityClass: tool.capabilityClass,
      policy,
    };
  });
}

export function canAttachMcpDirectly(manifest: readonly McpToolManifestItem[]): boolean {
  return deriveMcpToolPermissions(manifest).every((permission) => {
    if (permission.policy === "always_deny") return true;
    return (
      permission.policy === "always_allow" &&
      (permission.capabilityClass === "read" || permission.capabilityClass === "search")
    );
  });
}

function safestPolicy(requested: McpPermissionPolicy, fallback: McpPermissionPolicy): McpPermissionPolicy {
  if (fallback === "always_deny") return "always_deny";
  if (fallback === "always_ask" && requested === "always_allow") return "always_ask";
  return requested;
}
