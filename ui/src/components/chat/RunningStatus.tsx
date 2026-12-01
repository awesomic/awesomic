import { LoaderCircle } from "lucide-react";
import type { ReactElement } from "react";
import { useSecondClock } from "../../hooks/use-second-clock";
import { PROJECT_COMPUTER_STARTING_LABEL } from "../../lib/runtime-preparation";

interface RunningStatusProps {
  startedAtMs: number;
  label?: string;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
export const PENDING_ELAPSED_VISIBLE_MS = 60 * SECOND;
export const PENDING_HEAVY_LOAD_MS = 5 * MINUTE;

export function RunningStatus({ startedAtMs, label = "Generating" }: RunningStatusProps): ReactElement {
  const now = useSecondClock();
  const elapsed = formatRunningStatusElapsed(now - startedAtMs);

  return (
    <div className="flex items-center gap-2 text-xs text-muted-foreground" role="status" aria-label={label}>
      <LoaderCircle className="size-3.5 shrink-0 animate-spin" aria-hidden />
      <span className="text-foreground">{label}</span>
      <span aria-hidden>· {elapsed}</span>
    </div>
  );
}

export const PREPARING_PROJECT_COMPUTER_LABEL = PROJECT_COMPUTER_STARTING_LABEL;

export function PendingAssistantStatus({
  startedAtMs,
  queued,
  preparing = false,
  activityLabel = null,
}: {
  startedAtMs: number;
  queued: boolean;
  preparing?: boolean;
  activityLabel?: string | null;
}): ReactElement {
  const now = useSecondClock();
  return <span>{formatPendingAssistantStatus(now - startedAtMs, queued, preparing, activityLabel)}</span>;
}

/**
 * `preparing`: the turn waits for the project's computer to wake, not for load.
 * `activityLabel`: what the agent is live-doing ("Thinking…"); it proves the
 * agent runs, so it replaces the wake and heavy-load wording, never a queue wait.
 */
export function formatPendingAssistantStatus(
  elapsedMs: number,
  queued: boolean,
  preparing = false,
  activityLabel: string | null = null,
): string {
  if (activityLabel && !queued) {
    return elapsedMs <= PENDING_ELAPSED_VISIBLE_MS
      ? activityLabel
      : `${activityLabel} · ${formatRunningStatusElapsed(elapsedMs)}`;
  }
  if (preparing) {
    return elapsedMs <= PENDING_ELAPSED_VISIBLE_MS
      ? PREPARING_PROJECT_COMPUTER_LABEL
      : `${PREPARING_PROJECT_COMPUTER_LABEL} · ${formatRunningStatusElapsed(elapsedMs)}`;
  }
  if (elapsedMs <= PENDING_ELAPSED_VISIBLE_MS) {
    return queued ? "Waiting for the next turn" : "Getting started";
  }
  const elapsed = formatRunningStatusElapsed(elapsedMs);
  if (elapsedMs > PENDING_HEAVY_LOAD_MS) {
    return `Still working — heavy load can add wait time · ${elapsed}`;
  }
  return `Working — ${elapsed}`;
}

/** Whole seconds: the label updates once a second, so finer digits would only ever show a stale value. */
export function formatRunningStatusElapsed(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < MINUTE) return `${Math.floor(safeMs / SECOND)}s`;
  if (safeMs < HOUR) {
    const minutes = Math.floor(safeMs / MINUTE);
    const seconds = Math.floor((safeMs % MINUTE) / SECOND);
    return `${minutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(safeMs / HOUR);
  const minutes = Math.floor((safeMs % HOUR) / MINUTE);
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}
