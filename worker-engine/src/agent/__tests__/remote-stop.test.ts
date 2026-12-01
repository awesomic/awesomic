import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AgentSession } from "@/agent/session.ts";
import { type AgentInterruptDeps, interruptAgentSessionTurn } from "@/api/routes/agent-interrupt.ts";
import { createAgentInterruptRegistry } from "../interrupts.ts";
import {
  AGENT_STOP_CHANNEL,
  attachRemoteStopListener,
  interruptProviderAccountEverywhere,
  parseAgentStopMessage,
  publishAgentStop,
} from "../remote-stop.ts";

/** In-memory stand-in for Redis pub/sub shared by every "worker" in a test. */
function fakePubSub() {
  const subscribers: Array<{ channels: Set<string>; listeners: Array<(c: string, m: string) => void> }> = [];
  const publisher = {
    publish: async (channel: string, message: string) => {
      let delivered = 0;
      for (const sub of subscribers) {
        if (!sub.channels.has(channel)) continue;
        delivered++;
        for (const listener of sub.listeners) listener(channel, message);
      }
      return delivered;
    },
  };
  function subscriber() {
    const state = { channels: new Set<string>(), listeners: [] as Array<(c: string, m: string) => void> };
    subscribers.push(state);
    const sub = {
      on: (_event: "message", listener: (c: string, m: string) => void) => {
        state.listeners.push(listener);
        return sub;
      },
      subscribe: async (channel: string) => {
        state.channels.add(channel);
        return state.channels.size;
      },
      emit: (channel: string, message: string) => {
        for (const listener of state.listeners) listener(channel, message);
      },
    };
    return sub;
  }
  return { publisher, subscriber };
}

const quietLog = { info: () => undefined, warn: () => undefined };

describe("remote stop listener", () => {
  test("a Stop message aborts the local turn for that session", async () => {
    const { publisher, subscriber } = fakePubSub();
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    const sessionId = randomUUID();
    registry.register(sessionId, controller);
    await attachRemoteStopListener(subscriber() as never, registry, quietLog, "listener");

    await publishAgentStop(publisher, sessionId, "presser");

    expect(controller.signal.aborted).toBe(true);
  });

  test("the worker that took the Stop ignores its own echo", async () => {
    const { publisher, subscriber } = fakePubSub();
    const registry = createAgentInterruptRegistry();
    await attachRemoteStopListener(subscriber() as never, registry, quietLog, "same-worker");
    const sessionId = randomUUID();
    // A follow-up turn registered between the press and the echo must survive it.
    const followUp = new AbortController();
    registry.register(sessionId, followUp);

    await publishAgentStop(publisher, sessionId, "same-worker");

    expect(followUp.signal.aborted).toBe(false);
  });

  test("ignores other channels on the shared connection and malformed payloads", async () => {
    const { subscriber } = fakePubSub();
    const registry = createAgentInterruptRegistry();
    const controller = new AbortController();
    const sessionId = randomUUID();
    registry.register(sessionId, controller);
    const warnings: string[] = [];
    const sub = subscriber();
    await attachRemoteStopListener(sub as never, registry, { info: () => undefined, warn: (m) => warnings.push(m) });

    sub.emit("queue:wake", JSON.stringify({ kind: "session", id: sessionId, origin: "x" }));
    sub.emit(AGENT_STOP_CHANNEL, "not json");
    sub.emit(AGENT_STOP_CHANNEL, JSON.stringify({ kind: "session", id: 42, origin: "x" }));
    sub.emit(AGENT_STOP_CHANNEL, JSON.stringify({ kind: "task", id: sessionId, origin: "x" }));
    sub.emit(AGENT_STOP_CHANNEL, JSON.stringify(null));

    expect(controller.signal.aborted).toBe(false);
    expect(warnings).toHaveLength(4);
  });

  test("a Stop for a session with no local turn is a no-op", async () => {
    const { publisher, subscriber } = fakePubSub();
    const registry = createAgentInterruptRegistry();
    await attachRemoteStopListener(subscriber() as never, registry, quietLog);

    await publishAgentStop(publisher, randomUUID(), "presser");
    // A later turn for an unrelated session registers normally.
    const controller = new AbortController();
    registry.register(randomUUID(), controller);
    expect(controller.signal.aborted).toBe(false);
  });

  test("parses only a known kind with a non-empty id and origin", () => {
    expect(parseAgentStopMessage(JSON.stringify({ kind: "session", id: "s-1", origin: "w" }))).toEqual({
      kind: "session",
      id: "s-1",
      origin: "w",
    });
    expect(parseAgentStopMessage(JSON.stringify({ kind: "provider_account", id: "a-1", origin: "w" }))).toEqual({
      kind: "provider_account",
      id: "a-1",
      origin: "w",
    });
    expect(parseAgentStopMessage(JSON.stringify({ kind: "everything", id: "s-1", origin: "w" }))).toBeNull();
    expect(parseAgentStopMessage(JSON.stringify({ id: "s-1", origin: "w" }))).toBeNull();
    expect(parseAgentStopMessage(JSON.stringify({ kind: "session", id: "s-1" }))).toBeNull();
    expect(parseAgentStopMessage(JSON.stringify({ kind: "session", id: "", origin: "w" }))).toBeNull();
    expect(parseAgentStopMessage("[]")).toBeNull();
    expect(parseAgentStopMessage("{")).toBeNull();
  });
});

