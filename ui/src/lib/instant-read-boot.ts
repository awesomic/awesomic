import type { AgentEventEnvelope, AgentEventPayload, AgentSessionStatus } from "../api/agent-session";
import { resolveAgentTurnStartedAtMs } from "./agent-turn-timing";
import { hasUnansweredProviderLimit } from "./provider-auth-failure";

export const INSTANT_READ_COLD_START_MS = 30_000;
export const INSTANT_READ_COLD_START_COPY = "Still setting up a fresh machine for you — up to a minute.";
export const INSTANT_READ_SUBMISSION_STATE_KEY = "instantReadSubmittedSessionId";
export type InstantReadDeliveryOrigin = "live" | "replay";

export function buildInstantReadSubmissionState(
  sessionId: string,
): Record<typeof INSTANT_READ_SUBMISSION_STATE_KEY, string> {
  return { [INSTANT_READ_SUBMISSION_STATE_KEY]: sessionId };
}

export function readInstantReadSubmissionState(state: unknown): string | null {
  if (typeof state !== "object" || state === null) return null;
  const sessionId = (state as Record<string, unknown>)[INSTANT_READ_SUBMISSION_STATE_KEY];
  return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : null;
}

/** An Instant Read boot note: the one row the worker may persist below rows it already published. */
export function isInstantReadNoteEnvelope(envelope: AgentEventEnvelope): boolean {
  return envelope.content.type === "boot_note" && envelope.content.kind === "instant_read";
}

export function resolveInstantReadDeliveryOrigin(
  transportOrigin: InstantReadDeliveryOrigin,
  envelopeSessionId: string,
  locallySubmittedSessionId: string | null,
): InstantReadDeliveryOrigin {
  return envelopeSessionId === locallySubmittedSessionId ? "live" : transportOrigin;
}

export function shouldClearInstantReadSubmission(
  activeSessionId: string | null,
  locallySubmittedSessionId: string | null,
): boolean {
  return (
    activeSessionId !== null && locallySubmittedSessionId !== null && activeSessionId !== locallySubmittedSessionId
  );
}

type LifecyclePayload = Extract<AgentEventPayload, { type: "lifecycle" }>;

export interface InstantReadBootView {
  envelopeId: string;
  sessionId: string;
  text: string;
  turnId: string;
  createdAt: string;
  startedAtMs: number;
  isCurrentTurn: boolean;
  contextLine: string | null;
  tickerLine: string | null;
  showColdStart: boolean;
}

export function deriveInstantReadBootView({
  envelopes,
  isPending,
  nowMs,
}: {
  envelopes: readonly AgentEventEnvelope[];
  isPending: boolean;
  nowMs: number;
}): InstantReadBootView | null {
  const note = latestInstantReadEnvelope(envelopes);
  if (!note || note.content.type !== "boot_note") return null;
  const notePayload = note.content;

  const turnEnvelope = envelopes.find(
    (envelope) =>
      envelope.id === notePayload.turnId && envelope.content.type === "message" && envelope.content.role === "user",
  );
  const noteStartedAtMs = parsedTimeMs(note.createdAt) ?? nowMs;
  const startedAtMs =
    resolveAgentTurnStartedAtMs({
      userCreatedAt: turnEnvelope?.createdAt,
      fallbackStartedAtMs: noteStartedAtMs,
    }) ?? nowMs;
  const running = latestRunningLifecycleAfter(envelopes, note.seq);
  const latestUserTurn = latestUserEnvelope(envelopes);

  return {
    envelopeId: note.id,
    sessionId: note.sessionId,
    text: notePayload.text,
    turnId: notePayload.turnId,
    createdAt: note.createdAt,
    startedAtMs,
    isCurrentTurn: latestUserTurn?.id === notePayload.turnId,
    contextLine: running ? contextLine(running) : null,
    tickerLine: running ? tickerLine(running) : null,
    showColdStart: isPending && nowMs - startedAtMs >= INSTANT_READ_COLD_START_MS,
  };
}

export function isVisibleAgentProgressEnvelope(envelope: AgentEventEnvelope): boolean {
  const payload = envelope.content;
  switch (payload.type) {
    case "message":
      return payload.role === "assistant";
    case "thinking":
    case "tool_use":
    case "tool_result":
    case "agent_question":
    case "file_write":
    case "sub_agent":
    case "error":
    case "compact_boundary":
    case "model_fallback":
    case "tool_summary":
      return true;
    case "lifecycle":
      // The dropped-run wait shows its own "Reconnecting" status in the chat.
      return payload.providerReconnect !== undefined;
    case "agent_answer":
    case "boot_note":
      return false;
    default: {
      const _never: never = payload;
      void _never;
      return false;
    }
  }
}

