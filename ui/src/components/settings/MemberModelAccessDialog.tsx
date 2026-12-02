import { type ReactElement, useEffect, useState } from "react";
import { personLabel } from "@/lib/display-email";
import { getTeamSettings, type TeamMember, updateMemberModels } from "../../api/teams";
import { AGENT_MODEL_OPTIONS, AGENT_PROVIDERS } from "../../lib/agent-models";
import {
  allowedCatalogModelIds,
  allowedMemberModelIds,
  memberAllowlistAfterToggle,
  parseTeamModelAllowlist,
  type TeamModelAllowlist,
} from "../../lib/team-model-allowlist";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui";
import { GuardedSwitch } from "./GuardedSwitch";

const LAST_MODEL_TOOLTIP = "At least one model has to stay on for this person";

/**
 * One member's models, set by the team owner.
 *
 * Offers only what the team allows: the member list narrows the team list and
 * can never widen it (`narrowModelAllowlist` on the server), so a model the
 * team forbids has no switch here. The team list is read fresh when the dialog
 * opens, because the owner may have changed it on the General tab moments ago.
 */
export function MemberModelAccessDialog({
  member,
  open,
  onOpenChange,
  onSaved,
}: {
  member: TeamMember;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (allowedAgentModels: string[] | null) => void;
}): ReactElement {
  const [teamAllowlist, setTeamAllowlist] = useState<TeamModelAllowlist | undefined>(undefined);
  const [memberAllowlist, setMemberAllowlist] = useState<TeamModelAllowlist>(
    parseTeamModelAllowlist(member.allowedAgentModels),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!open) return;
    setError("");
    setMemberAllowlist(parseTeamModelAllowlist(member.allowedAgentModels));
    let cancelled = false;
    getTeamSettings()
      .then((res) => {
        if (!cancelled) setTeamAllowlist(parseTeamModelAllowlist(res.team.allowedAgentModels));
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "Failed to load the team's models");
      });
    return () => {
      cancelled = true;
    };
  }, [open, member.allowedAgentModels]);

  const offered = teamAllowlist === undefined ? [] : allowedCatalogModelIds(teamAllowlist);
  const allowed = teamAllowlist === undefined ? [] : allowedMemberModelIds(memberAllowlist, teamAllowlist);

  async function handleToggle(modelId: string, on: boolean) {
    if (teamAllowlist === undefined || saving) return;
    const previous = memberAllowlist;
    const next = memberAllowlistAfterToggle(memberAllowlist, teamAllowlist, modelId, on);
    // Optimistic: the switch moves now and moves back if the save is refused.
    setMemberAllowlist(next);
    setSaving(true);
    setError("");
    try {
      const res = await updateMemberModels(member.id, next === null ? null : [...next]);
      onSaved(res.allowedAgentModels);
    } catch (err) {
      setMemberAllowlist(previous);
      setError(err instanceof Error ? err.message : "Failed to save this person's models");
    } finally {
      setSaving(false);
    }
  }

  const who = personLabel(member, "Teammate");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="top-2 max-h-[calc(100dvh-1rem)] translate-y-0 overflow-y-auto text-sm sm:top-1/2 sm:-translate-y-1/2 sm:!max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-base font-semibold">Models for {who}</DialogTitle>
          <DialogDescription className="text-sm leading-5">
            Turn a model off to stop {who} from running it. Only models your team allows are listed.
          </DialogDescription>
        </DialogHeader>

        {error && <p className="text-destructive text-sm">{error}</p>}

        {teamAllowlist === undefined ? (
          !error && <p className="text-xs text-muted-foreground">Loading…</p>
        ) : (
          <>
            <p className="text-xs" data-testid="member-model-allowlist-state">
              {memberAllowlist === null ? (
                <span className="text-muted-foreground">
                  <span className="text-foreground">Every model the team allows.</span> No personal limit.
                </span>
              ) : (
                <span className="text-foreground">
                  {allowed.length} of {offered.length} team models allowed.
                </span>
              )}
            </p>
            <div className="flex flex-col gap-4">
              {AGENT_PROVIDERS.map(({ id: provider, label }) => {
                const options = AGENT_MODEL_OPTIONS.filter(
                  (option) => option.provider === provider && offered.includes(option.id),
                );
                if (options.length === 0) return null;
                return (
                  <div key={provider}>
                    <p className="text-xs font-medium text-muted-foreground mb-2">{label}</p>
                    <div className="flex flex-col gap-2">
                      {options.map((option) => {
                        const on = allowed.includes(option.id);
                        return (
                          <div key={option.id} className="flex items-center justify-between gap-4">
                            <p className="text-sm text-foreground truncate">{option.label}</p>
                            <GuardedSwitch
                              ariaLabel={`Allow ${option.label} for ${who}`}
                              checked={on}
                              guarded={on && allowed.length <= 1}
                              tooltip={LAST_MODEL_TOOLTIP}
                              disabled={saving}
                              onCheckedChange={(next: boolean) => void handleToggle(option.id, next)}
                            />
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
