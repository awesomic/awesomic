import { cva } from "class-variance-authority";
import {
  Bot,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  CircleStop,
  CircleX,
  Eye,
  FileClock,
  FilePen,
  LoaderCircle,
  Pause,
} from "lucide-react";
import type { ComponentType } from "react";
import type { HomeTask } from "@/api/home";
import claudeLogo from "@/assets/provider-logos/claude-code.svg";
import codexLogo from "@/assets/provider-logos/codex.svg";
import cursorLogo from "@/assets/provider-logos/cursor.svg";
import opencodeLogo from "@/assets/provider-logos/opencode.svg";
import { Avatar, AvatarFallback, AvatarImage, Badge, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import type { TaskBillingHoldState } from "@/lib/billing/task-billing-hold";
import { planningBadge } from "@/lib/home-planning";
import { TALENT_MODE_AVAILABLE } from "@/lib/hosted-surfaces";
import { TaskPersonAvatar } from "../assigned-task/task-person-avatar";
import { holdBadgeLabel, TaskHoldBadge } from "./home-task-hold";

type StatusVariant = "outline" | "secondary" | "warning" | "neutral" | "success" | "destructive";
type StatusIcon = ComponentType<{ className?: string; "aria-hidden"?: boolean }>;

interface StatusPresentation {
  icon: StatusIcon;
  variant: StatusVariant;
}

/** One status vocabulary for every card, whoever works on the task. */
type BoardStatus =
  | "In queue"
  | "Draft"
  | "On hold"
  | "In progress"
  | "On review"
  | "Done"
  | "Failed"
  | "Stopped"
  | "Blocked"
  | "Unknown";

/** The agent projection's labels (`home-projection.ts`) in the board's vocabulary. */
const AGENT_BOARD_STATUS: Readonly<Record<string, BoardStatus>> = {
  Draft: "Draft",
  Queued: "In queue",
  Accepted: "In queue",
  Running: "In progress",
  Compacting: "In progress",
  "Waiting for you": "On review",
  Review: "On review",
  Completed: "Done",
  Failed: "Failed",
  // The turn was stopped before it finished: the task stays in Active until they finish or move it.
  Stopped: "Stopped",
  // Written by a person moving an agent task to On hold (the agent-move work, migration 311).
  "On hold": "On hold",
};

/** The talent task statuses, already in the board's vocabulary. */
const HUMAN_BOARD_STATUS: Readonly<Record<string, BoardStatus>> = {
  "In queue": "In queue",
  "On hold": "On hold",
  "In progress": "In progress",
  "On review": "On review",
  Done: "Done",
};

/**
 * A task's own stage (`work_items.stage`), sent as the status of a task with no chat yet or one a
 * person re-staged from the task header (chat v1). The ids never collide with a projection label.
 */
const WORK_ITEM_STAGE_STATUS: Readonly<Record<string, BoardStatus>> = {
  todo: "In queue",
  in_progress: "In progress",
  needs_review: "On review",
  blocked: "Blocked",
  on_hold: "On hold",
  done: "Done",
};

/** What the worker sends when it does not know a status; the only label that means Unknown as-is. */
const UNKNOWN_SOURCE_STATUS = "Unknown status";

/** A status this build does not know reads as Unknown rather than a confident stand-in. */
export function boardStatus(task: HomeTask): BoardStatus {
  // A task a person assigned is a Human card whose status still comes in the agent projection's
  // labels (the worker's teammate card reads `tasks.status` through them).
  const teammate = task.participants[0]?.kind === "teammate";
  const known = task.source === "human" && !teammate ? HUMAN_BOARD_STATUS : AGENT_BOARD_STATUS;
  return known[task.sourceStatus] ?? WORK_ITEM_STAGE_STATUS[task.sourceStatus] ?? "Unknown";
}

/**
 * The badge's words. A talent task's status is one the worker already recognised by its id, so
 * a title this build has no mapping for (new wording or casing) is still shown as written,
 * not as Unknown.
 */
export function boardStatusLabel(task: HomeTask): string {
  const status = boardStatus(task);
  if (status !== "Unknown" || task.source !== "human" || task.sourceStatus === UNKNOWN_SOURCE_STATUS) return status;
  return task.sourceStatus;
}

function statusPresentation(status: BoardStatus): StatusPresentation {
  if (status === "Failed") return { icon: CircleX, variant: "destructive" };
  if (status === "On hold") return { icon: Pause, variant: "neutral" };
  if (status === "Stopped") return { icon: CircleStop, variant: "neutral" };
  if (status === "Blocked") return { icon: CircleAlert, variant: "warning" };
  if (status === "On review") return { icon: Eye, variant: "outline" };
  if (status === "Done") return { icon: CircleCheck, variant: "success" };
  if (status === "In progress") return { icon: LoaderCircle, variant: "secondary" };
  if (status === "Draft") return { icon: FilePen, variant: "outline" };
  if (status === "Unknown") return { icon: CircleHelp, variant: "neutral" };
  return { icon: FileClock, variant: "outline" };
}

function firstInitial(name: string): string {
  return name.trim().charAt(0).toUpperCase() || "?";
}

/** `participants[].state` of a teammate card; mirrors `TEAMMATE_PARTICIPANT_STATE` in the worker's home projection. */
const TEAMMATE_STATE = { assigned: "assigned", assignedBy: "assigned_by", unassigned: "unassigned" } as const;

/** The chip and its mark: a talent's face is how people recognise them, so their photo is a size up. */
const assigneeChipVariants = cva(
  "inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-md bg-muted py-0.5 pr-2",
  { variants: { kind: { agent: "pl-1", talent: "pl-0.5" } } },
);
const assigneeMarkVariants = cva("relative flex shrink-0", {
  variants: { kind: { agent: "size-4", talent: "size-5" } },
});

const PROVIDER_LOGOS: Readonly<Record<string, string>> = {
  claude: claudeLogo,
  codex: codexLogo,
  cursor: cursorLogo,
  opencode: opencodeLogo,
};

/** The provider mark of an agent card, or null for a talent card or a provider without one. */
export function providerLogo(task: HomeTask): string | null {
  const participant = task.participants[0];
  if (!participant || participant.kind !== "agent") return null;
  return PROVIDER_LOGOS[participant.id] ?? null;
}

/**
 * Who is on the task, followed by their role, but never "AI agent · AI agent", which is what
 * happens when the participant's own name already is the role.
 *
 * "Matching a talent" means the Marketplace is looking for one, which only a participant in the
 * matching state says. A Talent task with no participant has no talent yet: its brief may still
 * be waiting for a plan, so it says so instead of claiming a search that never started.
 */
/**
 * A teammate card names the other person: who assigned it, on the assignee's card
 * (`assigned_by`); the assignee on everyone else's; nobody once the assignee left.
 */
function teammateLabel(participant: HomeTask["participants"][number]): string {
  if (participant.state === TEAMMATE_STATE.assignedBy) return `From ${participant.name}`;
  if (participant.state === TEAMMATE_STATE.unassigned) return "Unassigned";
  return `${participant.name} · Teammate`;
}

function assignee(task: HomeTask): { label: string; matching: boolean } {
  const participant = task.participants[0];
  if (participant?.kind === "teammate") return { label: teammateLabel(participant), matching: false };
  if (task.source === "human" && participant?.state === "matching")
    return { label: "Matching a talent", matching: true };
  if (task.source === "human" && !participant) return { label: "No talent yet", matching: false };
  // Without Talent mode every card is an agent's, so the agent's name alone says it.
  if (!TALENT_MODE_AVAILABLE && task.source === "agent")
    return { label: participant?.name ?? "AI agent", matching: false };
  const name = participant?.name ?? (task.source === "agent" ? "AI agent" : "Talent");
  const role = task.source === "agent" ? "AI agent" : "Talent";
  return { label: name === role ? role : `${name} · ${role}`, matching: false };
}

/**
 * `reason` is what the user owes when this badge stands in for "Needs you" (a failure, a Talent
 * status as written): it stays one hover away and is read to screen readers, as on that badge.
 */
export function TaskStatusBadge({ task, reason }: { task: HomeTask; reason?: string | null }) {
  const status = boardStatus(task);
  const label = boardStatusLabel(task);
  // A talent title shown as written gets the neutral "waiting" look, not the Unknown one.
  const { icon: Icon, variant } = statusPresentation(label === status ? status : "In queue");
  return (
    <Badge variant={variant} title={reason ?? undefined}>
      <Icon aria-hidden className={cn("mr-1 size-3", status === "In progress" && "motion-safe:animate-spin")} />
      {label}
      {reason && <span className="sr-only">: {reason}</span>}
    </Badge>
  );
}

/** The user owes the next step; the reason stays one hover away instead of a line on the card. */
function TaskNeedsYouBadge({ task }: { task: HomeTask }) {
  if (!task.needsYou) return null;
  return (
    <Badge variant="warning" data-testid="home-task-needs-you" title={task.attentionReason ?? undefined}>
      <CircleAlert aria-hidden className="mr-1 size-3" />
      Needs you
      {task.attentionReason && <span className="sr-only">: {task.attentionReason}</span>}
    </Badge>
  );
}

/** The chip's visible words: the provider or the talent, without the role the label repeats. */
export function assigneeShortName(task: HomeTask): string {
  const participant = task.participants[0];
  const { label, matching } = assignee(task);
  if (matching) return label;
  // A teammate card always says who the other person is to you: "From Olivia", "Daria · Teammate".
  if (participant?.kind === "teammate") return teammateLabel(participant);
  // "Claude agent" reads as "Claude"; the generic "AI agent" keeps its full name.
  if (task.source === "agent") return participant?.name.replace(/(?<!^AI) agent$/, "") || "AI agent";
  // A Talent task with no participant says it has no talent yet, rather than the bare role.
  return participant?.name ?? label;
}

/**
 * Who works on the task as a chip under its title: the provider mark or the talent's avatar, then
 * their name, and "Unread" for screen readers (the card shows the dot); the full "who · role" stays
 * one hover away.
 */
export function TaskAssigneeChip({ task, id }: { task: HomeTask; id?: string }) {
  const participant = task.participants[0];
  const { label, matching } = assignee(task);
  const logo = providerLogo(task);
  // A person's face: a talent, or a teammate the task was assigned to.
  const talent = task.source !== "agent" || participant?.kind === "teammate";
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span id={id} className={assigneeChipVariants({ kind: talent ? "talent" : "agent" })}>
          <span className={assigneeMarkVariants({ kind: talent ? "talent" : "agent" })}>
            {!talent ? (
              <span
                aria-hidden
                // White on purpose: the provider marks are drawn for a white tile (their brand assets).
                // Without a mark the tile follows the theme, so the fallback icon stays legible.
                className={cn(
                  "flex size-4 items-center justify-center rounded-full border border-border",
                  logo ? "bg-white" : "bg-background",
                )}
              >
                {logo ? (
                  <img src={logo} alt="" className="size-2.5 object-contain" />
                ) : (
                  <Bot className="size-3 text-muted-foreground" />
                )}
              </span>
            ) : participant?.kind === "teammate" && participant.state !== TEAMMATE_STATE.unassigned ? (
              <TaskPersonAvatar aria-hidden person={participant} size="sm" compact />
            ) : (
              <Avatar
                aria-hidden
                size="sm"
                className={cn("size-5! shrink-0", matching && "border border-dashed border-muted-foreground/60")}
              >
                {participant?.avatarUrl && <AvatarImage src={participant.avatarUrl} alt="" />}
                <AvatarFallback className="bg-background text-xs leading-none font-semibold text-foreground!">
                  {/* A talent that is being matched, or none yet, has no face to show: the chip
                      carries a plain empty mark instead of a borrowed initial. */}
                  {matching || !participant || participant.state === TEAMMATE_STATE.unassigned
                    ? ""
                    : firstInitial(participant.name)}
                </AvatarFallback>
              </Avatar>
            )}
          </span>
          <span aria-hidden className="truncate text-xs leading-4 text-muted-foreground">
            {assigneeShortName(task)}
          </span>
          <span className="sr-only">{label}</span>
          {task.unread && <span className="sr-only">Unread</span>}
        </span>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/**
 * The one state a card shows beside its column and unread dot, most specific first: a problem
 * (Failed, Blocked, Stopped), then a billing hold, a brief being planned, or a Talent status shown
 * as written, each of which already says what the user owes; then "Needs you" in place of the
 * generic status it explains; and last the status, unless it only repeats the column.
 */
type TaskStateBadge = "status" | "hold" | "planning" | "needs_you" | null;

const PROBLEM_STATUSES: ReadonlySet<BoardStatus> = new Set(["Failed", "Blocked", "Stopped"]);

export function taskStateBadge(task: HomeTask, holdState: TaskBillingHoldState | null = null): TaskStateBadge {
  const status = boardStatus(task);
  if (PROBLEM_STATUSES.has(status)) return "status";
  if (holdBadgeLabel(holdState)) return "hold";
  if (planningBadge(task)) return "planning";
  if (boardStatusLabel(task) !== status) return "status";
  if (task.needsYou) return "needs_you";
  if (task.column === "on_hold" && status === "On hold") return null;
  if (task.column === "done" && status === "Done") return null;
  return "status";
}

export function TaskMetadata({
  task,
  holdState,
  id,
}: {
  task: HomeTask;
  /** A billing hold's state for this viewer (`useHomeTaskHold`); null on every other task. */
  holdState: TaskBillingHoldState | null;
  id?: string;
}) {
  const planning = planningBadge(task);
  const badge = taskStateBadge(task, holdState);
  if (!badge) return null;
  return (
    <div id={id} className="flex min-w-0 flex-wrap items-center gap-1.5">
      {badge === "needs_you" ? (
        <TaskNeedsYouBadge task={task} />
      ) : badge === "planning" && planning ? (
        <>
          <Badge variant="outline" data-testid="home-task-planning">
            {planning.state === "ready" ? (
              <CircleCheck aria-hidden className="mr-1 size-3" />
            ) : (
              <FilePen aria-hidden className="mr-1 size-3" />
            )}
            {planning.label}
          </Badge>
          {planning.progress && <span className="text-xs text-muted-foreground">{planning.progress}</span>}
        </>
      ) : badge === "hold" ? (
        <TaskHoldBadge state={holdState} />
      ) : (
        <TaskStatusBadge task={task} reason={task.needsYou ? task.attentionReason : null} />
      )}
    </div>
  );
}
