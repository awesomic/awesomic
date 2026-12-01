import { Link2, Plus, Users } from "lucide-react";
import { type Dispatch, type SetStateAction, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
  type CodexRoute,
  createTeamGroup,
  deleteGroupJoinCode,
  deleteTeamGroup,
  generateGroupJoinCode,
  getTeamGroups,
  type TeamGroup,
  type TeamGroupInput,
  updateTeamGroup,
  type ViewerScope,
} from "@/api/teams";
import { TeamGroupCodexRouteBadge, TeamGroupCodexRouteField } from "@/components/settings/TeamGroupCodexRoute";
import { showManualCopyToast } from "@/components/shared/copy-toast";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  InputGroupText,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui";
import { copyText } from "@/lib/clipboard";
import { useAuthStore } from "@/stores/auth-store";
import { groupJoinUrl, VIEWER_SCOPE_OPTIONS, viewerScopeLabel, viewerScopeSummary } from "./team-group-ui";

/** The ceiling the server holds a starting budget to (team-settings.ts MAX_MONTHLY_USAGE_CAP_USD). */
const MAX_STARTING_BUDGET_USD = 1_000_000;

interface TeamGroupsState {
  /** `undefined` while loading or after a failed load (the Members tab then hides the picker). */
  groups: TeamGroup[] | undefined;
  /** Why the last load failed, or "" while it has not. */
  loadError: string;
  setGroups: Dispatch<SetStateAction<TeamGroup[] | undefined>>;
  reload(): Promise<void>;
}

/** The team's groups, loaded once for whoever manages Team settings. */
export function useTeamGroups(): TeamGroupsState {
  const [groups, setGroups] = useState<TeamGroup[] | undefined>(undefined);
  const [loadError, setLoadError] = useState("");
  const reload = useCallback(async () => {
    setLoadError("");
    try {
      setGroups((await getTeamGroups()).groups);
    } catch (err) {
      setGroups(undefined);
      setLoadError(err instanceof Error ? err.message : "Could not load the groups");
    }
  }, []);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { groups, loadError, setGroups, reload };
}

/** A dollar amount as the rest of Team settings shows it. */
function usd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/**
 * Team settings → Groups: the owner splits the team into groups, each with what
 * its members see, its own signup link and a starting budget. A group's Codex
 * route is shown to platform admins only (the server refuses anyone else).
 */
