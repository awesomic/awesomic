/**
 * In-memory pub/sub for the v2 agent loop.
 *
 * The agent worker calls `publish(sessionId, envelope)` after persisting
 * each `AgentEventEnvelope` to `agent_messages`. The SSE handler calls
 * `subscribe(sessionId, callback)` to receive real-time pushes.
 *
 * Side-channel (`publishSide` / `subscribeSide`) carries ephemeral
 * notifications (e.g. `task_renamed`) that are NOT persisted in
 * `agent_messages` and reach the browser as named SSE events.
 *
 * Local fan-out always happens in-process. When given Redis clients the bus
 * also bridges publishes across worker processes (release overlap), keeping
 * the same `ChatEventBus` interface so consumers never change.
 *
 * Implementation notes:
 *   * `Map<sessionId, Set<callback>>` — each subscriber gets its own
 *     callback slot, so `unsubscribe` is O(1) by reference.
 *   * `publish` swallows individual callback errors so one slow client
 *     never blocks the worker — the SSE handler already handles
 *     downstream disconnects.
 */

import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { createLogger } from "@/shared/logger.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

const log = createLogger("chat-event-bus");

export type ChatEventCallback = (envelope: AgentEventEnvelope) => void;

export interface ChatSideEvent {
  type: string;
  payload: Record<string, unknown>;
}

export type ChatSideEventCallback = (event: ChatSideEvent) => void;

/** Legacy wire contract retained for replay/client compatibility. The worker's
 * SESSION_COST_* thresholds are admin-only and no longer publish this event. */
export const SESSION_COST_WARNING_EVENT = "session_cost_warning";

export function sessionCostWarningEvent(level: "warn" | "hard", costUsd: number, thresholdUsd: number): ChatSideEvent {
  return { type: SESSION_COST_WARNING_EVENT, payload: { level, costUsd, thresholdUsd } };
}

export interface ChatEventBus {
  publish(envelope: AgentEventEnvelope): void;
  subscribe(sessionId: string, callback: ChatEventCallback): () => void;
  /**
   * Resolves once events published by other workers for this session reach this
   * process (the Redis SUBSCRIBE is acknowledged). Await it after `subscribe` and
   * before replaying history, or an event published in between is missed. Resolves
   * at once without Redis; a failed subscribe is logged and resolves too.
   * Optional only so in-process test buses need not stub it; createChatEventBus has it.
   */
  whenSubscribed?(sessionId: string): Promise<void>;
  subscriberCount(sessionId: string): number;
  publishSide(sessionId: string, event: ChatSideEvent): void;
  subscribeSide(sessionId: string, callback: ChatSideEventCallback): () => void;
  shutdown(): void;
}

/** Redis channel prefix for cross-process chat events (one channel per session). */
export const CHAT_EVENTS_CHANNEL_PREFIX = "chat-events:";

const REMOTE_KINDS = ["event", "side"] as const;
type RemoteKind = (typeof REMOTE_KINDS)[number];

interface RemoteChatMessage {
  origin: string;
  kind: RemoteKind;
  data: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one Redis message once at the process boundary; null when malformed. */
export function parseRemoteChatMessage(raw: string): RemoteChatMessage | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.origin !== "string" || !isRecord(value.data)) return null;
  const kind = REMOTE_KINDS.find((k) => k === value.kind);
  if (!kind) return null;
  return { origin: value.origin, kind, data: value.data };
}

function toEnvelope(sessionId: string, data: Record<string, unknown>): AgentEventEnvelope | null {
  if (data.session_id !== sessionId || typeof data.created_at !== "string") return null;
  const createdAt = new Date(data.created_at);
  if (Number.isNaN(createdAt.getTime())) return null;
  // Shape beyond these fields was produced by a trusted sibling worker's local envelope.
  return { ...(data as unknown as AgentEventEnvelope), created_at: createdAt };
}

function toSideEvent(data: Record<string, unknown>): ChatSideEvent | null {
  if (typeof data.type !== "string" || !isRecord(data.payload)) return null;
  return { type: data.type, payload: data.payload };
}

/**
 * Without `redis` the bus is process-local. With `redis`, every publish also
 * goes to `chat-events:<sessionId>` so a browser whose SSE landed on another
 * worker (e.g. during a release overlap) still sees the turn live.
 * `sub` may be shared with other listeners: we only add one `message` handler.
 */
