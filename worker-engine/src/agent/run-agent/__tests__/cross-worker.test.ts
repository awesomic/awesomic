import { describe, expect, test } from "bun:test";
import type { RunAgentCall, RunAgentOutcome, RunAgentRequest } from "../contract.ts";
import {
  attachRunAgentRequestListener,
  createRunAgentCaller,
  createRunAgentTurnRegistry,
  parseRunAgentRequestMessage,
  RUN_AGENT_CANCELLED_ERROR,
  RUN_AGENT_OWNER_GONE_ERROR,
  RUN_AGENT_OWNER_LOST_ERROR,
  RUN_AGENT_WAIT_OWNER_GONE_ERROR,
  type RunAgentTurnHandler,
  signRunAgentTurnToken,
  startRunAgentRelay,
} from "../cross-worker.ts";
import { createRunAgentTurnHandler, createRunAgentTurnUsage } from "../turn-host.ts";
import { FakeRedis } from "./fake-redis.ts";

const SCOPE = { sessionId: "session-1", turnMessageId: "turn-1" };
const REQUEST: RunAgentRequest = { prompt: "review the page", agent: "codex", isolated: false };
const DONE: RunAgentOutcome = {
  ok: true,
  result: { status: "completed", text: "looks good", provider: "codex", model: "gpt-5.6-terra" },
};
const quietLog = { warn: () => undefined };
const TOKEN_KEY = Buffer.alloc(32, 7);

/** Two workers on one Redis: A owns the turn, B only calls. */
async function twoWorkers(handler: RunAgentTurnHandler, options: { heartbeatIntervalMs?: number } = {}) {
  const redis = new FakeRedis();
  const registryA = createRunAgentTurnRegistry();
  const subA = redis.subscriber();
  await attachRunAgentRequestListener(subA, registryA, redis, quietLog, TOKEN_KEY, options.heartbeatIntervalMs);
  const registryB = createRunAgentTurnRegistry();
  await attachRunAgentRequestListener(
    redis.subscriber(),
    registryB,
    redis,
    quietLog,
    TOKEN_KEY,
    options.heartbeatIntervalMs,
  );
  registryA.register(SCOPE.turnMessageId, handler);
  const callerB = createRunAgentCaller({
    registry: registryB,
    turnTokenKey: TOKEN_KEY,
    publisher: redis,
    openBlockingClient: () => redis.blocking(),
    ackTimeoutSec: 0.05,
    heartbeatTimeoutSec: 0.1,
  });
  return { redis, subA, registryA, callerB };
}