export function TeamGroupsTab() {
  const { groups, loadError, setGroups, reload } = useTeamGroups();
  const [editing, setEditing] = useState<TeamGroup | "new" | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");

  // Functional updates: two link actions in flight must not overwrite each other.
  const replace = (group: TeamGroup) =>
    setGroups((prev) =>
      (prev ?? []).some((g) => g.id === group.id)
        ? (prev ?? []).map((g) => (g.id === group.id ? group : g))
        : [...(prev ?? []), group],
    );

  async function run(groupId: string, action: () => Promise<void>) {
    setBusyId(groupId);
    setError("");
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Something went wrong");
    } finally {
      setBusyId(null);
    }
  }

  async function copyLink(group: TeamGroup) {
    if (!group.joinCode) return;
    if ((await copyText(groupJoinUrl(group.joinCode))) === "failed") {
      showManualCopyToast(null);
      return;
    }
    toast.success(`Signup link for ${group.name} copied`);
  }

  if (groups === undefined) {
    return (
      <div className="flex flex-col items-center gap-3 py-12">
        {loadError ? (
          <>
            <p className="text-sm text-destructive">{loadError}</p>
            <Button variant="outline" size="sm" onClick={() => void reload()}>
              Try again
            </Button>
          </>
        ) : (
          <div className="size-6 animate-spin rounded-full border-2 border-foreground border-t-transparent" />
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">
        Put members in groups to decide what they see of each other's work. Owners always see everything.
      </p>
      {error && <p className="text-sm text-destructive">{error}</p>}

      {groups.length === 0 ? (
        <Empty className="rounded-2xl border">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <Users />
            </EmptyMedia>
            <EmptyTitle>No groups yet</EmptyTitle>
            <EmptyDescription>
              For example, a "Candidates" group that sees only its own work and joins with its own link.
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button onClick={() => setEditing("new")}>
              <Plus aria-hidden /> New group
            </Button>
          </EmptyContent>
        </Empty>
      ) : (
        <>
          {groups.map((group) => (
            <div key={group.id} className="flex flex-col gap-3 rounded-2xl border bg-card p-4 shadow-sm">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground">{group.name}</p>
                  <p className="text-xs text-muted-foreground">
                    Sees: {viewerScopeLabel(group.viewerScope)} · {group.memberCount}{" "}
                    {group.memberCount === 1 ? "member" : "members"}
                    {group.newMemberBudgetUsd !== null && ` · starts with ${usd(group.newMemberBudgetUsd)}`}
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <TeamGroupCodexRouteBadge route={group.codexRoute} />
                  <Button variant="outline" size="sm" onClick={() => setEditing(group)}>
                    Edit
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {group.joinCode ? (
                  <>
                    <Input
                      readOnly
                      value={groupJoinUrl(group.joinCode)}
                      aria-label={`Signup link for ${group.name}`}
                      className="min-w-0 flex-1"
                    />
                    <Button variant="outline" size="sm" onClick={() => void copyLink(group)}>
                      Copy
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busyId === group.id}
                      onClick={() =>
                        void run(group.id, async () => {
                          await deleteGroupJoinCode(group.id);
                          replace({ ...group, joinCode: null });
                        })
                      }
                    >
                      Turn off link
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busyId === group.id}
                    onClick={() =>
                      void run(group.id, async () => {
                        const res = await generateGroupJoinCode(group.id);
                        replace({ ...group, joinCode: res.joinCode });
                      })
                    }
                  >
                    <Link2 aria-hidden /> Create signup link
                  </Button>
                )}
              </div>
            </div>
          ))}
          <Button variant="outline" className="self-start" onClick={() => setEditing("new")}>
            <Plus aria-hidden /> New group
          </Button>
        </>
      )}

      <TeamGroupDialog
        group={editing}
        onClose={() => setEditing(null)}
        onSaved={(group) => {
          replace(group);
          setEditing(null);
        }}
        onDeleted={(id) => {
          setGroups((prev) => (prev ?? []).filter((g) => g.id !== id));
          setEditing(null);
        }}
      />
    </div>
  );
}

interface TeamGroupDialogProps {
  /** The group being edited, `"new"` to create one, or null when closed. */
  group: TeamGroup | "new" | null;
  onClose(): void;
  onSaved(group: TeamGroup): void;
  onDeleted(id: string): void;
}

