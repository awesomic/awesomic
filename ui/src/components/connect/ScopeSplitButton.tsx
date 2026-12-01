import { ChevronDown } from "lucide-react";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui";

export type ConnectScope = { type: "user" } | { type: "team" } | { type: "project"; id: string; name: string };
interface ScopeSplitButtonProps {
  busy?: boolean;
  onAdd: () => void;
  onScope: (scope: ConnectScope) => void;
  allowTeam?: boolean;
  teamReason?: string;
  allowProject?: boolean;
  projectReason?: string;
}

export function connectScopeOptions({
  allowTeam,
  teamReason,
  allowProject,
  projectReason,
}: {
  allowTeam: boolean;
  teamReason: string;
  allowProject: boolean;
  projectReason: string;
}) {
  return [
    { label: "Just me", disabled: false, reason: null },
    { label: "Whole team", disabled: !allowTeam, reason: allowTeam ? null : teamReason },
    { label: "A project…", disabled: !allowProject, reason: allowProject ? null : projectReason },
  ] as const;
}

export function ScopeSplitButton({
  busy,
  onAdd,
  onScope,
  allowTeam = true,
  teamReason = "Only team admins can add for the whole team",
  allowProject = true,
  projectReason = "You can't edit any projects",
}: ScopeSplitButtonProps) {
  const options = connectScopeOptions({ allowTeam, teamReason, allowProject, projectReason });
  return (
    <div className="flex items-center">
      <Button disabled={busy} onClick={onAdd} className="rounded-r-none">
        {busy ? "Adding…" : "Add"}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            aria-label="More ways to add"
            disabled={busy}
            className="rounded-l-none border-l border-primary-foreground/30 px-2"
          >
            <ChevronDown className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => onScope({ type: "user" })}>{options[0].label}</DropdownMenuItem>
          <DropdownMenuItem disabled={options[1].disabled} onSelect={() => onScope({ type: "team" })}>
            <span>{options[1].label}</span>
            {options[1].reason ? <span className="ml-2 text-xs text-muted-foreground">{options[1].reason}</span> : null}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={options[2].disabled}
            onSelect={() => onScope({ type: "project", id: "", name: "" })}
          >
            <span>{options[2].label}</span>
            {options[2].reason ? <span className="ml-2 text-xs text-muted-foreground">{options[2].reason}</span> : null}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
