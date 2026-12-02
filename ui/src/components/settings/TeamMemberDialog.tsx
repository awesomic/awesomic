import { ChevronDown } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { setMemberGroup, setMemberSpendLimit, type TeamGroup, type TeamMember, updateMemberRole } from "@/api/teams";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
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
import { refreshTeamMembers } from "@/hooks/use-teammates";
import { displayEmail, personLabel } from "@/lib/display-email";
import { memberModelsLabel, parseTeamModelAllowlist, type TeamModelAllowlist } from "@/lib/team-model-allowlist";
import { MemberModelAccessDialog } from "./MemberModelAccessDialog";
import { NO_GROUP, viewerScopeSummary } from "./team-group-ui";
import { displayTeamRole, parseSpendLimitInput, spendLimitSummary, spendLimitSummaryVariants } from "./team-member-ui";

interface TeamMemberFormProps {
  member: TeamMember;
  /** Roles the viewer may give this member; with one option the role picker is shown disabled. */
  roleOptions: string[];
  /** The team's own model list, for the Models label; undefined while it loads. */
  teamAllowlist: TeamModelAllowlist | undefined;
  /** The team's groups, for the Group picker; undefined while they load or when the viewer gets none. */
  groups?: TeamGroup[] | undefined;
  onSaved(member: TeamMember): void;
  onClose(): void;
  onRemove(): void;
}

/**
 * One member's card as the team's owner (or admin) edits it: role and spending limit,
 * saved together, the models this person may run (their own dialog, saved per switch),
 * plus the way out of the team. The limit is a one-time amount the
 * member spends down in this team; an empty field means no limit, and an owner is never
 * limited, so the field goes away while "owner" is picked.
 */
