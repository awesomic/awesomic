import { cva } from "class-variance-authority";
import { Check, RotateCcw } from "lucide-react";
import type { ReactElement } from "react";
import { Badge, Button, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui";
import type { AssignedTaskView } from "@/hooks/use-assigned-task-view";
import { AssignedTaskAvatars } from "./task-person-avatar";

/** A person's task is Active or Done; the agent's own run state never stands in for it. */
export function AssignedTaskStatusBadge({ done }: { done: boolean }): ReactElement {
  return (
    <Badge data-testid="assigned-task-status" variant={done ? "success" : "outline"} className="shrink-0 gap-1.5">
      {done ? <Check aria-hidden /> : <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-running" />}
      {done ? "Done" : "Active"}
    </Badge>
  );
}

const headerVariants = cva("shrink-0 border-b border-border/60", {
  variants: {
    compact: {
      // The phone keeps the chat's side gutters and one line under the chat bar.
      true: "px-3 py-1.5",
      false: "px-4 py-2.5",
    },
  },
});

/**
 * The strip under a task's breadcrumb that says whose task it is: both faces,
 * "Assigned to Daria · from you", the assignee's title, and Mark done / Reopen for
 * the two people on the task. On a phone it is one line with an icon action.
 */
export function AssignedTaskHeader({
  view,
  compact = false,
}: {
  view: AssignedTaskView;
  compact?: boolean;
}): ReactElement {
  const { people } = view;
  return (
    <section aria-label="Assignment" className={headerVariants({ compact })}>
      <div className="mx-auto flex w-full max-w-3xl min-w-0 items-center gap-3">
        <AssignedTaskAvatars assignee={people.assignee} creator={people.creator} size={compact ? "sm" : "default"} />
        <AssignedTaskHeadline view={view} compact={compact} />
        {view.canChangeStatus ? <AssignedTaskStatusAction view={view} compact={compact} /> : null}
      </div>
    </section>
  );
}

/**
 * "Assigned to Daria Designer · Brand designer · from you". Only the names and the
 * title truncate; the words that give the line its meaning always stay.
 */
function AssignedTaskHeadline({ view, compact }: { view: AssignedTaskView; compact: boolean }): ReactElement {
  const { to, from } = compact ? view.compactHeadlineParts : view.headlineParts;
  // Your own title tells you nothing; the assignee's tells everyone else who is on it.
  const title = compact || to === "you" ? null : view.assigneeTitle;
  return (
    <p
      className="flex min-w-0 flex-1 items-baseline gap-1 overflow-hidden whitespace-nowrap text-sm text-muted-foreground"
      title={view.headline}
    >
      <span className="shrink-0">Assigned to</span>
      <span className="min-w-0 truncate font-medium text-foreground">{to}</span>
      {title ? <span className="min-w-0 truncate">· {title}</span> : null}
      {from ? (
        <>
          <span className="shrink-0">· from</span>
          <span className="min-w-0 truncate font-medium text-foreground">{from}</span>
        </>
      ) : null}
    </p>
  );
}

function AssignedTaskStatusAction({ view, compact }: { view: AssignedTaskView; compact: boolean }): ReactElement {
  const label = view.done ? "Reopen" : "Mark done";
  const Icon = view.done ? RotateCcw : Check;
  const onClick = () => view.setDone(!view.done);
  if (compact) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="outline" size="icon" aria-label={label} disabled={view.statusBusy} onClick={onClick}>
            <Icon />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Button variant={view.done ? "outline" : "default"} size="sm" disabled={view.statusBusy} onClick={onClick}>
      <Icon data-icon="inline-start" />
      {label}
    </Button>
  );
}
