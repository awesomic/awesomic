/**
 * Event Bus: Redis Pub/Sub wrapper with persistence.
 *
 * - publish(): persist to DB + publish to Redis channel
 * - subscribe(): listen to real-time events for a run
 * - unsubscribe(): cleanup subscription
 *
 * Channel pattern: `run:{run_id}:events`
 * Uses separate Redis connections for pub and sub (ioredis requirement).
 */

import type Redis from "ioredis";
import type { EventEnvelope, EventType } from "@/shared/index.ts";
import { RedisError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { EventStore } from "./event-store.ts";
import type { SeqGenerator } from "./seq-generator.ts";

const log = createLogger("event-bus");

export type EventCallback = (envelope: EventEnvelope) => void;

export interface EventBus {
  /** Persist event to DB and publish to Redis. */
  publish(envelope: EventEnvelope): Promise<EventEnvelope>;

  /**
   * Convenience method: publish an event with auto-generated id and seq.
   * Caller provides run_id, type, payload. The bus handles seq generation.
   */
  emit(runId: string, type: EventType, payload: Record<string, unknown>): Promise<EventEnvelope>;

  /** Subscribe to real-time events for a specific run. Multiple callbacks per run are supported. */
  subscribe(runId: string, callback: EventCallback): Promise<void>;

  /**
   * Unsubscribe a specific callback. The Redis SUBSCRIBE is only released when
   * the last callback for that run detaches — concurrent subscribers (e.g. an
   * old SSE stream closing while a new one is opening after a re-render) will
   * not prematurely tear each other down.
   */
  unsubscribe(runId: string, callback: EventCallback): Promise<void>;

  /** Shutdown the event bus (disconnect sub client). */
  shutdown(): Promise<void>;
}

function channelKey(runId: string): string {
  return `run:${runId}:events`;
}

export function createEventBus(
  pubClient: Redis,
  subClient: Redis,
  eventStore: EventStore,
  seqGenerator: SeqGenerator,
): EventBus {
  const subscriptions = new Map<string, Set<EventCallback>>();

  // Handle incoming messages on the sub client
  subClient.on("message", (channel: string, message: string) => {
    // Extract run_id from channel pattern `run:{run_id}:events`
    const parts = channel.split(":");
    if (parts.length !== 3 || parts[0] !== "run" || parts[2] !== "events") {
      return;
    }
    const runId = parts[1];
    if (!runId) return;

    const callbacks = subscriptions.get(runId);
    if (!callbacks || callbacks.size === 0) return;

    let envelope: EventEnvelope;
    try {
      envelope = JSON.parse(message) as EventEnvelope;
      envelope.created_at = new Date(envelope.created_at);
    } catch {
      log.error("Failed to parse message", { channel });
      return;
    }

    // Snapshot callbacks so a handler that detaches mid-iteration doesn't skip siblings.
    for (const cb of Array.from(callbacks)) {
      try {
        cb(envelope);
      } catch (err) {
        log.error("Subscriber callback threw", { run_id: runId, error: String(err) });
      }
    }
  });

  return {
    async publish(envelope: EventEnvelope): Promise<EventEnvelope> {
      // 1. Persist to database
      await eventStore.persist(envelope);

      // 2. Publish to Redis channel
      try {
        const channel = channelKey(envelope.run_id);
        await pubClient.publish(channel, JSON.stringify(envelope));
      } catch (err: unknown) {
        throw new RedisError(
          `Failed to publish event to Redis for run ${envelope.run_id}`,
          err instanceof Error ? err : undefined,
        );
      }

      return envelope;
    },

    async emit(runId: string, type: EventType, payload: Record<string, unknown>): Promise<EventEnvelope> {
      const seq = await seqGenerator.next(runId);
      const envelope: EventEnvelope = {
        id: crypto.randomUUID(),
        run_id: runId,
        seq,
        type,
        payload,
        created_at: new Date(),
      };

      return this.publish(envelope);
    },

    async subscribe(runId: string, callback: EventCallback): Promise<void> {
      let callbacks = subscriptions.get(runId);
      const isFirstSubscriber = !callbacks;
      if (!callbacks) {
        callbacks = new Set();
        subscriptions.set(runId, callbacks);
      }
      callbacks.add(callback);

      if (!isFirstSubscriber) return;

      try {
        const channel = channelKey(runId);
        await subClient.subscribe(channel);
      } catch (err: unknown) {
        callbacks.delete(callback);
        if (callbacks.size === 0) subscriptions.delete(runId);
        throw new RedisError(`Failed to subscribe to events for run ${runId}`, err instanceof Error ? err : undefined);
      }
    },

    async unsubscribe(runId: string, callback: EventCallback): Promise<void> {
      const callbacks = subscriptions.get(runId);
      if (!callbacks) return;

      callbacks.delete(callback);
      if (callbacks.size > 0) return; // other subscribers still listening

      subscriptions.delete(runId);
      try {
        const channel = channelKey(runId);
        await subClient.unsubscribe(channel);
      } catch (err: unknown) {
        throw new RedisError(
          `Failed to unsubscribe from events for run ${runId}`,
          err instanceof Error ? err : undefined,
        );
      }
    },

    async shutdown(): Promise<void> {
      const runIds = Array.from(subscriptions.keys());
      subscriptions.clear();
      for (const runId of runIds) {
        try {
          await subClient.unsubscribe(channelKey(runId));
        } catch {
          // Ignore errors during shutdown
        }
      }

      // Disconnect sub client
      try {
        subClient.disconnect();
      } catch {
        // Ignore
      }
    },
  };
}
