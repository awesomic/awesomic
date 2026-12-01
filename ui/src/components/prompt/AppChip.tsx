import { Plug, X } from "lucide-react";
import type { ReactElement } from "react";
import type { McpAvailabilityScope } from "../../api/mcp";
import { Button } from "../ui";

/**
 * One installed MCP app the composer can attach to a turn. Built from a
 * `/mcp/availability` binding row; `installationId` is what travels on the wire
 * as `app_ids`.
 */
export interface ComposerApp {
  installationId: string;
  slug: string;
  displayName: string;
  scopeType: McpAvailabilityScope;
}

/** Closed map: a new availability scope fails the typecheck instead of rendering blank. */
const APP_SCOPE_LABELS: Record<McpAvailabilityScope, string> = {
  user: "Just me",
  project: "Project",
  team: "Team",
  task: "This chat",
  prompt: "This prompt",
  agent: "Agent",
};

export function appScopeLabel(scopeType: McpAvailabilityScope): string {
  return APP_SCOPE_LABELS[scopeType];
}

/** Removable composer chip — mirrors `ComposerSkillChip` without the preview popover. */
export function ComposerAppChip({ app, onRemove }: { app: ComposerApp; onRemove: () => void }): ReactElement {
  return (
    <span className="inline-flex h-7 max-w-full items-center overflow-hidden rounded-md border border-border bg-muted text-sm text-foreground">
      <span
        className="inline-flex h-full min-w-0 items-center gap-1.5 px-2 text-left"
        title={`${app.displayName} · ${appScopeLabel(app.scopeType)}`}
      >
        <Plug className="size-3.5 shrink-0" />
        <span className="truncate">{app.displayName}</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        onClick={onRemove}
        className="h-full w-6 rounded-none border-l border-border text-muted-foreground"
        aria-label={`Remove ${app.displayName}`}
      >
        <X className="size-3" />
      </Button>
    </span>
  );
}

/** Read-only chip shown on a sent message — mirrors the message `SkillChip`. */
export function AppChip({ app }: { app: { slug: string; displayName: string } }): ReactElement {
  return (
    <span
      className="mx-1 inline-flex max-w-full items-center gap-1 rounded-sm border border-border bg-background px-1.5 py-0.5 align-baseline text-studio-chat-meta font-medium text-foreground"
      title={`/${app.slug}`}
    >
      <Plug className="size-3 shrink-0" />
      <span className="truncate">{app.displayName}</span>
    </span>
  );
}
