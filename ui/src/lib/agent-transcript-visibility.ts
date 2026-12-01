import type { AgentEventEnvelope } from "../api/agent-session";

export function isTranscriptRenderableEnvelope(envelope: AgentEventEnvelope): boolean {
  const payload = envelope.content;
  if (payload.type !== "lifecycle") return true;
  if (payload.status === "error" && payload.errorCode) return true;
  // A free trial's stop notice (AWE-225) is the one settled-turn row the chat shows.
  if (payload.trialStop) return true;
  return payload.status === "running" && !!payload.authSource && !!payload.provider;
}
