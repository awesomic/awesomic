import type { ReactElement } from "react";
import type { AgentSessionStatus } from "../../api/agent-session";
import type { InstantReadBootView } from "../../lib/instant-read-boot";
import { LIVE_AGENT_ACTIVITY_READY } from "../../lib/live-agent-activity";
import { liveActivityLabel } from "../../lib/live-agent-activity-label";
import { selectLiveActivity, useChatSessionStore } from "../../stores/chat-session-store";
import { InstantReadBoot } from "./InstantReadBoot";
import { formatPendingAssistantStatus, PendingAssistantStatus } from "./RunningStatus";

interface PendingAssistantRowProps {
  status: AgentSessionStatus | null;
  assistantLabel: string;
  startedAtMs: number | null;
  instantRead: InstantReadBootView | null;
  /** The turn waits for the project's computer to wake or boot. */
  preparing?: boolean;
}

export function PendingAssistantRow({
  status,
  assistantLabel,
  startedAtMs,
  instantRead,
  preparing = false,
}: PendingAssistantRowProps): ReactElement {
  const liveActivity = useChatSessionStore(selectLiveActivity);
  if (instantRead) return <InstantReadBoot view={instantRead} pendingStartedAtMs={startedAtMs} />;
  const queued = status === "queued";
  const activityLabel = liveActivity && !queued ? liveActivityLabel(liveActivity) : null;
  const working = liveActivity !== null && liveActivity.phase !== LIVE_AGENT_ACTIVITY_READY && !queued;
  return (
    <div className="flex justify-start">
      <div className="agent-message-assistant text-left">
        <div className="mb-1 flex items-center gap-2 text-studio-chat-meta text-text-muted">
          <span className="font-medium text-muted-foreground">{assistantLabel}</span>
          <span>{queued ? "Queued" : working ? "Working" : "Starting"}</span>
        </div>
        <div className="inline-flex items-center gap-2 rounded-md border border-border bg-app-bg px-3 py-2 text-sm text-muted-foreground">
          <span
            className={["agent-activity-dots", queued ? "agent-activity-dots--queued" : ""].join(" ")}
            aria-hidden="true"
          >
            <span />
            <span />
            <span />
            <span />
            <span />
            <span />
          </span>
          {startedAtMs !== null && Number.isFinite(startedAtMs) ? (
            <PendingAssistantStatus
              startedAtMs={startedAtMs}
              queued={queued}
              preparing={preparing}
              activityLabel={activityLabel}
            />
          ) : (
            <span>{formatPendingAssistantStatus(0, queued, preparing, activityLabel)}</span>
          )}
        </div>
      </div>
    </div>
  );
}
