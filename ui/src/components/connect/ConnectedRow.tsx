import { BookOpen, MoreHorizontal } from "lucide-react";
import { useMemo, useState } from "react";
import { type AppActivity, getAppActivity } from "@/api/apps";
import type { ConnectedItem } from "@/api/connected";
import { AppLogo } from "@/components/apps/AppLogo";
import {
  Badge,
  Button,
  ConfirmDialog,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  Input,
} from "@/components/ui";
import { appConnectionRemoveDescription } from "@/lib/apps-connect";
import { LastRequestsTable } from "./LastRequestsTable";
import { type ConnectScope, connectScopeOptions } from "./ScopeSplitButton";

interface ConnectedRowProps {
  item: ConnectedItem;
  projects?: { id: string; name: string }[];
  allowTeam?: boolean;
  teamReason?: string;
  canChangeScope?: boolean;
  busy?: boolean;
  onChangeScope?: (scope: ConnectScope) => void;
  onRemove?: () => void;
  /** Pause (`true`) or resume (`false`) a personal app sign-in; only offered for an active or paused one. */
  onSetPaused?: (paused: boolean) => void;
}

export function ConnectedRow({
  item,
  projects = [],
  allowTeam = false,
  teamReason = "Only team admins can add for the whole team",
  canChangeScope = true,
  busy = false,
  onChangeScope,
  onRemove,
  onSetPaused,
}: ConnectedRowProps) {
  const pauseLabel = onSetPaused ? pauseActionLabel(item) : null;
  const [activity, setActivity] = useState<AppActivity[] | null>(null);
  const [activityError, setActivityError] = useState(false);
  const [changeOpen, setChangeOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [projectSearch, setProjectSearch] = useState("");
  const showActivity = item.kind === "app" && item.mine;
  const canManage = item.manage !== null && onChangeScope && onRemove;
  const options = connectScopeOptions({
    allowTeam,
    teamReason,
    allowProject: projects.length > 0,
    projectReason: "You can't edit any projects",
  });
  const matchingProjects = useMemo(() => {
    const query = projectSearch.trim().toLowerCase();
    return projects.filter((project) => project.name.toLowerCase().includes(query));
  }, [projectSearch, projects]);

  const loadActivity = async () => {
    if (!showActivity || activity) return;
    try {
      setActivityError(false);
      const response = await getAppActivity(item.id);
      setActivity(response.items);
    } catch {
      setActivityError(true);
    }
  };

  const chooseScope = (scope: ConnectScope) => {
    onChangeScope?.(scope);
    setChangeOpen(false);
    setProjectSearch("");
  };

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex items-center gap-3">
        <div className="grid size-9 place-items-center rounded-md bg-muted text-sm">
          {item.kind === "app" ? (
            <AppLogo name={item.name} logoUrl={item.logoUrl ?? ""} size="sm" />
          ) : (
            <BookOpen className="size-4" />
          )}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{item.name}</p>
          <p className="text-xs text-muted-foreground">{item.status}</p>
          {!item.manage ? <p className="text-xs text-muted-foreground">Managed in team settings</p> : null}
        </div>
        <Badge variant="outline">
          {!item.mine
            ? "From team"
            : item.scopeType === "user"
              ? "Just me"
              : item.scopeType === "team"
                ? "Team"
                : "Project"}
        </Badge>
        {canManage ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={`Manage ${item.name}`} disabled={busy}>
                <MoreHorizontal className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-56">
              <DropdownMenuItem disabled={!canChangeScope} onSelect={() => setChangeOpen(true)}>
                <span>
                  <span className="block">Change who can use it</span>
                  {!canChangeScope ? (
                    <span className="block text-xs text-muted-foreground">Only the owner can move this connection</span>
                  ) : null}
                </span>
              </DropdownMenuItem>
              {pauseLabel ? (
                <DropdownMenuItem onSelect={() => onSetPaused?.(pauseLabel === "Pause")}>{pauseLabel}</DropdownMenuItem>
              ) : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => setRemoveOpen(true)}>
                Remove
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </div>

      {showActivity ? (
        <div>
          <Button variant="link" size="sm" className="px-0" onClick={() => void loadActivity()}>
            Last requests
          </Button>
          {activityError ? (
            <p className="text-xs text-destructive">Couldn’t load recent requests.</p>
          ) : activity ? (
            <LastRequestsTable items={activity} />
          ) : null}
        </div>
      ) : item.kind === "mcp" ? (
        <p className="text-xs text-muted-foreground">History is available for sign-in apps.</p>
      ) : null}

      <Dialog open={changeOpen} onOpenChange={setChangeOpen}>
        <DialogContent size="fullscreen-phone" className="not-phone:max-w-md!">
          <DialogHeader>
            <DialogTitle>Change who can use {item.name}</DialogTitle>
            <DialogDescription>Choose one scope. You can change it again later.</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Button
              variant="outline"
              className="w-full justify-start"
              disabled={busy}
              onClick={() => chooseScope({ type: "user" })}
            >
              {options[0].label}
            </Button>
            <Button
              variant="outline"
              className="h-auto w-full justify-start py-2 text-left"
              disabled={busy || options[1].disabled}
              onClick={() => chooseScope({ type: "team" })}
            >
              <span>
                <span className="block">{options[1].label}</span>
                {options[1].reason ? (
                  <span className="block text-xs text-muted-foreground">{options[1].reason}</span>
                ) : null}
              </span>
            </Button>
            <div className="space-y-2 rounded-lg border p-3">
              <p className="text-sm font-medium">{options[2].label}</p>
              <Input
                placeholder="Find a project"
                value={projectSearch}
                onChange={(event) => setProjectSearch(event.target.value)}
                disabled={busy || options[2].disabled}
              />
              {matchingProjects.map((project) => (
                <Button
                  key={project.id}
                  variant="ghost"
                  className="w-full justify-start"
                  disabled={busy}
                  onClick={() => chooseScope({ type: "project", id: project.id, name: project.name })}
                >
                  {project.name}
                </Button>
              ))}
              {options[2].reason ? <p className="text-xs text-muted-foreground">{options[2].reason}</p> : null}
              {!options[2].disabled && matchingProjects.length === 0 ? (
                <p className="text-xs text-muted-foreground">No editable projects match.</p>
              ) : null}
            </div>
          </div>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={removeOpen}
        onOpenChange={setRemoveOpen}
        title={`Remove ${item.name}?`}
        description={removeDescription(item)}
        confirmLabel="Remove"
        destructive
        onConfirm={() => onRemove?.()}
      />
    </div>
  );
}

/** Only the owner's own sign-in can be paused; an expired one needs Reconnect in Explore instead. */
function pauseActionLabel(item: ConnectedItem): "Pause" | "Resume" | null {
  if (item.manage?.kind !== "app_connection") return null;
  if (item.status === "active") return "Pause";
  if (item.status === "paused") return "Resume";
  return null;
}

function removeDescription(item: ConnectedItem): string {
  switch (item.manage?.kind) {
    case "app_connection":
      return appConnectionRemoveDescription(item.name);
    case "app_scope":
      return `Remove ${item.name} from this ${item.scopeType}? Your personal sign-in stays connected.`;
    default:
      return `Remove ${item.name} from this ${item.scopeType === "user" ? "personal" : item.scopeType} scope?`;
  }
}