function TeamGroupDialog({ group, onClose, onSaved, onDeleted }: TeamGroupDialogProps) {
  return (
    <Dialog
      open={group !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {group !== null && (
          <TeamGroupForm
            key={group === "new" ? "new" : group.id}
            group={group === "new" ? null : group}
            onClose={onClose}
            onSaved={onSaved}
            onDeleted={onDeleted}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function TeamGroupForm({
  group,
  onClose,
  onSaved,
  onDeleted,
}: {
  group: TeamGroup | null;
  onClose(): void;
  onSaved(group: TeamGroup): void;
  onDeleted(id: string): void;
}) {
  const isPlatformAdmin = useAuthStore((s) => s.user?.role === "admin");
  const [name, setName] = useState(group?.name ?? "");
  const [scope, setScope] = useState<ViewerScope>(group?.viewerScope ?? "own");
  const [budget, setBudget] = useState(group?.newMemberBudgetUsd == null ? "" : String(group.newMemberBudgetUsd));
  const [codexRoute, setCodexRoute] = useState<CodexRoute>(group?.codexRoute ?? "standard");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function save() {
    const trimmed = name.trim();
    if (!trimmed) {
      setError("Give the group a name.");
      return;
    }
    // Cents, as the server stores it; a sub-cent amount is none at all.
    const amount = budget.trim() === "" ? null : Math.round(Number(budget) * 100) / 100;
    if (amount !== null && (!Number.isFinite(amount) || amount <= 0 || amount > MAX_STARTING_BUDGET_USD)) {
      setError(`Enter a starting budget from $0.01 to ${usd(MAX_STARTING_BUDGET_USD)}, or leave it empty for none.`);
      return;
    }
    const input: TeamGroupInput = { name: trimmed, viewerScope: scope, newMemberBudgetUsd: amount };
    if (isPlatformAdmin && codexRoute !== (group?.codexRoute ?? "standard")) input.codexRoute = codexRoute;
    setSaving(true);
    setError("");
    try {
      const res = group ? await updateTeamGroup(group.id, input) : await createTeamGroup(input);
      onSaved(res.group);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save the group");
    } finally {
      setSaving(false);
    }
  }

  async function remove() {
    if (!group) return;
    setSaving(true);
    setError("");
    try {
      await deleteTeamGroup(group.id);
      onDeleted(group.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete the group");
    } finally {
      setSaving(false);
    }
  }

  const hasMembers = (group?.memberCount ?? 0) > 0;
  // Narrowing a group that has people in it takes work out of their view at once.
  const narrows = hasMembers && scope === "own" && group?.viewerScope !== "own";

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{group ? "Edit group" : "New group"}</DialogTitle>
        <DialogDescription>Rules apply to the group's members. Owners always see everything.</DialogDescription>
      </DialogHeader>

      <div className="flex flex-col gap-5 py-4">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="team-group-name" className="text-sm font-medium text-foreground">
            Name
          </label>
          <Input
            id="team-group-name"
            value={name}
            maxLength={60}
            placeholder="Candidates"
            disabled={saving}
            onChange={(e) => setName(e.target.value)}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="team-group-scope" className="text-sm font-medium text-foreground">
            Members see
          </label>
          <Select value={scope} onValueChange={(value) => setScope(value as ViewerScope)} disabled={saving}>
            <SelectTrigger id="team-group-scope" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {VIEWER_SCOPE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">{viewerScopeSummary(scope)}</p>
          {narrows && (
            <p className="text-xs text-warning" role="note">
              Its {group?.memberCount} {group?.memberCount === 1 ? "member" : "members"} will stop seeing teammates'
              work, including chats they started in the Default Project.
            </p>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <label htmlFor="team-group-budget" className="text-sm font-medium text-foreground">
            Starting budget
          </label>
          <InputGroup className="w-40">
            <InputGroupAddon>
              <InputGroupText>$</InputGroupText>
            </InputGroupAddon>
            <InputGroupInput
              id="team-group-budget"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              placeholder="None"
              disabled={saving}
              value={budget}
              onChange={(e) => setBudget(e.target.value)}
            />
          </InputGroup>
          <p className="text-xs text-muted-foreground">
            The spending limit people get when they join with this group's link or are moved here without one. With
            none, the team's new-member budget applies.
          </p>
        </div>

        {isPlatformAdmin && <TeamGroupCodexRouteField value={codexRoute} onChange={setCodexRoute} disabled={saving} />}

        {error && <p className="text-sm text-destructive">{error}</p>}
      </div>

      <DialogFooter className="sm:justify-between">
        {group ? (
          <div className="flex flex-col gap-1">
            <Button
              type="button"
              variant="ghost"
              className="text-destructive hover:text-destructive"
              disabled={saving || hasMembers}
              onClick={() => void remove()}
            >
              Delete group
            </Button>
            {hasMembers && <p className="px-3 text-xs text-muted-foreground">Move its members out first.</p>}
          </div>
        ) : (
          <span />
        )}
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button type="button" variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button type="submit" disabled={saving}>
            {saving ? "Saving..." : group ? "Save changes" : "Create group"}
          </Button>
        </div>
      </DialogFooter>
    </form>
  );
}