export function createChatEventBus(
  redis?: { pub: Redis; sub: Redis },
  onPublish?: (event: AgentEventEnvelope) => Promise<void>,
): ChatEventBus {
  const subscribers = new Map<string, Set<ChatEventCallback>>();
  const sideSubscribers = new Map<string, Set<ChatSideEventCallback>>();
  const selfId = randomUUID();
  const channelOf = (sessionId: string) => CHAT_EVENTS_CHANNEL_PREFIX + sessionId;
  const remoteSubscriptions = new Map<string, Promise<void>>();
  const localCount = (sessionId: string) =>
    (subscribers.get(sessionId)?.size ?? 0) + (sideSubscribers.get(sessionId)?.size ?? 0);

  function deliver(envelope: AgentEventEnvelope): void {
    const set = subscribers.get(envelope.session_id);
    if (!set || set.size === 0) return;
    for (const cb of set) {
      try {
        cb(envelope);
      } catch {
        // never let a slow / faulty subscriber block the publisher
      }
    }
  }

  function deliverSide(sessionId: string, event: ChatSideEvent): void {
    const set = sideSubscribers.get(sessionId);
    if (!set || set.size === 0) return;
    for (const cb of set) {
      try {
        cb(event);
      } catch {
        // best-effort: a faulty SSE writer must not crash the publisher
      }
    }
  }

  function broadcast(sessionId: string, kind: RemoteKind, data: unknown): void {
    if (!redis) return;
    const message = JSON.stringify({ origin: selfId, kind, data });
    redis.pub.publish(channelOf(sessionId), message).catch((err: unknown) => {
      log.warn("chat event broadcast failed", { session_id: sessionId, kind, error: String(err) });
    });
  }

  function onFirstLocal(sessionId: string): void {
    if (!redis || localCount(sessionId) !== 1) return;
    const subscribed = redis.sub.subscribe(channelOf(sessionId)).then(
      () => undefined,
      (err: unknown) => {
        log.warn("chat event channel subscribe failed", { session_id: sessionId, error: String(err) });
      },
    );
    remoteSubscriptions.set(sessionId, subscribed);
  }

  function onLastLocalGone(sessionId: string): void {
    if (!redis || localCount(sessionId) !== 0) return;
    remoteSubscriptions.delete(sessionId);
    redis.sub.unsubscribe(channelOf(sessionId)).catch((err: unknown) => {
      log.warn("chat event channel unsubscribe failed", { session_id: sessionId, error: String(err) });
    });
  }

  function onRemoteMessage(channel: string, raw: string): void {
    if (!channel.startsWith(CHAT_EVENTS_CHANNEL_PREFIX)) return;
    const sessionId = channel.slice(CHAT_EVENTS_CHANNEL_PREFIX.length);
    const message = parseRemoteChatMessage(raw);
    if (!message) {
      log.warn("chat event message dropped: malformed", { channel });
      return;
    }
    if (message.origin === selfId) return;
    if (message.kind === "event") {
      const envelope = toEnvelope(sessionId, message.data);
      if (envelope) deliver(envelope);
      else log.warn("chat event envelope dropped: malformed", { channel });
      return;
    }
    const event = toSideEvent(message.data);
    if (event) deliverSide(sessionId, event);
    else log.warn("chat side event dropped: malformed", { channel });
  }

  redis?.sub.on("message", onRemoteMessage);

  return {
    publish(envelope) {
      // Observer runs only for the persisted local event, never Redis re-delivery.
      // Its failure cannot interrupt agent execution or client delivery.
      if (onPublish) {
        try {
          void onPublish(envelope).catch((error: unknown) =>
            log.warn("chat event observer failed", { error: String(error) }),
          );
        } catch (error) {
          log.warn("chat event observer failed", { error: String(error) });
        }
      }
      deliver(envelope);
      broadcast(envelope.session_id, "event", envelope);
    },

    subscribe(sessionId, callback) {
      let set = subscribers.get(sessionId);
      if (!set) {
        set = new Set();
        subscribers.set(sessionId, set);
      }
      set.add(callback);
      onFirstLocal(sessionId);
      return () => {
        const s = subscribers.get(sessionId);
        if (!s?.delete(callback)) return;
        if (s.size === 0) subscribers.delete(sessionId);
        onLastLocalGone(sessionId);
      };
    },

    whenSubscribed(sessionId) {
      return remoteSubscriptions.get(sessionId) ?? Promise.resolve();
    },

    subscriberCount(sessionId) {
      return subscribers.get(sessionId)?.size ?? 0;
    },

    publishSide(sessionId, event) {
      deliverSide(sessionId, event);
      broadcast(sessionId, "side", event);
    },

    subscribeSide(sessionId, callback) {
      let set = sideSubscribers.get(sessionId);
      if (!set) {
        set = new Set();
        sideSubscribers.set(sessionId, set);
      }
      set.add(callback);
      onFirstLocal(sessionId);
      return () => {
        const s = sideSubscribers.get(sessionId);
        if (!s?.delete(callback)) return;
        if (s.size === 0) sideSubscribers.delete(sessionId);
        onLastLocalGone(sessionId);
      };
    },

    shutdown() {
      const sessionIds = new Set([...subscribers.keys(), ...sideSubscribers.keys()]);
      subscribers.clear();
      sideSubscribers.clear();
      remoteSubscriptions.clear();
      if (!redis) return;
      redis.sub.off("message", onRemoteMessage);
      for (const sessionId of sessionIds) {
        redis.sub.unsubscribe(channelOf(sessionId)).catch(() => {
          /* ignore on shutdown */
        });
      }
    },
  };
}
