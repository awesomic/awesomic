import { AlertTriangle, CheckCircle2, CircleDashed, XCircle } from "lucide-react";
import type { McpServer } from "@/api/mcp";
import { Badge } from "@/components/ui";

export function ConnectionHealthBadge({ tool }: { tool: McpServer }) {
  if (tool.installationStatus === "configured" && tool.healthStatus === "healthy") {
    return (
      <Badge variant="success" className="gap-1">
        <CheckCircle2 className="size-3" />
        Connected
      </Badge>
    );
  }
  if (tool.installationStatus === "configured" && tool.healthStatus === "failed") {
    return (
      <Badge variant="destructive" className="gap-1" title={tool.lastErrorMessage ?? undefined}>
        <XCircle className="size-3" />
        Can't connect
      </Badge>
    );
  }
  if (tool.installationStatus === "configured") {
    return (
      <Badge variant="secondary" className="gap-1">
        <CircleDashed className="size-3" />
        Connected
      </Badge>
    );
  }
  if (tool.installationStatus === "needs_config" || tool.validationStatus === "pending") {
    return (
      <Badge variant="outline" className="gap-1">
        <AlertTriangle className="size-3" />
        Needs setup
      </Badge>
    );
  }
  if (tool.installationStatus === "disabled" || tool.installationStatus === "quarantined" || tool.status !== "active") {
    return (
      <Badge variant="destructive" className="gap-1">
        <XCircle className="size-3" />
        Disabled
      </Badge>
    );
  }
  return (
    <Badge variant="outline" className="gap-1">
      <CircleDashed className="size-3" />
      Available
    </Badge>
  );
}
