import { cva } from "class-variance-authority";
import { ChevronDown, UserRound } from "lucide-react";
import { memo, useState } from "react";
import type { PreferredTalent } from "@/api/preferred-talents";
import { type PickerSurface, ResponsiveCommandPicker } from "@/components/shared/responsive-command-picker";
import { Button, useIsMobile } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { Teammate } from "@/hooks/use-teammates";
import { TALENT_PLANS_PATH } from "@/lib/billing/plan-steps";
import { useBillingVisible } from "@/lib/internal-admission";
import { isNativeShell } from "@/lib/runtime-platform";
import { AssigneePickerList, EXPERT_ITEM_VALUE, talentItemValue, teammateItemValue } from "./assignee-picker-list";

const triggerVariants = cva("justify-start gap-2 px-2.5 font-normal! text-foreground active:scale-100", {
  variants: {
    look: {
      /** The desktop toolbar's pill. */
      compact: "h-6 min-h-6 gap-1.5 rounded-full bg-muted/60 px-2.5 text-sm hover:bg-muted",
      full: "h-9 min-h-9",
      /** Joined to the phone row's "Who works on it" button, so the two read as one Human control. */
      attached: "h-9 min-h-9 min-w-0 shrink gap-1 px-2 text-sm",
    },
  },
});

/** The shorter name of the vetted expert, on the trigger. */
const EXPERT_TRIGGER_LABEL = "Vetted expert";
const PICK_TEAMMATE_LABEL = "Pick a teammate";

interface HumanTalentSelectorProps {
  /** The client's past talents, most requested first; empty hides the group. */
  talents: readonly PreferredTalent[];
  /** The picked talent's id, or null for Best match. */
  assigneeId: string | null;
  onChange: (assigneeId: string | null) => void;
  /** The vetted expert and Preferred talents need Human match; without it only teammates are offered. */
  bestMatchAvailable?: boolean;
  /** The vetted expert is the pick when no talent or teammate is. False leaves nothing picked yet. */
  expertPicked?: boolean;
  /** The team has no talent plan: teammates come first and the vetted expert is offered as an upgrade. */
  talentPlanMissing?: boolean;
  /** The viewer's team, the viewer included (shown as "You"); empty hides the people sections. */
  teammates?: readonly Teammate[];
  /** The picked teammate's id; it replaces any talent pick. */
  teammateId?: string | null;
  onTeammateChange?: (teammateId: string) => void;
  /** The project the task lands in, which names the "In <project>" section. */
  projectName?: string | null;
  /** The viewer owns the project, so people outside it can be picked and are added on send. */
  viewerCanAddToProject?: boolean;
  /** False while the roster for a newly selected project loads: everyone shows as one team list. */
  projectAccessKnown?: boolean;
  disabled?: boolean;
  compact?: boolean;
  /** Sits in a ButtonGroup right after the Agent/Human button on the phone row. */
  attached?: boolean;
  /** False drops the person icon where the composer's Human trigger already shows one (the phone row). */
  showIcon?: boolean;
  /** The trigger's name for automatic matching; Bring a Talent says "Best match". */
  expertLabel?: string;
  className?: string;
}

const NO_TEAMMATES: readonly Teammate[] = [];

/**
 * Who a Human task goes to: a vetted expert (automatic matching), one of the client's past talents, or a
 * person on their own team (themselves included), who gets the task directly in Studio. Searchable: a
 * popover on desktop and a bottom sheet on a phone, sharing one list. A team without a talent plan sees
 * the vetted expert as an upgrade: a "See talent plans" link where plans are sold, a plain hint elsewhere
 * (the store apps sell nothing, App Review 3.1.1, nor does a deployment without billing).
 */
