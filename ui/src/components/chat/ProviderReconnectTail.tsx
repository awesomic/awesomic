import type { ReactElement } from "react";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { RunningStatus } from "./RunningStatus";

type ProviderReconnect = NonNullable<
  Extract<AgentEventEnvelope["content"], { type: "lifecycle" }>["providerReconnect"]
>;

/** The worker's wait before resuming an interrupted agent run, as the chat words it. */
export function providerReconnectLabel({ attempt, maxAttempts, cause }: ProviderReconnect): string {
  if (cause === "provider_capacity") {
    return `The model is busy right now. Studio will retry, try ${attempt} of ${maxAttempts}…`;
  }
  return `Connection to the agent dropped. Reconnecting, try ${attempt} of ${maxAttempts}…`;
}

/**
 * Shown while the agent's run dropped, or its model was busy, and its session
 * waits to resume: only while that wait row is the newest thing in the
 * transcript. The resumed run's first event, or the turn's end, replaces it.
 */
export function ProviderReconnectTail({
  envelopes,
  hasPriorRows,
}: {
  envelopes: readonly AgentEventEnvelope[];
  hasPriorRows: boolean;
}): ReactElement | null {
  const latest = envelopes.reduce<AgentEventEnvelope | null>(
    (newest, envelope) => (newest === null || envelope.seq > newest.seq ? envelope : newest),
    null,
  );
  if (latest?.content.type !== "lifecycle" || !latest.content.providerReconnect) return null;
  const startedAtMs = Date.parse(latest.createdAt);
  return (
    <div className={hasPriorRows ? "mt-3" : ""}>
      <RunningStatus
        startedAtMs={Number.isFinite(startedAtMs) ? startedAtMs : Date.now()}
        label={providerReconnectLabel(latest.content.providerReconnect)}
      />
    </div>
  );
}