export function TeamMemberForm({
  member,
  roleOptions,
  teamAllowlist,
  groups,
  onSaved,
  onClose,
  onRemove,
}: TeamMemberFormProps) {
  const currentRole = displayTeamRole(member.role);
  const currentLimit = member.spendLimit?.limitUsd ?? null;
  const [role, setRole] = useState<string>(currentRole);
  const canChangeRole = roleOptions.length > 1;
  // The picker always lists the member's current role, even one the viewer cannot give.
  const roleChoices = roleOptions.includes(currentRole) ? roleOptions : [currentRole, ...roleOptions];
  const [amount, setAmount] = useState(currentLimit === null ? "" : String(currentLimit));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [modelsOpen, setModelsOpen] = useState(false);
  const currentGroup = member.groupId ?? NO_GROUP;
  const [group, setGroup] = useState(currentGroup);

  // `spendLimit` is sent only to whoever manages Team settings.
  const showsLimit = member.spendLimit !== undefined && role !== "owner";
  const parsed = parseSpendLimitInput(amount);
  const roleChanged = role !== currentRole;
  // Owners see the whole team, so only members are grouped; `groupId` is sent only to managers.
  const showsGroup = member.groupId !== undefined && groups !== undefined && groups.length > 0 && role === "member";
  const groupChanged = showsGroup && group !== currentGroup;
  const chosenGroup = groups?.find((g) => g.id === group) ?? null;
  const limitChanged = showsLimit && (!parsed.ok || parsed.limitUsd !== currentLimit);
  const summary = spendLimitSummary(member.spendLimit ?? null);
  const initials = personLabel(member, "Teammate").charAt(0).toUpperCase();

  async function save() {
    if (showsLimit && !parsed.ok) {
      setError("Enter an amount in USD, or leave it empty for no limit.");
      return;
    }
    setSaving(true);
    setError("");
    let saved = member;
    try {
      // Role first: the server drops a limit and a model list when it makes someone an
      // owner, and a demoted owner has no limit until this same save sets one.
      if (roleChanged) {
        const res = await updateMemberRole(member.id, role);
        refreshTeamMembers();
        saved = {
          ...saved,
          role: res.role,
          ...(res.role === "owner" && saved.spendLimit ? { spendLimit: null } : {}),
          ...(res.role === "owner" && saved.allowedAgentModels ? { allowedAgentModels: null } : {}),
          ...(res.role !== "member" && saved.groupId !== undefined ? { groupId: null } : {}),
        };
      }
      if (groupChanged) {
        const res = await setMemberGroup(member.id, group === NO_GROUP ? null : group);
        saved = { ...saved, groupId: res.groupId };
        // A member with no limit takes the group's starting budget on the move, counted from now.
        if (saved.spendLimit === null && res.spendLimitUsd !== null) {
          saved = {
            ...saved,
            spendLimit: { limitUsd: res.spendLimitUsd, spentUsd: 0, remainingUsd: res.spendLimitUsd },
          };
        }
        if (res.hiddenDefaultProjectChats > 0) {
          toast.warning(
            `${res.hiddenDefaultProjectChats} of their chats in the Default Project are now hidden from them.`,
          );
        }
      }
      if (limitChanged && parsed.ok) {
        const res = await setMemberSpendLimit(member.id, parsed.limitUsd);
        saved = { ...saved, spendLimit: res.spendLimit };
      }
      onSaved(saved);
      onClose();
    } catch (err) {
      // A role that did save stays saved; the list shows it while the card shows the refusal.
      if (saved !== member) onSaved(saved);
      setError(err instanceof Error ? err.message : "Failed to save changes");
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <DialogHeader className="flex-row items-center gap-3 text-left">
        <div className="w-10 h-10 rounded-full bg-foreground text-background flex items-center justify-center text-sm font-medium shrink-0">
          {initials}
        </div>
        <div className="min-w-0">
          <DialogTitle className="truncate">{personLabel(member, "Teammate")}</DialogTitle>
          <DialogDescription className="truncate">{displayEmail(member.email) ?? member.role}</DialogDescription>
        </div>
      </DialogHeader>

      <div className="flex flex-col gap-5 py-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor={`member-role-${member.id}`} className="text-sm font-medium text-foreground">
            Role
          </label>
          <Select value={role} onValueChange={setRole} disabled={saving || !canChangeRole}>
            <SelectTrigger id={`member-role-${member.id}`} className="w-40 capitalize">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {roleChoices.map((r) => (
                <SelectItem key={r} value={r} className="capitalize">
                  {r}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {!canChangeRole && <p className="text-xs text-muted-foreground">Only the team owner can change roles.</p>}
        </div>

        {showsGroup && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`member-group-${member.id}`} className="text-sm font-medium text-foreground">
              Group
            </label>
            <Select value={group} onValueChange={setGroup} disabled={saving}>
              <SelectTrigger id={`member-group-${member.id}`} className="w-56">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_GROUP}>No group</SelectItem>
                {groups?.map((g) => (
                  <SelectItem key={g.id} value={g.id}>
                    {g.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground">
              {chosenGroup ? viewerScopeSummary(chosenGroup.viewerScope) : viewerScopeSummary("team")}
            </p>
            {groupChanged && chosenGroup?.viewerScope === "own" && (
              <p className="text-xs text-warning" role="note">
                They will stop seeing teammates' work, including chats they started in the Default Project.
              </p>
            )}
            {groupChanged && chosenGroup?.newMemberBudgetUsd != null && member.spendLimit === null && (
              <p className="text-xs text-muted-foreground">
                They have no spending limit, so they get the group's starting budget of $
                {chosenGroup.newMemberBudgetUsd.toFixed(2)}.
              </p>
            )}
          </div>
        )}

        {showsLimit && (
          <div className="flex flex-col gap-1.5">
            <label htmlFor={`member-limit-${member.id}`} className="text-sm font-medium text-foreground">
              Spending limit
            </label>
            <InputGroup className="w-40">
              <InputGroupAddon>
                <InputGroupText>$</InputGroupText>
              </InputGroupAddon>
              <InputGroupInput
                id={`member-limit-${member.id}`}
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                placeholder="No limit"
                aria-label="Spending limit in USD"
                disabled={saving}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void save();
                }}
              />
            </InputGroup>
            {member.spendLimit && (
              <p className={spendLimitSummaryVariants({ usedUp: summary.usedUp })}>{summary.text}</p>
            )}
            <p className="text-xs text-muted-foreground">
              A one-time amount this member can spend in this team. It does not reset monthly. Leave it empty for no
              limit.
            </p>
          </div>
        )}

        {/* `allowedAgentModels` is sent only to whoever may change it; an owner runs the team's models. */}
        {member.allowedAgentModels !== undefined && role !== "owner" && (
          <div className="flex flex-col gap-1.5">
            <span className="text-sm font-medium text-foreground">Models</span>
            <Button
              type="button"
              variant="outline"
              className="w-40 justify-between"
              disabled={saving}
              onClick={() => setModelsOpen(true)}
              aria-label={`Models for ${personLabel(member, "Teammate")}`}
            >
              <span>{memberModelsLabel(parseTeamModelAllowlist(member.allowedAgentModels), teamAllowlist)}</span>
              <ChevronDown aria-hidden="true" />
            </Button>
            <MemberModelAccessDialog
              member={member}
              open={modelsOpen}
              onOpenChange={setModelsOpen}
              onSaved={(allowedAgentModels) => onSaved({ ...member, allowedAgentModels })}
            />
          </div>
        )}

        {error && <p className="text-sm text-destructive">{error}</p>}
      </div>

      <DialogFooter className="sm:justify-between">
        <Button
          variant="ghost"
          className="text-destructive hover:text-destructive"
          onClick={onRemove}
          disabled={saving}
        >
          Remove from team
        </Button>
        <div className="flex flex-col-reverse gap-2 sm:flex-row">
          <Button variant="outline" onClick={onClose} disabled={saving}>
            Cancel
          </Button>
          <Button onClick={() => void save()} disabled={saving || (!roleChanged && !limitChanged && !groupChanged)}>
            {saving ? "Saving..." : "Save changes"}
          </Button>
        </div>
      </DialogFooter>
    </>
  );
}

interface TeamMemberDialogProps extends Omit<TeamMemberFormProps, "member"> {
  /** The member whose card is open; null keeps the dialog closed. */
  member: TeamMember | null;
}

export function TeamMemberDialog({ member, onClose, ...rest }: TeamMemberDialogProps) {
  return (
    <Dialog
      open={member !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent className="sm:max-w-md">
        {/* Keyed so reopening, or opening another member, starts from what the server holds. */}
        {member && <TeamMemberForm key={member.id} member={member} onClose={onClose} {...rest} />}
      </DialogContent>
    </Dialog>
  );
}
