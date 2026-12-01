import type { ReactElement } from "react";
import { AgentSessionHeaderStatus } from "@/components/chat/AgentSessionHeaderStatus";
import type { ExternalOrigin } from "@/components/connect/ExternalOriginBadge";
import { AssignedTaskStatusBadge } from "./AssignedTaskHeader";

/**
 * The status beside a task's name. An agent task shows its session's state; a task
 * a person assigned shows Active or Done while the agent is not working on it, so a
 * chat where only people have talked never reads "Finished". A held task says On hold.
 */
export function TaskHeaderStatus({
  origin,
  compact = false,
  display,
  overrideLabel,
  stats,
  assignedDone,
  hideUnstarted = false,
}: {
  origin: ExternalOrigin | null | undefined;
  compact?: boolean;
  display: { isBusy: boolean; label: string; status: string | null; isComposerDisabled: boolean };
  /** A label that outranks the session's (On hold). */
  overrideLabel: string | null;
  stats?: { totalLabel: string | null; toolCount: number; fileCount: number };
  /** Done-ness of an assigned task; null on every other task. */
  assignedDone: boolean | null;
  /**
   * Chat v1: a chat with no session yet (a task saved without starting) has no state to show;
   * without this the badge reads "Loading" forever.
   */
  hideUnstarted?: boolean;
}): ReactElement | null {
  if (hideUnstarted && display.status === null && !overrideLabel && assignedDone === null) return null;
  if (assignedDone !== null && !overrideLabel && !display.isBusy)
    return <AssignedTaskStatusBadge done={assignedDone} />;
  return (
    <AgentSessionHeaderStatus
      origin={origin}
      compact={compact}
      isBusy={display.isBusy}
      label={overrideLabel ?? display.label}
      // Idle behind a dead stream reads "Disconnected" and locks the composer; that keeps its label.
      isFinished={!overrideLabel && display.status === "idle" && !display.isComposerDisabled}
      {...(overrideLabel || compact || !stats ? {} : { stats })}
    />
  );
}
