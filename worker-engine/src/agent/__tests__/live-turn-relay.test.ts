import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { flushMicrotasks } from "@/__tests__/helpers.ts";
import {
  type AgentExternalEventInput,
  type AgentExternalEventRegistry,
  createAgentExternalEventRegistry,
} from "@/agent/event-registry.ts";
import {
  emitOnLiveTurn,
  type LiveTurnEventInput,
  type LiveTurnWriters,
  reserveOnLiveTurn,
  withLiveTurnRelay,
} from "@/agent/live-turn-relay.ts";
import { FakeRedis } from "@/agent/run-agent/__tests__/fake-redis.ts";
import { deriveSomicSecretSubkey, SOMIC_SECRET_ENC_KEY_ENV } from "@/secrets/key-material.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TEST_KEY = "b".repeat(64);
const CHANNEL = "agent-live-turn:request";
const LIVE_TURN_OWNER_KEY_REFRESH_MS = 5_000;
let savedKey: string | undefined;

beforeAll(() => {
  savedKey = process.env[SOMIC_SECRET_ENC_KEY_ENV];
  process.env[SOMIC_SECRET_ENC_KEY_ENV] = TEST_KEY;
});
afterAll(() => {
  if (savedKey === undefined) delete process.env[SOMIC_SECRET_ENC_KEY_ENV];
  else process.env[SOMIC_SECRET_ENC_KEY_ENV] = savedKey;
});
afterEach(() => {
  jest.useRealTimers();
});

const card = (): LiveTurnEventInput => ({
  id: randomUUID(),
  role: "assistant",
  type: "agent_question",
  content: {
    type: "agent_question",
    questionId: randomUUID(),
    header: "Layout",
    question: "Which layout?",
    options: [],
    multiSelect: false,
    allowFreeText: true,
    status: "pending",
  },
});

function publisherFor(redis: FakeRedis, onRefreshEval: () => void = () => undefined) {
  return {
    publish: (channel: string, message: string) => redis.publish(channel, message),
    rpush: (key: string, value: string) => redis.rpush(key, value),
    expire: () => redis.expire(),
    set: (key: string, value: string, mode: "PX", ttlMs: number) => redis.set(key, value, mode, ttlMs),
    get: (key: string) => redis.get(key),
    eval: (script: string, numKeys: number, key: string, ...args: string[]) => {
      // Refresh is the relay's only eval with both the owner id and TTL; delete has only the owner id.
      if (args.length === 2) onRefreshEval();
      return redis.eval(script, numKeys, key, args[0] as string, args[1]);
    },
    duplicate: () => redis.blocking(),
  };
}

/** One worker: its own registry and relay on the shared Redis. */
async function startWorker(redis: FakeRedis, publisher = publisherFor(redis)) {
  const warnings: string[] = [];
  const subscriber = redis.subscriber();
  const writers: LiveTurnWriters & { eventRegistry: AgentExternalEventRegistry } = await withLiveTurnRelay(
    { eventRegistry: createAgentExternalEventRegistry() },
    { subscriber, publisher, log: { warn: (message) => void warnings.push(message) } },
  );
  // Turns register in the relay's registry, which keeps their owner keys.
  return { writers, eventRegistry: writers.eventRegistry, warnings, subscriber };
}

const OWNER_UNKNOWN = `Could not confirm which worker runs session ${SESSION_ID}'s turn`;

/** A live turn as `loop.ts` registers it, numbering from its own counter. */
function startLiveTurn(eventRegistry: AgentExternalEventRegistry, startSeq: number) {
  let seq = startSeq;
  const pushed: AgentEventEnvelope[] = [];
  const envelope = (input: AgentExternalEventInput): AgentEventEnvelope => ({
    id: input.id ?? randomUUID(),
    session_id: SESSION_ID,
    seq: ++seq,
    role: input.role,
    message_type: input.type,
    content: input.content,
    parent_id: input.parentId ?? null,
    subagent_id: input.subagentId ?? null,
    created_at: new Date(),
  });
  const unregister = eventRegistry.register(
    SESSION_ID,
    (input) => {
      const env = envelope(input);
      pushed.push(env);
      return env;
    },
    envelope,
    (envelopes) => void pushed.push(...envelopes),
  );
  return { pushed, unregister, nextSeq: () => seq + 1 };
}

