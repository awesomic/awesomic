import type { AgentEventEnvelope } from "../api/agent-session";
import { formatLocalClock, type LocalClockFormatOptions } from "./local-time";

const SECOND = 1_000;

export interface AgentSessionTimeline {
  startedAtMs: number | null;
  startedAtLabel: string | null;
  totalLabel: string | null;
  timeByEnvelopeId: ReadonlyMap<string, string>;
  toolDurationByEnvelopeId: ReadonlyMap<string, string>;
}

export function buildAgentSessionTimeline(
  envelopes: readonly AgentEventEnvelope[],
  clockOptions?: LocalClockFormatOptions,
): AgentSessionTimeline {
  const startedAtMs = findGenerationStart(envelopes);
  const completedAtMs = startedAtMs === null ? null : findGenerationEnd(envelopes, startedAtMs);
  const timeByEnvelopeId = new Map<string, string>();
  const toolDurationByEnvelopeId = new Map<string, string>();
  const toolStartedAtById = new Map<string, { envelopeId: string; startedAtMs: number }>();

  for (const envelope of envelopes) {
    const createdAtMs = Date.parse(envelope.createdAt);
    if (!Number.isFinite(createdAtMs)) continue;
    if (startedAtMs !== null && createdAtMs >= startedAtMs) {
      timeByEnvelopeId.set(envelope.id, formatLocalClock(createdAtMs, clockOptions));
    }
    if (envelope.content.type === "tool_use") {
      toolStartedAtById.set(envelope.id, { envelopeId: envelope.id, startedAtMs: createdAtMs });
      toolStartedAtById.set(envelope.content.toolUseId, { envelopeId: envelope.id, startedAtMs: createdAtMs });
    } else if (envelope.content.type === "tool_result") {
      const matched = envelope.parentId
        ? toolStartedAtById.get(envelope.parentId)
        : toolStartedAtById.get(envelope.content.toolUseId);
      if (matched && createdAtMs >= matched.startedAtMs) {
        toolDurationByEnvelopeId.set(matched.envelopeId, formatDuration(createdAtMs - matched.startedAtMs));
      }
    }
  }

  return {
    startedAtMs,
    startedAtLabel: startedAtMs === null ? null : formatLocalClock(startedAtMs, clockOptions),
    totalLabel: startedAtMs !== null && completedAtMs !== null ? formatDuration(completedAtMs - startedAtMs) : null,
    timeByEnvelopeId,
    toolDurationByEnvelopeId,
  };
}

export function formatDuration(ms: number): string {
  const safeMs = Math.max(0, ms);
  if (safeMs < SECOND) return "<1s";
  // Round once to the nearest second, then derive every larger unit by carrying
  // from that total — so a label never understates the elapsed time and a
  // sub-unit can never overflow its field. Rounding each component on its own
  // printed impossible labels instead ("60s", "2m 60s", "1h 60m").
  const totalSeconds = Math.round(safeMs / SECOND);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return `${totalMinutes}m ${String(seconds).padStart(2, "0")}s`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

export function formatLiveDuration(ms: number): string {
  const totalTenths = Math.round(Math.max(0, ms) / 100);
  const totalSeconds = totalTenths / 10;
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3_600);
  const secondLabel = `${seconds.toFixed(1).padStart(minutes > 0 || hours > 0 ? 4 : 3, "0")}s`;

  if (hours > 0) return `${hours}h, ${String(minutes).padStart(2, "0")}m, ${secondLabel}`;
  if (minutes > 0) return `${minutes}m, ${secondLabel}`;
  return secondLabel;
}

function findGenerationStart(envelopes: readonly AgentEventEnvelope[]): number | null {
  for (let i = envelopes.length - 1; i >= 0; i--) {
    const envelope = envelopes[i];
    if (envelope?.content.type !== "lifecycle" || envelope.content.status !== "running") continue;
    return parseTime(envelope.createdAt);
  }
  const first = envelopes[0];
  return first ? parseTime(first.createdAt) : null;
}

function findGenerationEnd(envelopes: readonly AgentEventEnvelope[], startedAtMs: number): number | null {
  let terminalAt: number | null = null;
  for (const envelope of envelopes) {
    if (envelope.content.type !== "lifecycle") continue;
    if (!["idle", "interrupted", "error", "archived"].includes(envelope.content.status)) continue;
    const t = parseTime(envelope.createdAt);
    if (t !== null && t >= startedAtMs) terminalAt = t;
  }
  return terminalAt;
}

function parseTime(value: string): number | null {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
