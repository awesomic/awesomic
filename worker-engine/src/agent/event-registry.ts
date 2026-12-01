import type { AgentEventEnvelope, AgentEventPayload, AgentEventType } from "@/shared/types/events.ts";

export interface AgentExternalEventInput {
  id?: string;
  role: AgentEventEnvelope["role"];
  type: AgentEventType;
  content: AgentEventPayload;
  parentId?: string | null;
  subagentId?: string | null;
}

export interface AgentExternalEventRegistry {
  register(
    sessionId: string,
    emit: (input: AgentExternalEventInput) => AgentEventEnvelope,
    reserve: (input: AgentExternalEventInput) => AgentEventEnvelope,
    publishReserved: (envelopes: readonly AgentEventEnvelope[]) => void,
  ): () => void;
  emit(sessionId: string, input: AgentExternalEventInput): AgentEventEnvelope | null;
  /** Allocate live-turn sequence identities without exposing an uncommitted database fact. */
  reserve(sessionId: string, input: AgentExternalEventInput): AgentEventEnvelope | null;
  /** Send already-committed reserved envelopes through the live turn's ordinary event queue. */
  publishReserved(sessionId: string, envelopes: readonly AgentEventEnvelope[]): boolean;
  has(sessionId: string): boolean;
}

export function createAgentExternalEventRegistry(): AgentExternalEventRegistry {
  const emitters = new Map<string, (input: AgentExternalEventInput) => AgentEventEnvelope>();
  const reservers = new Map<string, (input: AgentExternalEventInput) => AgentEventEnvelope>();
  const reservedPublishers = new Map<string, (envelopes: readonly AgentEventEnvelope[]) => void>();
  const emittedBySession = new Map<string, Map<string, { signature: string; envelope: AgentEventEnvelope }>>();
  const remember = (
    sessionId: string,
    input: AgentExternalEventInput,
    produce: (input: AgentExternalEventInput) => AgentEventEnvelope,
  ): AgentEventEnvelope => {
    if (!input.id) return produce(input);
    const signature = JSON.stringify(input);
    const emitted = emittedBySession.get(sessionId);
    const existing = emitted?.get(input.id);
    if (existing) {
      if (existing.signature !== signature)
        throw new Error("External agent event id was reused with different content");
      return existing.envelope;
    }
    const envelope = produce(input);
    emitted?.set(input.id, { signature, envelope });
    return envelope;
  };
  return {
    register(sessionId, emit, reserve, publishReserved) {
      emitters.set(sessionId, emit);
      reservers.set(sessionId, reserve);
      reservedPublishers.set(sessionId, publishReserved);
      emittedBySession.set(sessionId, new Map());
      return () => {
        if (emitters.get(sessionId) === emit) {
          emitters.delete(sessionId);
          reservers.delete(sessionId);
          reservedPublishers.delete(sessionId);
          emittedBySession.delete(sessionId);
        }
      };
    },
    emit(sessionId, input) {
      const emit = emitters.get(sessionId);
      if (!emit) return null;
      return remember(sessionId, input, emit);
    },
    reserve(sessionId, input) {
      const reserve = reservers.get(sessionId);
      if (!reserve) return null;
      return remember(sessionId, input, reserve);
    },
    publishReserved(sessionId, envelopes) {
      const publish = reservedPublishers.get(sessionId);
      if (!publish) return false;
      publish(envelopes);
      return true;
    },
    has(sessionId) {
      return emitters.has(sessionId);
    },
  };
}
