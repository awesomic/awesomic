import type { McpToolManifestItem } from "@/api/mcp";
import { Badge } from "@/components/ui";

const POLICY_VARIANTS: Record<McpToolManifestItem["defaultPolicy"], "destructive" | "secondary" | "success"> = {
  always_allow: "success",
  always_ask: "secondary",
  always_deny: "destructive",
};

const POLICY_LABELS: Record<McpToolManifestItem["defaultPolicy"], string> = {
  always_allow: "Allowed",
  always_ask: "Ask first",
  always_deny: "Denied",
};

export function ToolPermissionMatrix({
  tools,
  teamPrivate = false,
}: {
  tools: readonly McpToolManifestItem[];
  teamPrivate?: boolean;
}) {
  if (tools.length === 0) {
    return (
      <div className="rounded-md border border-border bg-muted px-4 py-3 text-xs text-muted-foreground">
        No tools reported.
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-md border border-border">
      {teamPrivate && (
        <p className="border-b border-border bg-muted px-4 py-3 text-xs text-muted-foreground">
          Studio hasn't reviewed this server's tools. Allowed tools run automatically; denied tools stay blocked.
        </p>
      )}
      <div className="hidden grid-cols-12 gap-3 border-b border-border bg-muted px-4 py-2 text-xs font-medium text-muted-foreground sm:grid">
        <span className="col-span-6">Tool</span>
        <span className="col-span-3">Class</span>
        <span className="col-span-3">Policy</span>
      </div>
      {tools.map((tool) => (
        <div
          key={tool.name}
          className="grid gap-2 border-b border-border px-4 py-3 last:border-b-0 sm:grid-cols-12 sm:items-center sm:gap-3"
        >
          <div className="min-w-0 sm:col-span-6">
            <div className="truncate text-xs font-medium text-foreground">{tool.label}</div>
            <div className="truncate text-xs text-muted-foreground">{tool.name}</div>
          </div>
          <div className="flex flex-wrap gap-2 sm:contents">
            <Badge variant="outline" className="w-fit sm:col-span-3">
              {tool.capabilityClass}
            </Badge>
            <Badge variant={POLICY_VARIANTS[tool.defaultPolicy]} className="w-fit sm:col-span-3">
              {POLICY_LABELS[tool.defaultPolicy]}
            </Badge>
          </div>
        </div>
      ))}
    </div>
  );
}
