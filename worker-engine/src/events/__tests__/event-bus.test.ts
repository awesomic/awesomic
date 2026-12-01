/**
 * Tests for the Event Bus module.
 * Uses mock Redis and PG to test pub/sub and persistence logic.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { EventEnvelope, EventType } from "@/shared/index.ts";
import type { EventBus, EventCallback } from "../event-bus.ts";
import { createEventBus } from "../event-bus.ts";
import type { EventStore } from "../event-store.ts";
import type { SeqGenerator } from "../seq-generator.ts";

// --- Mock factories ---

function createMockEventStore(): EventStore & {
  persisted: EventEnvelope[];
  loaded: EventEnvelope[];
} {
  const persisted: EventEnvelope[] = [];
  const loaded: EventEnvelope[] = [];

  return {
    persisted,
    loaded,
    async persist(envelope: EventEnvelope): Promise<void> {
      persisted.push(envelope);
    },
    async loadByRun(_runId: string, _afterSeq = 0): Promise<EventEnvelope[]> {
      return loaded.filter((e) => e.seq > (_afterSeq ?? 0));
    },
  };
}

function createMockSeqGenerator(): SeqGenerator & { counters: Map<string, number> } {
  const counters = new Map<string, number>();

  return {
    counters,
    async next(runId: string): Promise<number> {
      const current = counters.get(runId) ?? 0;
      const next = current + 1;
      counters.set(runId, next);
      return next;
    },
    async current(runId: string): Promise<number> {
      return counters.get(runId) ?? 0;
    },
    async reset(runId: string): Promise<void> {
      counters.delete(runId);
    },
  };
}

// Redis mock that behaves like ioredis for pub/sub
class MockRedis extends EventEmitter {
  private subscriptions = new Set<string>();
  private publishedMessages: Array<{ channel: string; message: string }> = [];

  async publish(channel: string, message: string): Promise<number> {
    this.publishedMessages.push({ channel, message });
    // Simulate delivering to subscribers
    this.emit("message", channel, message);
    return 1;
  }

  async subscribe(channel: string): Promise<void> {
    this.subscriptions.add(channel);
  }

  async unsubscribe(channel: string): Promise<void> {
    this.subscriptions.delete(channel);
  }

  disconnect(): void {
    this.removeAllListeners();
  }

  getPublished(): Array<{ channel: string; message: string }> {
    return this.publishedMessages;
  }

  getSubscriptions(): Set<string> {
    return this.subscriptions;
  }
}

// --- Tests ---

describe("EventBus", () => {
  let pubClient: MockRedis;
  let subClient: MockRedis;
  let eventStore: ReturnType<typeof createMockEventStore>;
  let seqGenerator: ReturnType<typeof createMockSeqGenerator>;
  let eventBus: EventBus;

  beforeEach(() => {
    pubClient = new MockRedis();
    subClient = new MockRedis();
    eventStore = createMockEventStore();
    seqGenerator = createMockSeqGenerator();
    eventBus = createEventBus(
      pubClient as unknown as import("ioredis").default,
      subClient as unknown as import("ioredis").default,
      eventStore,
      seqGenerator,
    );
  });

  test("publish() persists event to store and publishes to Redis", async () => {
    const envelope: EventEnvelope = {
      id: "evt-1",
      run_id: "run-1",
      seq: 1,
      type: "lifecycle",
      payload: { status: "running" },
      created_at: new Date(),
    };

    await eventBus.publish(envelope);

    // Check persistence
    expect(eventStore.persisted).toHaveLength(1);
    expect(eventStore.persisted[0]?.id).toBe("evt-1");

    // Check Redis publish
    const published = pubClient.getPublished();
    expect(published).toHaveLength(1);
    expect(published[0]?.channel).toBe("run:run-1:events");
    expect(JSON.parse(published[0]?.message ?? "{}")).toMatchObject({
      id: "evt-1",
      run_id: "run-1",
      seq: 1,
    });
  });

  test("emit() auto-generates id and seq number", async () => {
    const envelope = await eventBus.emit("run-2", "step", { step_id: "s-1" });

    expect(envelope.id).toBeTruthy();
    expect(envelope.run_id).toBe("run-2");
    expect(envelope.seq).toBe(1);
    expect(envelope.type).toBe("step");
    expect(envelope.payload).toEqual({ step_id: "s-1" });
    expect(envelope.created_at).toBeInstanceOf(Date);

    // Verify seq increment
    const envelope2 = await eventBus.emit("run-2", "tool", { tool: "bash" });
    expect(envelope2.seq).toBe(2);
  });

  test("emit() uses separate seq counters per run", async () => {
    const e1 = await eventBus.emit("run-a", "lifecycle", {});
    const e2 = await eventBus.emit("run-b", "lifecycle", {});
    const e3 = await eventBus.emit("run-a", "step", {});

    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(1);
    expect(e3.seq).toBe(2);
  });

  test("subscribe() receives events published to that run", async () => {
    const received: EventEnvelope[] = [];
    const callback: EventCallback = (env) => received.push(env);

    await eventBus.subscribe("run-3", callback);

    // Verify subscription was registered
    expect(subClient.getSubscriptions().has("run:run-3:events")).toBe(true);

    // Publish an event
    await eventBus.emit("run-3", "lifecycle", { status: "queued" });

    // The sub client should receive it via the "message" event
    // Since we're using pub client to publish and sub client listens,
    // we need to simulate the message delivery to sub client.
    // In real ioredis, the sub client receives it. In our mock,
    // we emit on pub client. Let's simulate:
    const published = pubClient.getPublished();
    if (published.length > 0) {
      const msg = published[published.length - 1];
      if (msg) {
        subClient.emit("message", msg.channel, msg.message);
      }
    }

    expect(received).toHaveLength(1);
    expect(received[0]?.run_id).toBe("run-3");
  });

  test("unsubscribe() removes subscription", async () => {
    const received: EventEnvelope[] = [];
    const cb: EventCallback = (env) => received.push(env);
    await eventBus.subscribe("run-4", cb);

    expect(subClient.getSubscriptions().has("run:run-4:events")).toBe(true);

    await eventBus.unsubscribe("run-4", cb);

    expect(subClient.getSubscriptions().has("run:run-4:events")).toBe(false);
  });

  test("multiple subscribers on the same run both receive events", async () => {
    const a: EventEnvelope[] = [];
    const b: EventEnvelope[] = [];
    const cbA: EventCallback = (env) => a.push(env);
    const cbB: EventCallback = (env) => b.push(env);

    await eventBus.subscribe("run-multi", cbA);
    await eventBus.subscribe("run-multi", cbB);

    await eventBus.emit("run-multi", "lifecycle", { status: "queued" });
    const published = pubClient.getPublished();
    const last = published[published.length - 1];
    if (last) subClient.emit("message", last.channel, last.message);

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(a[0]?.run_id).toBe("run-multi");
  });

  test("unsubscribing one of several subscribers keeps others alive", async () => {
    const a: EventEnvelope[] = [];
    const b: EventEnvelope[] = [];
    const cbA: EventCallback = (env) => a.push(env);
    const cbB: EventCallback = (env) => b.push(env);

    await eventBus.subscribe("run-share", cbA);
    await eventBus.subscribe("run-share", cbB);

    // The race we are guarding against: A detaches while B is still listening.
    await eventBus.unsubscribe("run-share", cbA);

    // Redis channel must remain subscribed because B is still attached.
    expect(subClient.getSubscriptions().has("run:run-share:events")).toBe(true);

    await eventBus.emit("run-share", "lifecycle", { status: "running" });
    const published = pubClient.getPublished();
    const last = published[published.length - 1];
    if (last) subClient.emit("message", last.channel, last.message);

    expect(a).toHaveLength(0);
    expect(b).toHaveLength(1);

    await eventBus.unsubscribe("run-share", cbB);
    expect(subClient.getSubscriptions().has("run:run-share:events")).toBe(false);
  });

  test("unsubscribe with unknown callback is a no-op", async () => {
    const cb: EventCallback = () => {};
    await eventBus.subscribe("run-noop", cb);

    // A different callback reference should not tear down the Redis subscription.
    await eventBus.unsubscribe("run-noop", () => {});
    expect(subClient.getSubscriptions().has("run:run-noop:events")).toBe(true);

    await eventBus.unsubscribe("run-noop", cb);
    expect(subClient.getSubscriptions().has("run:run-noop:events")).toBe(false);
  });

  test("shutdown() cleans up all subscriptions", async () => {
    await eventBus.subscribe("run-a", () => {});
    await eventBus.subscribe("run-b", () => {});

    await eventBus.shutdown();

    expect(subClient.getSubscriptions().size).toBe(0);
  });

  test("publish() handles multiple event types", async () => {
    const types: EventType[] = ["lifecycle", "step", "tool", "artifact", "error", "image"];

    for (const type of types) {
      await eventBus.emit("run-types", type, { type });
    }

    expect(eventStore.persisted).toHaveLength(6);
    expect(seqGenerator.counters.get("run-types")).toBe(6);
  });
});
