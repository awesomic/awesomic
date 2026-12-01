import { ExternalLink, ShieldCheck } from "lucide-react";
import type { McpServer } from "@/api/mcp";
import { Badge } from "@/components/ui";
import { type CustomAppUser, customAppScopeBadgeLabel } from "@/lib/explore-team-apps";

/** Accessible card name: a custom app reads its merged badge, since its category is always `custom`. */
export function agentToolCardLabel(tool: McpServer, user: CustomAppUser): string {
  return `App ${tool.displayName}, ${customAppScopeBadgeLabel(tool, user) ?? tool.category}`;
}

/**
 * Catalog category tag. A custom app's category is always `custom` and says
 * nothing its source badge doesn't, so it gets none.
 */
export function AgentToolCategoryBadge({ tool, className }: { tool: McpServer; className?: string }) {
  if (tool.sourceKind === "team_private") return null;
  return (
    <Badge variant="outline" className={className}>
      {tool.category}
    </Badge>
  );
}

/**
 * Who stands behind an app. Catalog apps show their source and reviewed risk;
 * a custom app shows one "who added it · who it reaches" badge, because its
 * risk level is a server placeholder nobody reviewed.
 */
export function AgentToolSourceBadges({ tool, user }: { tool: McpServer; user: CustomAppUser }) {
  const customLabel = customAppScopeBadgeLabel(tool, user);
  if (customLabel) {
    return (
      <Badge variant="secondary" className="gap-1">
        <ExternalLink className="size-2.5" />
        {customLabel}
      </Badge>
    );
  }
  // "Built-in", not "Verified": on the Apps page "Verified" means an app Awesomic
  // tested end to end, and a system app is simply part of Studio.
  const builtIn = tool.sourceKind === "system";
  return (
    <>
      <Badge variant={builtIn ? "info" : "secondary"} className="gap-1">
        {builtIn ? <ShieldCheck className="size-2.5" /> : <ExternalLink className="size-2.5" />}
        {builtIn ? "Built-in" : "External"}
      </Badge>
      <Badge variant="outline" className="lowercase">
        {tool.riskLevel}
      </Badge>
    </>
  );
}