describe("run_agent cross-worker relay", () => {
  test("a call on the owning process goes straight to the turn's handler", async () => {
    const registry = createRunAgentTurnRegistry();
    const seen: RunAgentCall[] = [];
    registry.register(SCOPE.turnMessageId, {
      sessionId: SCOPE.sessionId,
      run: async (request) => {
        seen.push(request);
        return DONE;
      },
    });
    const caller = createRunAgentCaller({
      registry,
      publisher: { publish: async () => Promise.reject(new Error("must not publish")) } as never,
      openBlockingClient: () => {
        throw new Error("must not block");
      },
    });
    expect(await caller.call(SCOPE, REQUEST, new AbortController().signal)).toEqual(DONE);
    expect(seen).toEqual([REQUEST]);
  });

  test("a call that lands on the other worker runs on the owner and returns its outcome", async () => {
    const seen: RunAgentCall[] = [];
    const { callerB } = await twoWorkers({
      sessionId: SCOPE.sessionId,
      run: async (request) => {
        seen.push(request);
        await Bun.sleep(30);
        return DONE;
      },
    });
    expect(await callerB.call(SCOPE, REQUEST, new AbortController().signal)).toEqual(DONE);
    expect(seen).toEqual([REQUEST]);
  });

  test("a wait that lands on the other worker reaches the owner's kept answer", async () => {
    const seen: RunAgentCall[] = [];
    const { callerB } = await twoWorkers({
      sessionId: SCOPE.sessionId,
      run: async (call) => {
        seen.push(call);
        return DONE;
      },
    });
    expect(await callerB.call(SCOPE, { agent_id: "child-1" }, new AbortController().signal)).toEqual(DONE);
    expect(seen).toEqual([{ agent_id: "child-1" }]);
  });

  test("a wait whose owner stops heartbeating ends at once with a terminal error, not a silent hang", async () => {
    const { callerB } = await twoWorkers({
      sessionId: SCOPE.sessionId,
      run: () => new Promise<RunAgentOutcome>(() => undefined),
    });
    const wait = await callerB.call(SCOPE, { agent_id: "child-1" }, new AbortController().signal);
    expect(wait).toEqual({ ok: false, error: RUN_AGENT_WAIT_OWNER_GONE_ERROR });
  });

  test("a wait for a turn no worker owns any more ends at once with the same terminal error", async () => {
    const { callerB, registryA } = await twoWorkers({ sessionId: SCOPE.sessionId, run: async () => DONE });
    // The owner's process went away: nothing serves the turn.
    registryA.register(SCOPE.turnMessageId, { sessionId: SCOPE.sessionId, run: async () => DONE })();
    const wait = await callerB.call(SCOPE, { agent_id: "child-1" }, new AbortController().signal);
    expect(wait).toEqual({ ok: false, error: RUN_AGENT_WAIT_OWNER_GONE_ERROR });
  });

  test("a wait judges its owner by the heartbeat window, not the start's short accept window", async () => {
    const redis = new FakeRedis();
    const owner = createRunAgentTurnRegistry();
    await attachRunAgentRequestListener(redis.subscriber(), owner, redis, quietLog, TOKEN_KEY);
    const caller = createRunAgentCaller({
      registry: createRunAgentTurnRegistry(),
      turnTokenKey: TOKEN_KEY,
      publisher: redis,
      openBlockingClient: () => redis.blocking(),
      ackTimeoutSec: 0.05,
      heartbeatTimeoutSec: 1,
    });
    const timed = async (call: RunAgentCall) => {
      const startedAt = performance.now();
      const outcome = await caller.call(SCOPE, call, new AbortController().signal);
      return { outcome, ms: performance.now() - startedAt };
    };
    // Nobody serves the turn: a start gives up at the accept window, a wait only at the heartbeat window.
    const start = await timed(REQUEST);
    expect(start.outcome).toEqual({ ok: false, error: RUN_AGENT_OWNER_GONE_ERROR });
    expect(start.ms).toBeLessThan(700);
    const wait = await timed({ agent_id: "child-1" });
    expect(wait.outcome).toEqual({ ok: false, error: RUN_AGENT_WAIT_OWNER_GONE_ERROR });
    expect(wait.ms).toBeGreaterThanOrEqual(950);
  });

  test("a long child keeps its caller waiting through heartbeats", async () => {
    const { callerB } = await twoWorkers(
      {
        sessionId: SCOPE.sessionId,
        run: async () => {
          // Longer than the caller's 0.1 s heartbeat window; heartbeats every 20 ms keep it alive.
          await Bun.sleep(250);
          return DONE;
        },
      },
      { heartbeatIntervalMs: 20 },
    );
    expect(await callerB.call(SCOPE, REQUEST, new AbortController().signal)).toEqual(DONE);
  });

  test("a start the owner hears after the caller gave up runs once: the same start again gets its agent_id", async () => {
    const redis = new FakeRedis();
    const owner = createRunAgentTurnRegistry();
    await attachRunAgentRequestListener(redis.subscriber(), owner, redis, quietLog, TOKEN_KEY);
    const billingKeys: (string | undefined)[] = [];
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const handler = createRunAgentTurnHandler({
      turnMessageId: SCOPE.turnMessageId,
      runner: {
        async run(call) {
          billingKeys.push(call.billingOccurrenceKey);
          await released;
          return {
            occurrenceId: call.occurrenceId,
            provider: "codex",
            model: "gpt-5.6-terra",
            status: "completed",
            text: "looks good",
          };
        },
      },
      resolveRoute: async () => ({ ok: true, route: { provider: "codex", model: "gpt-5.6-terra", effort: null } }),
      usage: createRunAgentTurnUsage(),
      hostSignal: new AbortController().signal,
    });
    owner.register(SCOPE.turnMessageId, { sessionId: SCOPE.sessionId, run: handler });
    // The request (and the caller's later cancel) reach the owner only after the start's accept window.
    const late = createRunAgentCaller({
      registry: createRunAgentTurnRegistry(),
      turnTokenKey: TOKEN_KEY,
      publisher: {
        async publish(channel: string, message: string) {
          setTimeout(() => void redis.publish(channel, message), 120);
          return 1;
        },
      },
      openBlockingClient: () => redis.blocking(),
      ackTimeoutSec: 0.05,
    });
    expect(await late.call(SCOPE, REQUEST, new AbortController().signal)).toEqual({
      ok: false,
      error: RUN_AGENT_OWNER_GONE_ERROR,
    });
    await Bun.sleep(250);
    expect(billingKeys).toHaveLength(1);
    // The agent repeats the same call, as the error tells it to: the owner names the child already running.
    const caller = createRunAgentCaller({
      registry: createRunAgentTurnRegistry(),
      turnTokenKey: TOKEN_KEY,
      publisher: redis,
      openBlockingClient: () => redis.blocking(),
    });
    const retried = await caller.call(SCOPE, REQUEST, new AbortController().signal);
    expect(retried.ok && retried.result.status).toBe("running");
    const agentId = retried.ok ? (retried.result.agent_id ?? "") : "";
    release();
    const answer = await caller.call(SCOPE, { agent_id: agentId }, new AbortController().signal);
    expect(answer.ok && answer.result).toMatchObject({ status: "completed", agent_id: agentId, text: "looks good" });
    expect(billingKeys).toHaveLength(1);
  });

  test("no worker owns the turn any more: a clear error, not a hang", async () => {
    const redis = new FakeRedis();
    await attachRunAgentRequestListener(redis.subscriber(), createRunAgentTurnRegistry(), redis, quietLog, TOKEN_KEY);
    const caller = createRunAgentCaller({
      publisher: redis,
      openBlockingClient: () => redis.blocking(),
      ackTimeoutSec: 0.05,
    });
    expect(await caller.call(SCOPE, REQUEST, new AbortController().signal)).toEqual({
      ok: false,
      error: RUN_AGENT_OWNER_GONE_ERROR,
    });
  });

  test("no worker listening at all fails at once", async () => {
    const redis = new FakeRedis();
    const caller = createRunAgentCaller({ publisher: redis, openBlockingClient: () => redis.blocking() });
    const started = Date.now();
    expect(await caller.call(SCOPE, REQUEST, new AbortController().signal)).toEqual({
      ok: false,
      error: RUN_AGENT_OWNER_GONE_ERROR,
    });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("the owner going silent mid-run fails with a clear error and is told to stop the child", async () => {
    let childSignal: AbortSignal | null = null;
    const { callerB } = await twoWorkers(
      {
        sessionId: SCOPE.sessionId,
        run: (_request, signal) => {
          childSignal = signal;
          return new Promise<RunAgentOutcome>(() => undefined);
        },
      },
      // Heartbeats slower than the caller's window stand in for a worker that stalled after accepting.
      { heartbeatIntervalMs: 10_000 },
    );
    expect(await callerB.call(SCOPE, REQUEST, new AbortController().signal)).toEqual({
      ok: false,
      error: RUN_AGENT_OWNER_LOST_ERROR,
    });
    await Bun.sleep(10);
    // The caller gave up, so a slow (not dead) owner must not keep a child nobody will read.
    expect((childSignal as AbortSignal | null)?.aborted).toBe(true);
  });

  test("cancelling the call aborts the child on the owning worker", async () => {
    let childSignal: AbortSignal | null = null;
    const { callerB } = await twoWorkers(
      {
        sessionId: SCOPE.sessionId,
        run: (_request, signal) => {
          childSignal = signal;
          return new Promise<RunAgentOutcome>((resolve) =>
            signal.addEventListener("abort", () => resolve({ ok: false, error: "stopped" }), { once: true }),
          );
        },
      },
      { heartbeatIntervalMs: 10 },
    );
    const controller = new AbortController();
    const pending = callerB.call(SCOPE, REQUEST, controller.signal);
    await Bun.sleep(40);
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: RUN_AGENT_CANCELLED_ERROR });
    await Bun.sleep(10);
    expect((childSignal as AbortSignal | null)?.aborted).toBe(true);
  });

  test("a session that does not own the turn is refused, locally and across workers", async () => {
    const handler: RunAgentTurnHandler = {
      sessionId: "another-session",
      run: async () => {
        throw new Error("must not run");
      },
    };
    const { callerB, registryA } = await twoWorkers(handler);
    const refusal = { ok: false as const, error: "run_agent is not available for this chat." };
    expect(await callerB.call(SCOPE, REQUEST, new AbortController().signal)).toEqual(refusal);
    const local = createRunAgentCaller({
      registry: registryA,
      publisher: new FakeRedis(),
      openBlockingClient: () => new FakeRedis().blocking(),
    });
    expect(await local.call(SCOPE, REQUEST, new AbortController().signal)).toEqual(refusal);
  });

  test("registry unregister only removes its own registration", () => {
    const registry = createRunAgentTurnRegistry();
    const first = { sessionId: "s", run: async () => DONE };
    const second = { sessionId: "s", run: async () => DONE };
    const unregisterFirst = registry.register("turn", first);
    registry.register("turn", second);
    unregisterFirst();
    expect(registry.get("turn")).toBe(second);
  });

  test("request messages are parsed strictly", () => {
    const run = { kind: "run" as const, requestId: "r1", ...SCOPE, request: REQUEST };
    expect(parseRunAgentRequestMessage(JSON.stringify(run))).toEqual(run);
    expect(parseRunAgentRequestMessage(JSON.stringify({ kind: "cancel", requestId: "r1" }))).toEqual({
      kind: "cancel",
      requestId: "r1",
    });
    for (const bad of [
      "not json",
      JSON.stringify({ ...run, requestId: "" }),
      JSON.stringify({ ...run, turnMessageId: 5 }),
      JSON.stringify({ ...run, request: { prompt: "" } }),
      JSON.stringify({ ...run, request: { prompt: "x", agent: "gemini" } }),
      JSON.stringify({ ...run, kind: "explode" }),
    ]) {
      expect(parseRunAgentRequestMessage(bad)).toBeNull();
    }
  });

  test("a relayed request without this turn's token never reaches the handler", async () => {
    const seen: RunAgentCall[] = [];
    const handler: RunAgentTurnHandler = {
      sessionId: SCOPE.sessionId,
      run: async (request) => {
        seen.push(request);
        return DONE;
      },
    };
    const { redis } = await twoWorkers(handler);
    const callerFor = (extra: { turnTokenKey?: Uint8Array }) =>
      createRunAgentCaller({
        ...extra,
        publisher: redis,
        openBlockingClient: () => redis.blocking(),
        ackTimeoutSec: 0.05,
      });
    const refused: RunAgentOutcome = { ok: false, error: "run_agent is not available for this chat." };
    // Redis access alone: no token.
    expect(await callerFor({}).call(SCOPE, REQUEST, new AbortController().signal)).toEqual(refused);
    // A token signed with another key.
    expect(
      await callerFor({ turnTokenKey: Buffer.alloc(32, 9) }).call(SCOPE, REQUEST, new AbortController().signal),
    ).toEqual(refused);
    // Another turn's valid token.
    const other = signRunAgentTurnToken(TOKEN_KEY, { sessionId: SCOPE.sessionId, turnMessageId: "turn-2" });
    expect(await callerFor({}).call({ ...SCOPE, turnToken: other }, REQUEST, new AbortController().signal)).toEqual(
      refused,
    );
    expect(seen).toEqual([]);
    // The turn's own token (what the stdio process gets in its env) is accepted.
    const own = signRunAgentTurnToken(TOKEN_KEY, SCOPE);
    expect(await callerFor({}).call({ ...SCOPE, turnToken: own }, REQUEST, new AbortController().signal)).toEqual(DONE);
    expect(seen).toEqual([REQUEST]);
  });
});