function signedRequest(payload: Record<string, unknown>): string {
  const body = JSON.stringify(payload);
  const key = deriveSomicSecretSubkey(TEST_KEY, "agent-live-turn-relay-v1");
  return JSON.stringify({ payload: body, signature: createHmac("sha256", key).update(body).digest("base64url") });
}

describe("live-turn relay", () => {
  test("a row from another worker is numbered by the live turn and shown through its stream", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const caller = await startWorker(redis);
    const turn = startLiveTurn(owner.eventRegistry, 7);
    try {
      const input = card();
      const reservation = await reserveOnLiveTurn(caller.writers, SESSION_ID, [input]);
      expect(reservation?.envelopes.map((env) => [env.id, env.seq])).toEqual([[input.id, 8]]);
      expect(turn.nextSeq()).toBe(9);
      expect(await reservation?.publish(reservation.envelopes)).toBe(true);
      expect(turn.pushed.map((env) => [env.id, env.seq])).toEqual([[input.id, 8]]);

      const answerInput: LiveTurnEventInput = {
        id: randomUUID(),
        role: "user",
        type: "agent_answer",
        content: {
          type: "agent_answer",
          questionId: randomUUID(),
          selectedOptionIds: [],
          selectedOptions: [],
          freeText: "Grid",
          text: "Grid",
        },
      };
      const emitted = await emitOnLiveTurn(caller.writers, SESSION_ID, answerInput);
      expect(emitted?.seq).toBe(9);
      expect(turn.pushed.at(-1)?.id).toBe(answerInput.id);
    } finally {
      turn.unregister();
    }
  });

  test("with no live turn on any worker the caller learns it at once and numbers from the table", async () => {
    const redis = new FakeRedis();
    await startWorker(redis);
    await startWorker(redis);
    const caller = await startWorker(redis);
    const started = Date.now();
    expect(await reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).toBeNull();
    expect(await emitOnLiveTurn(caller.writers, SESSION_ID, card())).toBeNull();
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("a lone worker does not wait for anyone", async () => {
    const caller = await startWorker(new FakeRedis());
    const started = Date.now();
    expect(await reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).toBeNull();
    expect(Date.now() - started).toBeLessThan(100);
  });

  test("a worker that never replies leaves ownership unknown, so the write fails instead of using the table", async () => {
    const redis = new FakeRedis();
    // A worker whose live turn holds the session but whose event loop never gets to the request.
    const silent = redis.subscriber();
    silent.on("message", () => undefined);
    await silent.subscribe(CHANNEL);
    const caller = await startWorker(redis);
    const started = Date.now();
    await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).rejects.toThrow(OWNER_UNKNOWN);
    await expect(emitOnLiveTurn(caller.writers, SESSION_ID, card())).rejects.toThrow(OWNER_UNKNOWN);
    expect(Date.now() - started).toBeGreaterThanOrEqual(3_800);
  }, 10_000);

  test("while this worker's own listener reconnects, the live turn's worker still numbers the row", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const caller = await startWorker(redis);
    // PUBLISH now counts one receiver: the owner, not this worker.
    caller.subscriber.close();
    const turn = startLiveTurn(owner.eventRegistry, 4);
    try {
      const reservation = await reserveOnLiveTurn(caller.writers, SESSION_ID, [card()]);
      expect(reservation?.envelopes.map((env) => env.seq)).toEqual([5]);
    } finally {
      turn.unregister();
    }
  });

  test("while the turn's own worker cannot hear requests, its owner key fails the write instead of the table", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const caller = await startWorker(redis);
    const turn = startLiveTurn(owner.eventRegistry, 4);
    // The turn keeps running, but its worker's listener is reconnecting: every listener PUBLISH reaches says "not mine".
    owner.subscriber.close();
    try {
      await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).rejects.toThrow(OWNER_UNKNOWN);
      await expect(emitOnLiveTurn(caller.writers, SESSION_ID, card())).rejects.toThrow(OWNER_UNKNOWN);
      expect(turn.nextSeq()).toBe(5);
    } finally {
      turn.unregister();
    }
    // Once the turn ends its key is gone, and every "not mine" again means no turn holds the chat.
    expect(await reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).toBeNull();
  });

  test("a turn's owner key outlives an earlier registration and survives the previous owner's late delete", async () => {
    const redis = new FakeRedis();
    const previous = await startWorker(redis);
    const next = await startWorker(redis);
    const caller = await startWorker(redis);
    const ownerKey = `agent-live-turn:owner:${SESSION_ID}`;
    // A recovery registers the turn again before the first registration ends.
    const first = startLiveTurn(previous.eventRegistry, 0);
    const recovered = startLiveTurn(previous.eventRegistry, 0);
    first.unregister();
    await Bun.sleep(5);
    expect(await redis.get(ownerKey)).not.toBeNull();
    // The next turn claims the session on another worker before the previous worker's delete lands.
    const nextTurn = startLiveTurn(next.eventRegistry, 0);
    await Bun.sleep(5);
    recovered.unregister();
    await Bun.sleep(5);
    try {
      expect(await redis.get(ownerKey)).not.toBeNull();
      next.subscriber.close();
      await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).rejects.toThrow(OWNER_UNKNOWN);
    } finally {
      nextTurn.unregister();
    }
    await Bun.sleep(5);
    expect(await redis.get(ownerKey)).toBeNull();
  });

  test("the previous turn's worker never takes the key back on its refresh tick", async () => {
    jest.useFakeTimers();
    const redis = new FakeRedis();
    let nextRefreshes = 0;
    let previousRefreshes = 0;
    // Started first, so its 5 s refresh fires before the previous worker's.
    const next = await startWorker(
      redis,
      publisherFor(redis, () => (nextRefreshes += 1)),
    );
    const previous = await startWorker(
      redis,
      publisherFor(redis, () => (previousRefreshes += 1)),
    );
    const caller = await startWorker(redis);
    const ownerKey = `agent-live-turn:owner:${SESSION_ID}`;
    const ending = startLiveTurn(previous.eventRegistry, 0);
    await Promise.resolve();
    // The next turn claims the session while the previous one has not unregistered yet.
    const nextTurn = startLiveTurn(next.eventRegistry, 0);
    await Promise.resolve();
    const claimed = await redis.get(ownerKey);
    try {
      // Both workers' refresh ticks pass during the overlap.
      jest.advanceTimersByTime(LIVE_TURN_OWNER_KEY_REFRESH_MS);
      await flushMicrotasks();
      expect([nextRefreshes, previousRefreshes]).toEqual([1, 1]);
      expect(await redis.get(ownerKey)).toBe(claimed);
      ending.unregister();
      await Promise.resolve();
      expect(await redis.get(ownerKey)).toBe(claimed);
      next.subscriber.close();
      await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).rejects.toThrow(OWNER_UNKNOWN);
    } finally {
      try {
        nextTurn.unregister();
      } finally {
        jest.useRealTimers();
      }
    }
  }, 15_000);

  test("an owner key that cannot be read leaves ownership unknown", async () => {
    const redis = new FakeRedis();
    await startWorker(redis);
    const unreadable = { ...publisherFor(redis), get: () => Promise.reject(new Error("Connection is closed.")) };
    const caller = await startWorker(redis, unreadable);
    await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).rejects.toThrow(OWNER_UNKNOWN);
    expect(caller.warnings).toEqual(["live-turn relay could not confirm which worker runs the turn"]);
  });

  test("an unsigned request, or one past its caller's deadline, never touches the live turn", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const turn = startLiveTurn(owner.eventRegistry, 0);
    try {
      const payload = {
        requestId: randomUUID(),
        deadline: Date.now() + 2_000,
        op: "reserve",
        sessionId: SESSION_ID,
        inputs: [card()],
      };
      await redis.publish(CHANNEL, JSON.stringify({ payload: JSON.stringify(payload), signature: "AAAA" }));
      // Signed, but inside the margin before its deadline: the caller is about to give up on it.
      await redis.publish(CHANNEL, signedRequest({ ...payload, requestId: randomUUID(), deadline: Date.now() + 400 }));
      await Bun.sleep(20);
      expect(turn.nextSeq()).toBe(1);
      expect(owner.warnings).toEqual(["refused an unsigned or malformed live-turn relay request"]);
    } finally {
      turn.unregister();
    }
  });

  test("a row type the relay does not carry is refused", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const turn = startLiveTurn(owner.eventRegistry, 0);
    try {
      await redis.publish(
        CHANNEL,
        signedRequest({
          requestId: randomUUID(),
          deadline: Date.now() + 2_000,
          op: "emit",
          sessionId: SESSION_ID,
          inputs: [{ id: randomUUID(), role: "assistant", type: "message", content: { type: "message", text: "hi" } }],
        }),
      );
      await Bun.sleep(20);
      expect(turn.nextSeq()).toBe(1);
      expect(owner.warnings).toEqual(["ignored a malformed live-turn relay request"]);
    } finally {
      turn.unregister();
    }
  });

  test("a live turn that cannot number the row fails the write instead of handing it to the table", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const caller = await startWorker(redis);
    const turn = startLiveTurn(owner.eventRegistry, 0);
    try {
      const input = card();
      expect(await reserveOnLiveTurn(caller.writers, SESSION_ID, [input])).not.toBeNull();
      // The same row id with different content: the turn's registry refuses it, as it would in-process.
      const changed = { ...input, content: { ...input.content, header: "Changed" } } as LiveTurnEventInput;
      await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [changed])).rejects.toThrow(
        `The worker running session ${SESSION_ID}'s turn could not number its row`,
      );
      expect(owner.warnings).toEqual(["live-turn relay request failed on the worker running the turn"]);
    } finally {
      turn.unregister();
    }
  });

  test("publishing after the turn ended tells the caller to show the rows itself", async () => {
    const redis = new FakeRedis();
    const owner = await startWorker(redis);
    const caller = await startWorker(redis);
    const turn = startLiveTurn(owner.eventRegistry, 0);
    const reservation = await reserveOnLiveTurn(caller.writers, SESSION_ID, [card()]);
    turn.unregister();
    expect(await reservation?.publish(reservation.envelopes)).toBe(false);
    expect(turn.pushed).toEqual([]);
  });

  test("a request Redis did not take, or nobody heard, leaves ownership unknown and fails the write", async () => {
    const redis = new FakeRedis();
    const failing = {
      ...publisherFor(redis),
      publish: () => Promise.reject(new Error("Connection is closed.")),
    };
    const caller = await startWorker(redis, failing);
    await expect(reserveOnLiveTurn(caller.writers, SESSION_ID, [card()])).rejects.toThrow(OWNER_UNKNOWN);
    expect(caller.warnings).toEqual(["live-turn relay could not confirm which worker runs the turn"]);

    const deaf = await startWorker(new FakeRedis());
    deaf.subscriber.close();
    await expect(emitOnLiveTurn(deaf.writers, SESSION_ID, card())).rejects.toThrow(OWNER_UNKNOWN);
  });

  test("without the server secret there is no relay", async () => {
    delete process.env[SOMIC_SECRET_ENC_KEY_ENV];
    try {
      const worker = await startWorker(new FakeRedis());
      expect(worker.writers.liveTurnRelay).toBeUndefined();
    } finally {
      process.env[SOMIC_SECRET_ENC_KEY_ENV] = TEST_KEY;
    }
  });
});
