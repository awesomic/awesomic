import { BookOpen, Check, LockKeyhole } from "lucide-react";
import { useState } from "react";
import type { AppEntry } from "@/api/apps";
import type { Skill } from "@/api/skills";
import { AppLogo } from "@/components/apps/AppLogo";
import { AppTrustBadge } from "@/components/apps/AppTrustBadge";
import type { ConnectSheetCopy } from "@/components/apps/connect-sheet-copy";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, Input } from "@/components/ui";
import { type ConnectScope, ScopeSplitButton } from "./ScopeSplitButton";

export type ConnectTarget = { kind: "app"; app: AppEntry } | { kind: "skill"; skill: Skill };
export function ConnectCard({
  target,
  addedScope,
  projects = [],
  busy,
  onAdd,
  onRemove,
  onChange,
  allowTeam,
  teamReason,
  projectReason,
  onRetryProjects,
  appCopy,
}: {
  target: ConnectTarget;
  addedScope?: string | null;
  projects?: { id: string; name: string }[];
  busy?: boolean;
  onAdd: (scope: ConnectScope) => void;
  onRemove?: () => void;
  onChange?: () => void;
  allowTeam?: boolean;
  teamReason?: string;
  projectReason?: string;
  onRetryProjects?: () => void;
  appCopy?: ConnectSheetCopy;
}) {
  const [projectSearch, setProjectSearch] = useState("");
  const [showProjects, setShowProjects] = useState(false);
  const name = target.kind === "app" ? target.app.name : target.skill.name;
  const description = target.kind === "app" ? target.app.description : target.skill.description;
  const logo =
    target.kind === "app" ? (
      <AppLogo name={name} logoUrl={target.app.logoUrl} size="lg" />
    ) : (
      <div className="grid size-12 place-items-center rounded-lg bg-muted">
        <BookOpen className="size-5" />
      </div>
    );
  const chooseScope = (scope: ConnectScope) => {
    if (scope.type === "project" && !scope.id) setShowProjects(true);
    else onAdd(scope);
  };
  const matchingProjects = projects.filter((project) =>
    project.name.toLowerCase().includes(projectSearch.trim().toLowerCase()),
  );
  return (
    <Card>
      <CardHeader className="flex-row items-center gap-3">
        <div>{logo}</div>
        <div className="min-w-0 flex-1">
          <CardTitle className="flex flex-wrap items-center gap-2 text-base">
            {name}
            {target.kind === "app" ? <AppTrustBadge trust={target.app.trust} /> : null}
            {target.kind === "app" && target.app.spendsMoney ? <Badge variant="outline">Can spend money</Badge> : null}
          </CardTitle>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {addedScope ? <Badge variant="secondary">Added for {addedScope}</Badge> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        <div>
          <h3 className="text-sm font-medium">What it can do</h3>
          {target.kind === "app" && target.app.capabilities.length > 0 ? (
            <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
              {target.app.capabilities.map((capability) => (
                <li key={capability.label}>{capability.label}</li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-sm text-muted-foreground">{description || "Use this in your messages."}</p>
          )}
        </div>
        {target.kind === "app" ? (
          <div className="space-y-2">
            <p className="flex gap-2 rounded-lg border border-border bg-muted p-3 text-sm">
              <LockKeyhole className="size-4 shrink-0" />
              Only your own messages use your {name} account. Results can appear in chats others in the selected scope
              can open.
            </p>
            {appCopy?.phoneNote ? <p className="text-xs text-muted-foreground">{appCopy.phoneNote}</p> : null}
            {appCopy?.goodToKnow.map((row) => (
              <p key={row.label} className="flex justify-between gap-3 text-xs text-muted-foreground">
                <span>{row.label}</span>
                <span className="text-right text-foreground">{row.value}</span>
              </p>
            ))}
          </div>
        ) : null}
        {showProjects ? (
          <div className="space-y-2">
            <Input
              autoFocus
              placeholder="Find a project"
              value={projectSearch}
              onChange={(e) => setProjectSearch(e.target.value)}
            />
            <div className="max-h-40 overflow-auto rounded-md border">
              {matchingProjects.map((p) => (
                <Button
                  key={p.id}
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={() => {
                    onAdd({ type: "project", id: p.id, name: p.name });
                    setShowProjects(false);
                  }}
                >
                  {p.name}
                </Button>
              ))}
              {matchingProjects.length === 0 ? (
                <p className="p-3 text-sm text-muted-foreground">
                  {projects.length === 0 ? "You can't edit any projects yet." : "No editable projects match."}
                </p>
              ) : null}
            </div>
            <p className="text-xs text-muted-foreground">
              On in this project’s chats, only when you send the message. Teammates’ messages never use your sign-in.
            </p>
          </div>
        ) : null}
        {addedScope ? (
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-2 text-sm">
              <Check className="size-4 text-success" />
              Added for {addedScope}
            </span>
            <span className="flex gap-2">
              <Button variant="outline" size="sm" onClick={onChange}>
                Change
              </Button>
              {onRemove ? (
                <Button variant="ghost" size="sm" onClick={onRemove}>
                  Remove
                </Button>
              ) : null}
            </span>
          </div>
        ) : (
          <div className="flex justify-end">
            <ScopeSplitButton
              {...(busy === undefined ? {} : { busy })}
              allowTeam={allowTeam ?? target.kind === "app"}
              {...(teamReason ? { teamReason } : {})}
              {...(projectReason ? { projectReason } : {})}
              allowProject={projects.length > 0}
              onAdd={() => onAdd({ type: "user" })}
              onScope={chooseScope}
            />
            {projectReason && onRetryProjects ? (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <span>{projectReason}</span>
                <Button type="button" variant="link" size="sm" className="h-auto px-0" onClick={onRetryProjects}>
                  Retry
                </Button>
              </div>
            ) : null}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
