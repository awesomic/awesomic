import type { ReactElement } from "react";
import type { AgentEventEnvelope, AgentEventPayload } from "../../api/agent-session";
import { RunningStatus } from "./RunningStatus";

type TaskVmRecovery = NonNullable<Extract<AgentEventPayload, { type: "lifecycle" }>["taskVmRecovery"]>;
const TASK_VM_RECOVERY_TERMINAL_STATUSES = new Set(["idle", "error", "interrupted", "archived"]);

function TaskVmRecoveryNotice({
  recovery,
  startedAtMs,
}: {
  recovery: TaskVmRecovery;
  startedAtMs: number;
}): ReactElement {
  if (recovery.state === "reconnecting") {
    return <RunningStatus startedAtMs={startedAtMs} label="Reconnecting…" />;
  }
  if (recovery.state === "reconnected") {
    return (
      <p className="text-xs text-muted-foreground" role="status">
        Reconnected.
      </p>
    );
  }

  const lossCopy =
    recovery.loss === "unknown"
      ? "Loss unknown — Awesomic could not determine exactly which project changes were not saved."
      : recovery.knownLossCount === 0
        ? "Known loss: no unsaved paths confirmed."
        : `Known unsaved paths: ${recovery.knownLossCount}.`;
  return (
    <div className="rounded-md bg-surface px-3 py-2 text-studio-chat-ui text-muted-foreground" role="status">
      <p className="font-medium text-foreground">We couldn’t reconnect this workspace</p>
      <p>Awesomic stopped this turn instead of running it again.</p>
      <p className="mt-1 text-text-muted">
        Published {recovery.publishedCount} · Synced {recovery.syncedCount} · Skipped {recovery.skippedCount}
      </p>
      <p className="text-text-muted">{lossCopy}</p>
    </div>
  );
}

/** Show only the latest recovery episode in the current user turn. */
export function TaskVmRecoveryTail({
  envelopes,
  hasPriorRows,
}: {
  envelopes: readonly AgentEventEnvelope[];
  hasPriorRows: boolean;
}): ReactElement | null {
  const latestUserSeq = envelopes.reduce(
    (latest, envelope) =>
      envelope.content.type === "message" && envelope.content.role === "user" ? Math.max(latest, envelope.seq) : latest,
    -1,
  );
  const recoveryEnvelope = [...envelopes]
    .reverse()
    .find(
      (envelope) =>
        envelope.seq > latestUserSeq &&
        envelope.content.type === "lifecycle" &&
        envelope.content.taskVmRecovery !== undefined,
    );
  const recovery = recoveryEnvelope?.content.type === "lifecycle" ? recoveryEnvelope.content.taskVmRecovery : undefined;
  if (!recoveryEnvelope || !recovery) return null;
  if (
    recovery.state !== "failed" &&
    envelopes.some(
      (envelope) =>
        envelope.seq > recoveryEnvelope.seq &&
        ((envelope.content.type === "message" && envelope.content.role === "assistant") ||
          (envelope.content.type === "lifecycle" &&
            envelope.content.taskVmRecovery === undefined &&
            TASK_VM_RECOVERY_TERMINAL_STATUSES.has(envelope.content.status))),
    )
  ) {
    return null;
  }
  const startedAtMs = Date.parse(recoveryEnvelope.createdAt);
  return (
    <div className={hasPriorRows ? "mt-3" : ""}>
      <TaskVmRecoveryNotice recovery={recovery} startedAtMs={Number.isFinite(startedAtMs) ? startedAtMs : Date.now()} />
    </div>
  );
}
