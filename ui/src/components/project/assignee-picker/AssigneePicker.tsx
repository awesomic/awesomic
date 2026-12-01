import { cva } from "class-variance-authority";
import { Bot, ChevronDown, UserRound } from "lucide-react";
import { useState } from "react";
import type { AgentProvider } from "@/api/agent-session";
import type { WorkItemAssignee } from "@/api/work-items";
import { pickerItemVariants, ResponsiveCommandPicker } from "@/components/shared/responsive-command-picker";
import { Button, CommandEmpty, CommandGroup, CommandItem, CommandSeparator, useIsMobile } from "@/components/ui";
import { usePreferredTalents } from "@/hooks/use-preferred-talents";
import { useTeamModelAllowlist } from "@/hooks/use-team-model-allowlist";
import { useTeammates } from "@/hooks/use-teammates";
import { DEFAULT_AGENT_MODEL_TOGGLES, enabledAgentModelOptions } from "@/lib/agent-model-toggles";
import { getAgentProviderLabel } from "@/lib/agent-models";
import { TALENT_PLANS_PATH } from "@/lib/billing/plan-steps";
import { useHumanMatchEnabled } from "@/lib/human-match";
import { useBillingVisible } from "@/lib/internal-admission";
import { isNativeShell } from "@/lib/runtime-platform";
import { isModelAllowedByTeam } from "@/lib/team-model-allowlist";
import { useAuthStore } from "@/stores/auth-store";
import { useProjectStore } from "@/stores/project-store";
import { useUserPreferencesStore } from "@/stores/user-preferences-store";
import { type AssigneePickOptions, teammateAssigneeChoice } from "./assignee-choice";
import { AssigneePickerList } from "./HumanAssigneeList";

