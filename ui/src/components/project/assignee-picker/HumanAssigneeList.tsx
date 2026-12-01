import { cva } from "class-variance-authority";
import { ArrowRight, Sparkles } from "lucide-react";
import { type ReactNode, useId } from "react";
import { useNavigate } from "react-router-dom";
import type { PreferredTalent } from "@/api/preferred-talents";
import { HumanAvatar } from "@/components/human-task/human-avatar";
import { type PickerSurface, pickerItemVariants } from "@/components/shared/responsive-command-picker";
import { Badge, CommandEmpty, CommandGroup, CommandItem, CommandSeparator } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { type Teammate, teammateSections, teammateSubtitle } from "@/lib/teammate-roster";

/** Automatic matching through the Marketplace: the list row. */
export const EXPERT_ROW_LABEL = "Match with a vetted expert";
export const EXPERT_ITEM_VALUE = "expert";
export const talentItemValue = (id: string) => `talent:${id}`;
export const teammateItemValue = (id: string) => `teammate:${id}`;

const nameVariants = cva("truncate text-foreground", {
  variants: { surface: { popover: "text-sm", sheet: "text-base" } },
});
const avatarVariants = cva("", { variants: { surface: { popover: "", sheet: "size-8!" } } });
const detailVariants = cva("truncate text-muted-foreground", {
  variants: { surface: { popover: "text-xs", sheet: "text-sm" } },
});

function PersonRow({
  value,
  surface,
  name,
  avatarUrl,
  detail,
  hint,
  you = false,
  selected,
  disabled = false,
  onSelect,
}: {
  value: string;
  surface: PickerSurface;
  name: string;
  avatarUrl: string | null;
  detail?: string | null;
  hint?: string | null;
  you?: boolean;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <CommandItem
      value={value}
      data-checked={selected}
      aria-checked={selected}
      disabled={disabled}
      onSelect={onSelect}
      className={cn(pickerItemVariants({ surface }), "py-1.5")}
    >
      <HumanAvatar size="sm" name={name} avatarUrl={avatarUrl} className={avatarVariants({ surface })} />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className={nameVariants({ surface })}>{name}</span>
          {you ? <Badge variant="secondary">You</Badge> : null}
        </span>
        {detail ? <span className={detailVariants({ surface })}>{detail}</span> : null}
      </span>
      {hint ? (
        <Badge variant="outline" size="sm" className="ml-auto shrink-0 text-muted-foreground">
          {hint}
        </Badge>
      ) : null}
    </CommandItem>
  );
}

export interface AssigneePickerListProps {
  query: string;
  surface: PickerSurface;
  /** The project the task lands in, named in the section heading and the add hint. */
  projectName: string | null;
  teammates: readonly Teammate[];
  teammateId: string | null;
  onTeammateChange?: ((teammateId: string) => void) | undefined;
  viewerCanAddToProject: boolean;
  /** False while another project's access is loading: one "Team" list, no in/out split yet. */
  projectAccessKnown?: boolean;
  talents: readonly PreferredTalent[];
  talentId: string | null;
  onTalentChange: (talentId: string | null) => void;
  bestMatchAvailable: boolean;
  expertSelected: boolean;
  talentPlanMissing: boolean;
  showTalents: boolean;
  /** "See talent plans" where plans are sold; null shows a plain hint instead. */
  upgradeHref: string | null;
}

/**
 * The "Assign to" list shared by the desktop popover and the phone sheet: the vetted expert, the
 * client's past talents, then people "In <project>" and "Not in this project". A project owner can pick
 * an outsider, who is added on send; anyone else sees why the row is disabled.
 */
