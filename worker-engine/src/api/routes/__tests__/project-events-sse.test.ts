/**
 * Tests for the project-scoped SSE handler.
 *
 * Locks down two contracts the round-2 review flagged:
 *   1. The handler streams the SSE preamble (`retry: 3000`) before any
 *      event so the browser EventSource will reconnect after a drop.
 *   2. `cleanup()` does NOT TDZ-throw when the subscribe attempt fails
 *      before the keepalive timer is armed — the round-2 blocker bug.
 */

import { describe, expect, jest, test } from "bun:test";

import { SSE_ACCESS_RECHECK_INTERVAL_MS } from "@/api/sse-access-revalidation.ts";
import { UserSseConnectionRegistry } from "@/api/user-sse-connection-registry.ts";
import type { ProjectEventBus, ProjectEventCallback } from "@/events/project-event-bus.ts";
import { buildProjectEventsSseResponse } from "../project-events-sse.ts";

const PROJECT_ID = "11111111-2222-3333-4444-555555555555";

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

interface TestBus {
  bus: ProjectEventBus;
  state: { subscriberCalls: number; unsubscribeCalls: number };
  trigger(envelope: unknown): void;
}

function makeBus(opts: { subscribeImpl?: () => Promise<void> } = {}): TestBus {
  let subscriber: ProjectEventCallback | null = null;
  const state = { subscriberCalls: 0, unsubscribeCalls: 0 };
  const bus: ProjectEventBus = {
    async publish() {
      /* no-op */
    },
    async subscribe(_id, cb) {
      state.subscriberCalls += 1;
      if (opts.subscribeImpl) await opts.subscribeImpl();
      subscriber = cb;
    },
    async unsubscribe() {
      state.unsubscribeCalls += 1;
      subscriber = null;
    },
    async shutdown() {
      /* no-op */
    },
  };
  return {
    bus,
    state,
    trigger(envelope: unknown) {
      subscriber?.(envelope as Parameters<ProjectEventCallback>[0]);
    },
  };
}

describe("buildProjectEventsSseResponse", () => {
  test("streams the SSE preamble + a triggered envelope", async () => {
    const { bus, trigger } = makeBus();
    const req = new Request(`http://localhost/projects/${PROJECT_ID}/events`);
    const res = buildProjectEventsSseResponse(bus, req, PROJECT_ID);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("text/event-stream");

    const reader = res.body!.getReader();
    const { value: head } = await reader.read();
    expect(new TextDecoder().decode(head ?? new Uint8Array())).toContain("retry: 3000");

    // Subscribe is async — give the start() callback a tick to register
    // the callback before we synthesise an event.
    await Promise.resolve();
    await Promise.resolve();

    trigger({ type: "project_url_crawled", payload: { source_domain: "stub" }, ts: "now" });
    const { value: body } = await reader.read();
    const text = new TextDecoder().decode(body ?? new Uint8Array());
    expect(text).toContain('"type":"project_url_crawled"');
    expect(text).toContain('"source_domain":"stub"');

    await reader.cancel();
  });

  test("closes the response immediately when the authenticated user is disconnected", async () => {
    const { bus, state } = makeBus();
    const userConnections = new UserSseConnectionRegistry();
    const res = buildProjectEventsSseResponse(
      bus,
      new Request(`http://localhost/projects/${PROJECT_ID}/events`),
      PROJECT_ID,
      "user-1",
      userConnections,
    );
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (!reader) throw new Error("expected project event response body");
    expect((await reader.read()).done).toBe(false);

    userConnections.disconnectUser("user-1");

    expect((await reader.read()).done).toBe(true);
    await Promise.resolve();
    expect(state.unsubscribeCalls).toBe(1);
  });

  test("closes the stream once the periodic access re-check denies, and stays open while access holds or the check fails", async () => {
    jest.useFakeTimers();
    try {
      const { bus, state } = makeBus();
      let access: "allowed" | "db_error" | "revoked" = "allowed";
      const res = buildProjectEventsSseResponse(
        bus,
        new Request(`http://localhost/projects/${PROJECT_ID}/events`),
        PROJECT_ID,
        "user-1",
        undefined,
        async () => {
          if (access === "db_error") throw new Error("db down");
          return access === "allowed";
        },
      );
      const reader = res.body!.getReader();
      expect((await reader.read()).done).toBe(false);
      await flushMicrotasks();

      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
      await flushMicrotasks();
      access = "db_error";
      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
      await flushMicrotasks();
      expect(state.unsubscribeCalls).toBe(0);

      access = "revoked";
      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS);
      await flushMicrotasks();
      expect(state.unsubscribeCalls).toBe(1);
      let done = false;
      for (let i = 0; i < 20 && !done; i += 1) done = (await reader.read()).done;
      expect(done).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a client that disconnects during subscribe leaves no access re-check or keepalive running", async () => {
    jest.useFakeTimers();
    try {
      const abort = new AbortController();
      const { bus, state } = makeBus({
        subscribeImpl: async () => {
          abort.abort();
        },
      });
      let checks = 0;
      const res = buildProjectEventsSseResponse(
        bus,
        new Request(`http://localhost/projects/${PROJECT_ID}/events`, { signal: abort.signal }),
        PROJECT_ID,
        "user-1",
        undefined,
        async () => {
          checks++;
          return true;
        },
      );
      const reader = res.body!.getReader();
      let done = false;
      for (let i = 0; i < 5 && !done; i += 1) done = (await reader.read()).done;
      expect(done).toBe(true);

      jest.advanceTimersByTime(SSE_ACCESS_RECHECK_INTERVAL_MS * 3);
      await flushMicrotasks();
      expect(checks).toBe(0);
      expect(state.unsubscribeCalls).toBe(1);
    } finally {
      jest.useRealTimers();
    }
  });

  test("subscribe failure path does not TDZ-throw on cleanup", async () => {
    // The bug: `cleanup()` referenced `keepaliveTimer` before its const
    // declaration. When `bus.subscribe()` rejects, cleanup runs in the
    // catch block — BEFORE the timer was assigned — and the original
    // code crashed with ReferenceError. The hoisted `let` declaration
    // makes this safe.
    const { bus, state } = makeBus({
      subscribeImpl: async () => {
        throw new Error("redis unreachable");
      },
    });
    const req = new Request(`http://localhost/projects/${PROJECT_ID}/events`);
    const res = buildProjectEventsSseResponse(bus, req, PROJECT_ID);
    expect(res.status).toBe(200);

    // Drain — start() callback must complete without throwing, then close.
    const reader = res.body!.getReader();
    let chunks = 0;
    let done = false;
    while (!done && chunks < 5) {
      const r = await reader.read();
      done = r.done;
      chunks += 1;
    }
    expect(done).toBe(true);
    expect(state.subscriberCalls).toBe(1);
    // Subscribe rejected before completing — symmetric cleanup MUST NOT
    // attempt unsubscribe (no channel registered with the bus yet).
    expect(state.unsubscribeCalls).toBe(0);
  });
});