export function shouldShowPendingAssistant(
  envelopes: readonly AgentEventEnvelope[],
  sessionStatus: AgentSessionStatus | null,
): boolean {
  if (hasUnansweredProviderLimit(envelopes)) return false;
  if (sessionStatus !== "queued" && sessionStatus !== "running") return false;

  let latestUserSeq = Number.NEGATIVE_INFINITY;
  let latestVisibleAgentSeq = Number.NEGATIVE_INFINITY;

  for (const envelope of envelopes) {
    if (envelope.content.type === "message" && envelope.content.role === "user") {
      latestUserSeq = Math.max(latestUserSeq, envelope.seq);
    } else if (isVisibleAgentProgressEnvelope(envelope)) {
      latestVisibleAgentSeq = Math.max(latestVisibleAgentSeq, envelope.seq);
    }
  }

  if (latestUserSeq === Number.NEGATIVE_INFINITY) return latestVisibleAgentSeq === Number.NEGATIVE_INFINITY;
  return latestVisibleAgentSeq < latestUserSeq;
}

export function instantReadKey(sessionId: string, turnId: string): string {
  return `${sessionId}:${turnId}`;
}

function latestInstantReadEnvelope(envelopes: readonly AgentEventEnvelope[]): AgentEventEnvelope | null {
  let latest: AgentEventEnvelope | null = null;
  for (const envelope of envelopes) {
    if (envelope.content.type !== "boot_note" || envelope.content.kind !== "instant_read") continue;
    if (!latest || envelope.seq > latest.seq) latest = envelope;
  }
  return latest;
}

function latestUserEnvelope(envelopes: readonly AgentEventEnvelope[]): AgentEventEnvelope | null {
  let latest: AgentEventEnvelope | null = null;
  for (const envelope of envelopes) {
    if (envelope.content.type !== "message" || envelope.content.role !== "user") continue;
    if (!latest || envelope.seq > latest.seq) latest = envelope;
  }
  return latest;
}

function latestRunningLifecycleAfter(
  envelopes: readonly AgentEventEnvelope[],
  afterSeq: number,
): LifecyclePayload | null {
  let latest: { seq: number; payload: LifecyclePayload } | null = null;
  for (const envelope of envelopes) {
    if (envelope.seq <= afterSeq || envelope.content.type !== "lifecycle" || envelope.content.status !== "running") {
      continue;
    }
    if (!latest || envelope.seq > latest.seq) latest = { seq: envelope.seq, payload: envelope.content };
  }
  return latest?.payload ?? null;
}

function contextLine(payload: LifecyclePayload): string | null {
  const facts: string[] = [];
  const files = telemetryCount(payload.timing?.workspacePushFiles);
  const model = telemetryLabel(payload.providerInit?.model);
  const tools = telemetryCount(payload.providerInit?.toolCount);

  if (files !== null) facts.push(`${files} ${files === 1 ? "file" : "files"} synced`);
  if (model !== null) facts.push(`${model} ready`);
  if (tools !== null) facts.push(`${tools} ${tools === 1 ? "tool" : "tools"} online`);

  return facts.length > 0 ? `Warming up your studio — ${facts.join(", ")}.` : null;
}

function tickerLine(payload: LifecyclePayload): string | null {
  const facts: string[] = [];
  const provider = telemetryLabel(payload.providerInit?.provider);
  const model = telemetryLabel(payload.providerInit?.model);
  const mcpServers = telemetryCount(payload.providerInit?.mcpServerCount);
  const queueWait = telemetryDuration(payload.timing?.queueWaitMs);
  const sandboxAcquire = telemetryDuration(payload.timing?.sandboxAcquireMs);
  const workspacePush = telemetryDuration(payload.timing?.workspacePushMs);
  const pushedBytes = telemetryBytes(payload.timing?.workspacePushBytes);

  if (provider !== null) facts.push(provider[0]?.toUpperCase() + provider.slice(1));
  if (model !== null) facts.push(model);
  if (mcpServers !== null) facts.push(`${mcpServers} MCP ${mcpServers === 1 ? "server" : "servers"}`);
  if (queueWait !== null) facts.push(`queue ${queueWait}`);
  if (sandboxAcquire !== null) facts.push(`sandbox ${sandboxAcquire}`);
  if (workspacePush !== null) facts.push(`sync ${workspacePush}`);
  if (pushedBytes !== null) facts.push(`${pushedBytes} pushed`);

  return facts.length > 0 ? facts.join(" · ") : null;
}

function telemetryCount(value: number | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function telemetryLabel(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const label = value.trim();
  return label.length > 0 ? label : null;
}

function telemetryDuration(value: number | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (value < 1_000) return `${Math.round(value)}ms`;
  return `${trimTrailingZero((value / 1_000).toFixed(1))}s`;
}

function telemetryBytes(value: number | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  if (value < 1_024) return `${Math.round(value)} B`;
  if (value < 1_048_576) return `${trimTrailingZero((value / 1_024).toFixed(1))} KB`;
  return `${trimTrailingZero((value / 1_048_576).toFixed(1))} MB`;
}

function trimTrailingZero(value: string): string {
  return value.endsWith(".0") ? value.slice(0, -2) : value;
}

function parsedTimeMs(value: string | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}