export function AssigneePickerList({
  query,
  surface,
  projectName,
  teammates,
  teammateId,
  onTeammateChange,
  viewerCanAddToProject,
  projectAccessKnown = true,
  talents,
  talentId,
  onTalentChange,
  bestMatchAvailable,
  expertSelected,
  talentPlanMissing,
  showTalents,
  upgradeHref,
}: AssigneePickerListProps) {
  const navigate = useNavigate();
  const upgradeHintId = useId();
  const needle = query.trim().toLowerCase();
  const sections = onTeammateChange
    ? teammateSections(
        projectAccessKnown ? teammates : teammates.map((member) => ({ ...member, projectAccess: "edit" as const })),
        query,
      )
    : { inProject: [], notInProject: [] };
  const projectLabel = projectName ?? "this project";
  const showExpert = bestMatchAvailable && (!needle || EXPERT_ROW_LABEL.toLowerCase().includes(needle));
  const visibleTalents = showTalents ? talents.filter((talent) => talent.name.toLowerCase().includes(needle)) : [];

  const expertGroup: ReactNode = showExpert ? (
    <CommandGroup>
      <CommandItem
        value={EXPERT_ITEM_VALUE}
        data-checked={expertSelected}
        aria-checked={expertSelected}
        aria-describedby={talentPlanMissing && !upgradeHref ? upgradeHintId : undefined}
        onSelect={() => onTalentChange(null)}
        className={pickerItemVariants({ surface })}
      >
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <Sparkles className="size-3.5" />
        </span>
        <span className={cn(nameVariants({ surface }), "min-w-0 flex-1 whitespace-normal")}>{EXPERT_ROW_LABEL}</span>
        {talentPlanMissing ? (
          <Badge variant="secondary" size="sm">
            Talent plan
          </Badge>
        ) : null}
      </CommandItem>
      {talentPlanMissing ? (
        upgradeHref ? (
          <CommandItem
            value="upgrade"
            onSelect={() => navigate(upgradeHref)}
            className={cn(pickerItemVariants({ surface }), "pl-11 text-muted-foreground")}
          >
            See talent plans <ArrowRight className="size-3" />
          </CommandItem>
        ) : (
          <p id={upgradeHintId} className="pb-1.5 pl-11 pr-2 text-xs text-muted-foreground">
            Needs a talent plan
          </p>
        )
      ) : null}
    </CommandGroup>
  ) : null;

  const talentsGroup: ReactNode =
    visibleTalents.length > 0 ? (
      <CommandGroup heading="Preferred talents">
        {visibleTalents.map((talent) => (
          <PersonRow
            key={talent.id}
            value={talentItemValue(talent.id)}
            surface={surface}
            name={talent.name}
            avatarUrl={talent.avatarUrl}
            selected={talent.id === talentId}
            onSelect={() => onTalentChange(talent.id)}
          />
        ))}
      </CommandGroup>
    ) : null;

  const pickTeammate = (id: string) => onTeammateChange?.(id);
  const peopleGroups: ReactNode = (
    <>
      {sections.inProject.length > 0 ? (
        <CommandGroup heading={projectAccessKnown ? `In ${projectLabel}` : "Team"}>
          {sections.inProject.map((member) => (
            <PersonRow
              key={member.id}
              value={teammateItemValue(member.id)}
              surface={surface}
              name={member.name}
              avatarUrl={member.avatarUrl}
              detail={teammateSubtitle(member)}
              you={member.isViewer}
              selected={member.id === teammateId}
              onSelect={() => pickTeammate(member.id)}
            />
          ))}
        </CommandGroup>
      ) : null}
      {sections.inProject.length > 0 && sections.notInProject.length > 0 ? <CommandSeparator /> : null}
      {sections.notInProject.length > 0 ? (
        <CommandGroup heading="Not in this project">
          {sections.notInProject.map((member) => (
            <PersonRow
              key={member.id}
              value={teammateItemValue(member.id)}
              surface={surface}
              name={member.name}
              avatarUrl={member.avatarUrl}
              detail={teammateSubtitle(member)}
              hint={viewerCanAddToProject ? "Will be added as editor" : "Share the project first"}
              you={member.isViewer}
              selected={member.id === teammateId}
              disabled={!viewerCanAddToProject}
              onSelect={() => pickTeammate(member.id)}
            />
          ))}
        </CommandGroup>
      ) : null}
    </>
  );
  const hasPeople = sections.inProject.length + sections.notInProject.length > 0;
  const separator = (expertGroup || talentsGroup) && hasPeople ? <CommandSeparator /> : null;

  return (
    <>
      {/* People who can take the task right now come first; the Marketplace options follow as the upgrade. */}
      {peopleGroups}
      {separator}
      {expertGroup}
      {talentsGroup}
      <CommandEmpty>{needle ? `No one matches “${query.trim()}”` : "No one to assign yet"}</CommandEmpty>
    </>
  );
}
