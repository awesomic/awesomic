import { cva } from "class-variance-authority";
import type { ReactElement } from "react";
import type { ExecutionStatus, ScheduleStatus } from "@/api/scheduled-runs";
import { Badge } from "@/components/ui";

type BadgeVariant = "success" | "warning" | "destructive" | "neutral" | "info";

const SCHEDULE_VARIANT: Record<ScheduleStatus, BadgeVariant> = {
  active: "success",
  paused: "warning",
  completed: "neutral",
  archived: "neutral",
};

const EXECUTION_VARIANT: Record<ExecutionStatus, BadgeVariant> = {
  pending: "neutral",
  enqueued: "info",
  running: "info",
  succeeded: "success",
  failed: "destructive",
  skipped: "neutral",
};

/** What a person reads for a run's status on the Scheduled runs page. */
const EXECUTION_STATUS_LABEL: Record<ExecutionStatus, string> = {
  pending: "Pending",
  enqueued: "Queued",
  running: "Running",
  succeeded: "Succeeded",
  failed: "Failed",
  skipped: "Skipped",
};

const executionDot = cva("size-1.5 shrink-0 rounded-full bg-current", {
  variants: {
    status: {
      pending: "",
      enqueued: "",
      running: "animate-pulse motion-reduce:animate-none",
      succeeded: "",
      failed: "",
      skipped: "",
    },
  },
});

export function ScheduleStatusBadge({ status }: { status: ScheduleStatus }): ReactElement {
  return <Badge variant={SCHEDULE_VARIANT[status]}>{status}</Badge>;
}

export function ExecutionStatusBadge({ status }: { status: ExecutionStatus }): ReactElement {
  return <Badge variant={EXECUTION_VARIANT[status]}>{status}</Badge>;
}

/** The same run status with a leading dot and a readable label (Scheduled runs page). */
export function ExecutionStatusDotBadge({ status }: { status: ExecutionStatus }): ReactElement {
  return (
    <Badge variant={EXECUTION_VARIANT[status]}>
      <span aria-hidden="true" className={executionDot({ status })} />
      {EXECUTION_STATUS_LABEL[status]}
    </Badge>
  );
}