describe("startRunAgentRelay", () => {
  const KEY_ENV = "SOMIC_SECRET_ENC_KEY";

  async function withKey<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
    const previous = process.env[KEY_ENV];
    if (value === undefined) delete process.env[KEY_ENV];
    else process.env[KEY_ENV] = value;
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env[KEY_ENV];
      else process.env[KEY_ENV] = previous;
    }
  }

  function publisherFor(redis: FakeRedis) {
    return {
      publish: (channel: string, message: string) => redis.publish(channel, message),
      rpush: (key: string, value: string) => redis.rpush(key, value),
      expire: () => redis.expire(),
      duplicate: () => redis.blocking(),
    };
  }

  test("two workers started with the key reach each other's turns", async () => {
    await withKey("0".repeat(64), async () => {
      const redis = new FakeRedis();
      const owner = await startRunAgentRelay({
        subscriber: redis.subscriber(),
        publisher: publisherFor(redis),
        log: quietLog,
      });
      const other = await startRunAgentRelay({
        subscriber: redis.subscriber(),
        publisher: publisherFor(redis),
        log: quietLog,
      });
      owner.registry.register(SCOPE.turnMessageId, { sessionId: SCOPE.sessionId, run: async () => DONE });

      expect(other.caller).toBeDefined();
      expect(await other.caller?.call(SCOPE, REQUEST, new AbortController().signal)).toEqual(DONE);
    });
  });

  test("without the key the worker offers no caller and says why", async () => {
    await withKey(undefined, async () => {
      const warnings: string[] = [];
      const redis = new FakeRedis();
      const relay = await startRunAgentRelay({
        subscriber: redis.subscriber(),
        publisher: publisherFor(redis),
        log: { warn: (message) => warnings.push(message) },
      });

      expect(relay.caller).toBeUndefined();
      expect(warnings).toEqual([expect.stringContaining("run_agent disabled")]);
    });
  });
});