describe("provider account revocation across workers", () => {
  test("revoking on one worker ends the account's turns on both, and never another account's", async () => {
    const { publisher, subscriber } = fakePubSub();
    const accountId = randomUUID();
    const oldWorker = createAgentInterruptRegistry();
    const newWorker = createAgentInterruptRegistry();
    const remoteTurn = new AbortController();
    const localTurn = new AbortController();
    const otherAccountTurn = new AbortController();
    oldWorker.registerProviderAccount(accountId, remoteTurn, Promise.resolve());
    oldWorker.registerProviderAccount(randomUUID(), otherAccountTurn, Promise.resolve());
    newWorker.registerProviderAccount(accountId, localTurn, Promise.resolve());
    await attachRemoteStopListener(subscriber() as never, oldWorker, quietLog, "old-worker");
    await attachRemoteStopListener(subscriber() as never, newWorker, quietLog, "new-worker");

    const stoppedHere = await interruptProviderAccountEverywhere(
      newWorker,
      publisher,
      accountId,
      quietLog,
      "new-worker",
    );

    expect(stoppedHere).toBe(1);
    expect(localTurn.signal.aborted).toBe(true);
    expect(remoteTurn.signal.aborted).toBe(true);
    expect(otherAccountTurn.signal.aborted).toBe(false);
  });

  test("a failed publish still ends the local turns", async () => {
    const accountId = randomUUID();
    const registry = createAgentInterruptRegistry();
    const turn = new AbortController();
    registry.registerProviderAccount(accountId, turn, Promise.resolve());
    const warnings: string[] = [];
    const failing = {
      publish: async () => {
        throw new Error("redis down");
      },
    };

    expect(
      await interruptProviderAccountEverywhere(registry, failing, accountId, { warn: (m) => warnings.push(m) }),
    ).toBe(1);
    expect(turn.signal.aborted).toBe(true);
    expect(warnings).toHaveLength(1);
  });
});