export const HumanTalentSelector = memo(function HumanTalentSelector({
  talents,
  assigneeId,
  onChange,
  bestMatchAvailable = true,
  expertPicked = bestMatchAvailable,
  talentPlanMissing = false,
  teammates = NO_TEAMMATES,
  teammateId = null,
  onTeammateChange,
  projectName = null,
  viewerCanAddToProject = false,
  projectAccessKnown = true,
  disabled = false,
  compact = false,
  attached = false,
  showIcon = true,
  expertLabel = EXPERT_TRIGGER_LABEL,
  className,
}: HumanTalentSelectorProps) {
  const [open, setOpen] = useState(false);
  const mobile = useIsMobile();
  const { label, needsTeammatePick, selectedValue } = resolveTalentPick({
    talents,
    assigneeId,
    bestMatchAvailable,
    expertPicked,
    teammates,
    teammateId,
    expertLabel,
  });
  const trigger = (
    <Button
      type="button"
      variant={attached ? "outline" : "ghost"}
      size="sm"
      disabled={disabled}
      className={cn(triggerVariants({ look: attached ? "attached" : compact ? "compact" : "full" }), className)}
      aria-label={`Assign to: ${label}`}
      data-composer-talent=""
    >
      {showIcon ? (
        <span className="flex shrink-0 items-center justify-center @max-md/prompt-toolbar:w-4.5">
          <UserRound className="size-3.5 shrink-0" />
        </span>
      ) : null}
      <span className={cn("max-w-40 truncate text-left", !needsTeammatePick && "@max-md/prompt-toolbar:hidden")}>
        {label}
      </span>
      <ChevronDown className="size-3 shrink-0 text-muted-foreground @max-md/prompt-toolbar:hidden" />
    </Button>
  );

  return (
    <ResponsiveCommandPicker
      mobile={mobile}
      open={open}
      onOpenChange={setOpen}
      trigger={trigger}
      tooltip="Assign to"
      title="Assign to"
      searchPlaceholder="Search people…"
      selectedValue={selectedValue}
      side="top"
    >
      {(query, surface) => (
        <HumanAssigneeItems
          query={query}
          surface={surface}
          talents={talents}
          assigneeId={assigneeId}
          onChange={onChange}
          bestMatchAvailable={bestMatchAvailable}
          expertPicked={expertPicked}
          talentPlanMissing={talentPlanMissing}
          teammates={teammates}
          teammateId={teammateId}
          {...(onTeammateChange ? { onTeammateChange } : {})}
          projectName={projectName}
          viewerCanAddToProject={viewerCanAddToProject}
          projectAccessKnown={projectAccessKnown}
          onDone={() => setOpen(false)}
        />
      )}
    </ResponsiveCommandPicker>
  );
});

type TalentPickInput = Pick<
  HumanTalentSelectorProps,
  "talents" | "assigneeId" | "bestMatchAvailable" | "expertPicked" | "teammates" | "teammateId" | "expertLabel"
>;

/** Who is picked — a teammate, a past talent, or the vetted expert — and how the trigger names it. */
export function resolveTalentPick({
  talents,
  assigneeId,
  bestMatchAvailable = true,
  expertPicked = bestMatchAvailable,
  teammates = NO_TEAMMATES,
  teammateId = null,
  expertLabel = EXPERT_TRIGGER_LABEL,
}: TalentPickInput) {
  const teammate = teammates.find((member) => member.id === teammateId) ?? null;
  const selected = teammate ? null : (talents.find((talent) => talent.id === assigneeId) ?? null);
  const expertSelected = bestMatchAvailable && expertPicked && !teammate && !selected;
  const label = teammate
    ? teammate.isViewer
      ? "You"
      : teammate.name
    : (selected?.name ?? (expertSelected ? expertLabel : PICK_TEAMMATE_LABEL));
  // Until someone is picked, Send waits: the trigger keeps saying so on a narrow toolbar.
  const needsTeammatePick = !teammate && !selected && !expertSelected;
  const selectedValue = teammate
    ? teammateItemValue(teammate.id)
    : selected
      ? talentItemValue(selected.id)
      : expertSelected
        ? EXPERT_ITEM_VALUE
        : undefined;
  return { teammate, selected, expertSelected, label, needsTeammatePick, selectedValue };
}

/**
 * The people a Human task can go to, filtered by `query`, for the assignee picker and the new-chat
 * settings card. Rows are `CommandItem`s, so a `Command` must hold it.
 */
export function HumanAssigneeItems({
  query,
  surface,
  onDone,
  ...props
}: Omit<HumanTalentSelectorProps, "disabled" | "compact" | "attached" | "showIcon" | "expertLabel" | "className"> & {
  query: string;
  surface: PickerSurface;
  /** A pick is made; the surface holding the list closes. */
  onDone: () => void;
}) {
  const {
    talents,
    onChange,
    bestMatchAvailable = true,
    talentPlanMissing = false,
    teammates = NO_TEAMMATES,
    onTeammateChange,
    projectName = null,
    viewerCanAddToProject = false,
    projectAccessKnown = true,
  } = props;
  const { teammate, selected, expertSelected } = resolveTalentPick(props);
  const billingVisible = useBillingVisible();
  const upgradeHref = !isNativeShell() && billingVisible ? TALENT_PLANS_PATH : null;
  return (
    <AssigneePickerList
      query={query}
      surface={surface}
      projectName={projectName}
      teammates={teammates}
      teammateId={teammate?.id ?? null}
      onTeammateChange={
        onTeammateChange
          ? (id: string) => {
              onTeammateChange(id);
              onDone();
            }
          : undefined
      }
      viewerCanAddToProject={viewerCanAddToProject}
      projectAccessKnown={projectAccessKnown}
      talents={talents}
      talentId={selected?.id ?? null}
      onTalentChange={(id: string | null) => {
        onChange(id);
        onDone();
      }}
      bestMatchAvailable={bestMatchAvailable}
      expertSelected={expertSelected}
      talentPlanMissing={talentPlanMissing}
      showTalents={bestMatchAvailable && !talentPlanMissing}
      upgradeHref={upgradeHref}
    />
  );
}
