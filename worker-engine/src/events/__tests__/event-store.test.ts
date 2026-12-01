/**
 * Tests for the EventStore module.
 * Uses a mock PG pool to test persistence and loading logic.
 */

import { beforeEach, describe, expect, test } from "bun:test";
import type { EventEnvelope } from "@/shared/index.ts";
import { DatabaseError } from "@/shared/index.ts";
import type { EventStore } from "../event-store.ts";
import { createEventStore } from "../event-store.ts";

// --- Mock PG Pool ---

interface QueryCall {
  text: string;
  values: unknown[];
}

function createMockPool(options?: { shouldFail?: boolean }) {
  const queryCalls: QueryCall[] = [];
  const storedRows: Record<string, unknown>[] = [];

  return {
    queryCalls,
    storedRows,
    async query<T>(text: string, values?: unknown[]): Promise<{ rows: T[] }> {
      queryCalls.push({ text, values: values ?? [] });

      if (options?.shouldFail) {
        throw new Error("Mock DB failure");
      }

      // Simulate INSERT
      if (text.includes("INSERT")) {
        const row = {
          id: values?.[0],
          run_id: values?.[1],
          seq: values?.[2],
          type: values?.[3],
          payload: values?.[4],
          created_at: values?.[5],
        };
        storedRows.push(row);
        return { rows: [] as T[] };
      }

      // Simulate SELECT
      if (text.includes("SELECT")) {
        const runId = values?.[0] as string;
        const afterSeq = (values?.[1] as number) ?? 0;
        const matching = storedRows
          .filter((r) => r.run_id === runId && (r.seq as number) > afterSeq)
          .sort((a, b) => (a.seq as number) - (b.seq as number));
        return { rows: matching as T[] };
      }

      return { rows: [] as T[] };
    },
  };
}

// --- Tests ---

describe("EventStore", () => {
  let mockPool: ReturnType<typeof createMockPool>;
  let eventStore: EventStore;

  beforeEach(() => {
    mockPool = createMockPool();
    eventStore = createEventStore(mockPool as never);
  });

  test("persist() inserts event into database", async () => {
    const envelope: EventEnvelope = {
      id: "evt-1",
      run_id: "run-1",
      seq: 1,
      type: "lifecycle",
      payload: { status: "running" },
      created_at: new Date("2026-02-11T00:00:00Z"),
    };

    await eventStore.persist(envelope);

    expect(mockPool.queryCalls).toHaveLength(1);
    const call = mockPool.queryCalls[0];
    expect(call?.text).toContain("INSERT INTO run_events");
    expect(call?.values[0]).toBe("evt-1");
    expect(call?.values[1]).toBe("run-1");
    expect(call?.values[2]).toBe(1);
    expect(call?.values[3]).toBe("lifecycle");
  });

  test("persist() uses ON CONFLICT DO NOTHING for idempotent inserts", async () => {
    const envelope: EventEnvelope = {
      id: "evt-2",
      run_id: "run-1",
      seq: 1,
      type: "step",
      payload: {},
      created_at: new Date(),
    };

    await eventStore.persist(envelope);

    const call = mockPool.queryCalls[0];
    expect(call?.text).toContain("ON CONFLICT");
    expect(call?.text).toContain("DO NOTHING");
  });

  test("persist() serializes payload as JSON string", async () => {
    const envelope: EventEnvelope = {
      id: "evt-3",
      run_id: "run-1",
      seq: 2,
      type: "tool",
      payload: { tool: "bash", args: ["ls", "-la"] },
      created_at: new Date(),
    };

    await eventStore.persist(envelope);

    const call = mockPool.queryCalls[0];
    // The 5th value (index 4) is the payload, should be a JSON string
    expect(call?.values[4]).toBe(JSON.stringify({ tool: "bash", args: ["ls", "-la"] }));
  });

  test("persist() throws DatabaseError on failure", async () => {
    const failPool = createMockPool({ shouldFail: true });
    const failStore = createEventStore(failPool as never);

    const envelope: EventEnvelope = {
      id: "evt-4",
      run_id: "run-1",
      seq: 1,
      type: "error",
      payload: {},
      created_at: new Date(),
    };

    await expect(failStore.persist(envelope)).rejects.toBeInstanceOf(DatabaseError);
  });

  test("loadByRun() returns events ordered by seq", async () => {
    // Pre-populate stored rows
    const now = new Date();
    mockPool.storedRows.push(
      { id: "e1", run_id: "run-x", seq: 1, type: "lifecycle", payload: { a: 1 }, created_at: now },
      { id: "e3", run_id: "run-x", seq: 3, type: "tool", payload: { c: 3 }, created_at: now },
      { id: "e2", run_id: "run-x", seq: 2, type: "step", payload: { b: 2 }, created_at: now },
    );

    const events = await eventStore.loadByRun("run-x");

    expect(events).toHaveLength(3);
    expect(events[0]?.seq).toBe(1);
    expect(events[1]?.seq).toBe(2);
    expect(events[2]?.seq).toBe(3);
  });

  test("loadByRun() respects afterSeq parameter", async () => {
    const now = new Date();
    mockPool.storedRows.push(
      { id: "e1", run_id: "run-y", seq: 1, type: "lifecycle", payload: {}, created_at: now },
      { id: "e2", run_id: "run-y", seq: 2, type: "step", payload: {}, created_at: now },
      { id: "e3", run_id: "run-y", seq: 3, type: "tool", payload: {}, created_at: now },
    );

    const events = await eventStore.loadByRun("run-y", 1);

    expect(events).toHaveLength(2);
    expect(events[0]?.seq).toBe(2);
    expect(events[1]?.seq).toBe(3);
  });

  test("loadByRun() returns empty array for non-existent run", async () => {
    const events = await eventStore.loadByRun("nonexistent");
    expect(events).toHaveLength(0);
  });

  test("loadByRun() throws DatabaseError on failure", async () => {
    const failPool = createMockPool({ shouldFail: true });
    const failStore = createEventStore(failPool as never);

    await expect(failStore.loadByRun("run-1")).rejects.toBeInstanceOf(DatabaseError);
  });
});