export type { AssigneePickOptions } from "./assignee-choice";
export interface AssigneePickerProps {
  projectId: string | null;
  projectName?: string | null | undefined;
  value: WorkItemAssignee | null;
  onChange: (value: WorkItemAssignee, options: AssigneePickOptions) => void;
  disabled?: boolean;
  mode?: "all" | "agent" | "human";
  /**
   * `any` offers one plain "Agent" row: the task is the agent's, and which agent works on it is picked
   * later in the composer. `provider` (default) lists each agent, for flows that start the chat from here.
   */
  agentChoice?: "provider" | "any";
  /** `pill` is the task card's compact rounded trigger (same height as the status pill); every other surface keeps `default`. */
  appearance?: "default" | "pill" | "anchor";
  /**
   * Lets a menu row open the picker: the caller owns `open`, and the `anchor` appearance draws no
   * button, only an invisible frame over the wrapper it sits in (set `relative` on it) for the list to hang from.
   */
  controlled?: { open: boolean; onOpenChange: (open: boolean) => void };
  align?: "start" | "end";
}
const triggerVariants = cva("", {
  variants: {
    appearance: {
      default: "",
      pill: "not-phone:h-6! phone:h-9! max-w-40 gap-1 rounded-full px-2 text-xs [&_svg]:size-3.5",
      anchor: "pointer-events-none absolute inset-0 size-full! min-h-0 p-0 opacity-0",
    },
  },
});
const triggerButtonVariant = { default: "outline", pill: "secondary", anchor: "ghost" } as const;
/** One controlled picker for the board, task header and Start chat; Talent still uses its existing brief flow. */
export function AssigneePicker({
  projectId,
  projectName = null,
  value,
  onChange,
  disabled = false,
  mode = "all",
  agentChoice = "provider",
  appearance = "default",
  controlled,
  align = "start",
}: AssigneePickerProps) {
  const [ownOpen, setOwnOpen] = useState(false);
  const open = controlled?.open ?? ownOpen;
  const setOpen = controlled?.onOpenChange ?? setOwnOpen;
  const mobile = useIsMobile();
  const roster = useTeammates(projectId);
  const accessKnown = projectId !== null && roster.projectId === projectId && roster.status === "ready";
  const humanMatch = useHumanMatchEnabled();
  const canSendTalent = useAuthStore((s) => s.user?.canSendTalentTasks === true);
  const projects = useProjectStore((s) => s.projects);
  const project = projects.find((p) => p.id === projectId);
  const linkedProject = projects.some((p) => Boolean(p.marketplaceProjectId));
  const talentAvailable = humanMatch && (!isNativeShell() || (Boolean(project?.marketplaceProjectId) && canSendTalent));
  const preferred = usePreferredTalents(open && talentAvailable && mode !== "agent");
  const talents = preferred.data?.talents ?? [];
  const toggles = useUserPreferencesStore((s) => s.modelToggles);
  const allowlist = useTeamModelAllowlist();
  const providers = [
    ...new Set(
      enabledAgentModelOptions(toggles ?? DEFAULT_AGENT_MODEL_TOGGLES)
        .filter((model) => isModelAllowedByTeam(allowlist, model.id))
        .map((model) => model.provider),
    ),
  ] as AgentProvider[];
  const billing = useBillingVisible();
  const upgradeHref = !isNativeShell() && billing ? TALENT_PLANS_PATH : null;
  const member = value?.kind === "person" ? roster.teammates.find((p) => p.id === value.userId) : null;
  const talent = value?.kind === "talent" ? talents.find((p) => p.id === value.preferredTalentId) : null;
  const label =
    value?.kind === "agent"
      ? value.provider && agentChoice === "provider"
        ? getAgentProviderLabel(value.provider)
        : "Agent"
      : (member?.name ?? talent?.name ?? (value?.kind === "match" ? "Vetted expert" : "Assign to"));
  const pick = (next: WorkItemAssignee, options: AssigneePickOptions) => {
    onChange(next, options);
    setOpen(false);
  };
  return (
    <ResponsiveCommandPicker
      mobile={mobile}
      open={open}
      onOpenChange={setOpen}
      align={align}
      trigger={
        <Button
          type="button"
          variant={triggerButtonVariant[appearance]}
          className={triggerVariants({ appearance })}
          disabled={disabled || !projectId}
          aria-label={`Assign to: ${label}`}
          {...(appearance === "anchor" ? { tabIndex: -1, "aria-hidden": true } : {})}
        >
          {appearance === "anchor" ? null : (
            <>
              {appearance === "pill" && value?.kind === "agent" ? (
                <Bot className="size-4" />
              ) : (
                <UserRound className="size-4" />
              )}
              <span className="truncate">{label}</span>
              <ChevronDown className="size-3" />
            </>
          )}
        </Button>
      }
      title="Assign to"
      tooltip={appearance === "anchor" ? undefined : "Assign to"}
      // A tighter frame than the picker default, matching the chat notification menu.
      popoverClassName="w-80 gap-0! p-1!"
      searchPlaceholder={agentChoice === "any" ? "Search agent or people…" : "Search agents and people…"}
    >
      {(query, surface) => (
        <>
          <CommandGroup>
            <CommandItem
              value="unassigned"
              className={pickerItemVariants({ surface })}
              onSelect={() => pick({ kind: null }, { addToProject: false, useTalentBrief: false })}
            >
              Unassigned
            </CommandItem>
          </CommandGroup>
          {mode !== "human" && agentChoice === "any" ? (
            <CommandGroup>
              {"agent".includes(query.toLowerCase()) ? (
                <CommandItem
                  value="agent"
                  className={pickerItemVariants({ surface })}
                  onSelect={() => pick({ kind: "agent" }, { addToProject: false, useTalentBrief: false })}
                >
                  <Bot className="size-4" />
                  <span className="min-w-0 flex-1 truncate">Agent</span>
                  <span className="shrink-0 text-xs text-muted-foreground">Billed to you</span>
                </CommandItem>
              ) : null}
            </CommandGroup>
          ) : null}
          {mode !== "human" && agentChoice === "provider" ? (
            <CommandGroup heading="Agents">
              {providers
                .filter((p) => getAgentProviderLabel(p).toLowerCase().includes(query.toLowerCase()))
                .map((provider) => (
                  <CommandItem
                    key={provider}
                    value={`agent:${provider}`}
                    className={pickerItemVariants({ surface })}
                    onSelect={() => pick({ kind: "agent", provider }, { addToProject: false, useTalentBrief: false })}
                  >
                    <Bot className="size-4" />
                    <span className="min-w-0 flex-1 truncate">{getAgentProviderLabel(provider)}</span>
                    <span className="shrink-0 text-xs text-muted-foreground">Billed to you</span>
                  </CommandItem>
                ))}
            </CommandGroup>
          ) : null}
          {mode !== "agent" ? (
            <>
              <CommandSeparator />
              {/* Same inset and weight as the group headings below it, so the sections line up. */}
              <div className="mx-1 px-2.5 pt-2 pb-1 text-xs font-medium text-muted-foreground">Human</div>
              <AssigneePickerList
                query={query}
                surface={surface}
                projectName={projectName}
                teammates={roster.teammates}
                teammateId={value?.kind === "person" ? (value.userId ?? null) : null}
                onTeammateChange={(id) => {
                  const teammate = roster.teammates.find((p) => p.id === id);
                  const choice = teammate
                    ? teammateAssigneeChoice(teammate, accessKnown, roster.viewerCanAddToProject)
                    : null;
                  if (choice) pick(choice.value, choice.options);
                }}
                viewerCanAddToProject={accessKnown && roster.viewerCanAddToProject}
                projectAccessKnown={accessKnown}
                talents={talents}
                talentId={value?.kind === "talent" ? (value.preferredTalentId ?? null) : null}
                onTalentChange={(id) =>
                  pick(id ? { kind: "talent", preferredTalentId: id } : { kind: "match" }, {
                    addToProject: false,
                    useTalentBrief: true,
                  })
                }
                bestMatchAvailable={talentAvailable}
                expertSelected={value?.kind === "match"}
                talentPlanMissing={!linkedProject}
                showTalents={talentAvailable && linkedProject}
                upgradeHref={upgradeHref}
              />
            </>
          ) : (
            <CommandEmpty>No matching agents</CommandEmpty>
          )}
        </>
      )}
    </ResponsiveCommandPicker>
  );
}