describe("Stop across two overlapping workers", () => {
  function runningSessionStore(sessionId: string) {
    const finalized: string[] = [];
    const store = {
      getById: async () =>
        ({
          id: sessionId,
          task_id: "task-a",
          status: "running",
          provider_options: { studio_turn_claim_nonce: "claim-a" },
        }) as unknown as AgentSession,
      latestSeq: async () => 1,
      appendMessage: async () => undefined,
      setStatus: async () => undefined,
      loadMessages: async () => [],
      recordStop: async () => undefined,
      finalizeWithTaskAndMessage: async () => {
        finalized.push("interrupted");
        return { flipped: true, envelope: { seq: 2 } };
      },
    } as unknown as AgentInterruptDeps["store"];
    return { store, finalized };
  }

  test("Stop pressed on the new worker aborts the turn running on the old one", async () => {
    const { publisher, subscriber } = fakePubSub();
    const sessionId = randomUUID();
    const oldWorker = createAgentInterruptRegistry();
    const newWorker = createAgentInterruptRegistry();
    const liveTurn = new AbortController();
    oldWorker.register(sessionId, liveTurn);
    await attachRemoteStopListener(subscriber() as never, oldWorker, quietLog, "old-worker");
    await attachRemoteStopListener(subscriber() as never, newWorker, quietLog);
    const { store, finalized } = runningSessionStore(sessionId);
    const sleeps: number[] = [];

    const result = await interruptAgentSessionTurn(
      { store, interrupts: newWorker, stopPublisher: publisher, sleep: async (ms) => void sleeps.push(ms) },
      sessionId,
    );

    expect(liveTurn.signal.aborted).toBe(true);
    // The owner is still saving its partial reply after the short wait. Forcing the row
    // here would take the seq that reply is saved at and drop it, so the owner settles.
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(2_000);
    expect(result).toEqual({ interrupted: false, status: "running" });
    expect(finalized).toEqual([]);
  });

  test("an orphaned running turn with no other worker listening is still forced to interrupted", async () => {
    const sessionId = randomUUID();
    const { store, finalized } = runningSessionStore(sessionId);
    const sleeps: number[] = [];
    // Only this worker's own listener got the press: nobody else can own the turn.
    const selfOnly = { publish: async () => 1 };

    const result = await interruptAgentSessionTurn(
      {
        store,
        interrupts: createAgentInterruptRegistry(),
        stopPublisher: selfOnly,
        sleep: async (ms) => void sleeps.push(ms),
      },
      sessionId,
    );

    expect(sleeps).toEqual([]);
    expect(result).toEqual({ interrupted: false, status: "interrupted" });
    expect(finalized).toEqual(["interrupted"]);
  });

  test("when the owner saves its own Stop in time, the new worker does not force the row", async () => {
    const { publisher, subscriber } = fakePubSub();
    const sessionId = randomUUID();
    const oldWorker = createAgentInterruptRegistry();
    const newWorker = createAgentInterruptRegistry();
    const liveTurn = new AbortController();
    oldWorker.register(sessionId, liveTurn);
    await attachRemoteStopListener(subscriber() as never, oldWorker, quietLog, "old-worker");
    await attachRemoteStopListener(subscriber() as never, newWorker, quietLog);
    const { store, finalized } = runningSessionStore(sessionId);
    // The owner settles its aborted turn (with the partial reply) as `interrupted`.
    const getById = store.getById.bind(store);
    store.getById = (async (id: string) => {
      const row = await getById(id);
      return liveTurn.signal.aborted ? ({ ...row, status: "interrupted" } as AgentSession) : row;
    }) as typeof store.getById;

    const result = await interruptAgentSessionTurn(
      { store, interrupts: newWorker, stopPublisher: publisher, sleep: async () => undefined },
      sessionId,
    );

    expect(liveTurn.signal.aborted).toBe(true);
    expect(finalized).toEqual([]);
    expect(result.status).toBe("interrupted");
  });

  test("a failed publish never blocks the Stop", async () => {
    const sessionId = randomUUID();
    const { store, finalized } = runningSessionStore(sessionId);
    const failingPublisher = {
      publish: async () => {
        throw new Error("redis down");
      },
    };

    const result = await interruptAgentSessionTurn(
      { store, interrupts: createAgentInterruptRegistry(), stopPublisher: failingPublisher },
      sessionId,
    );

    expect(result.status).toBe("interrupted");
    expect(finalized).toEqual(["interrupted"]);
  });
});
