/**
 * `bridge.test.ts` proves the run_agent cross-worker relay against an in-memory double;
 * this runs the same code on a real Redis, with each simulated worker on its
 * own connections, so PUBLISH receiver counts, BLPOP timeouts, and a
 * disconnect that ends a pending BLPOP behave as production relies on.
 * Isolated on logical DB 13; response lists expire on their own.
 */

import { afterAll, expect, test } from "bun:test";
import Redis from "ioredis";
import { isRedisReachable } from "@/__tests__/setup.ts";
import type { RunAgentOutcome } from "../contract.ts";
import {
  attachRunAgentRequestListener,
  createRunAgentCaller,
  createRunAgentTurnRegistry,
  RUN_AGENT_CANCELLED_ERROR,
  RUN_AGENT_OWNER_GONE_ERROR,
} from "../cross-worker.ts";

const ISOLATED_DB = 13;
const url = process.env.REDIS_URL ?? "redis://localhost:6379";
const connections: Redis[] = [];
function connect(): Redis {
  const redis = new Redis(url, { lazyConnect: false, maxRetriesPerRequest: 1, db: ISOLATED_DB });
  connections.push(redis);
  return redis;
}
afterAll(() => {
  for (const redis of connections) redis.disconnect();
});

const testRedis = (await isRedisReachable()) ? test : test.skip;
const SCOPE = { sessionId: "session-redis", turnMessageId: `turn-${crypto.randomUUID()}` };
const quietLog = { warn: () => undefined };
const TOKEN_KEY = Buffer.alloc(32, 7);

testRedis("two workers on real Redis: the owner runs the child, the other worker gets its outcome", async () => {
  // Worker A owns the turn.
  const pubA = connect();
  const registryA = createRunAgentTurnRegistry();
  await attachRunAgentRequestListener(connect(), registryA, pubA, quietLog, TOKEN_KEY, 50);
  registryA.register(SCOPE.turnMessageId, {
    sessionId: SCOPE.sessionId,
    run: async (request): Promise<RunAgentOutcome> => {
      await Bun.sleep(200);
      return {
        ok: true,
        result: {
          status: "completed",
          text: `did: ${"prompt" in request ? request.prompt : request.agent_id}`,
          provider: "codex",
          model: null,
        },
      };
    },
  });
  // Worker B only calls.
  const pubB = connect();
  const callerB = createRunAgentCaller({
    registry: createRunAgentTurnRegistry(),
    turnTokenKey: TOKEN_KEY,
    publisher: pubB,
    openBlockingClient: () => connect(),
    ackTimeoutSec: 1,
    heartbeatTimeoutSec: 1,
  });

  expect(await callerB.call(SCOPE, { prompt: "review", isolated: false }, new AbortController().signal)).toEqual({
    ok: true,
    result: { status: "completed", text: "did: review", provider: "codex", model: null },
  });

  // A turn no worker owns: a clear error after the accept window.
  const gone = await callerB.call(
    { ...SCOPE, turnMessageId: `turn-${crypto.randomUUID()}` },
    { prompt: "review", isolated: false },
    new AbortController().signal,
  );
  expect(gone).toEqual({ ok: false, error: RUN_AGENT_OWNER_GONE_ERROR });

  // Cancelling ends a pending BLPOP at once and stops the owner's child.
  let childAborted = false;
  registryA.register(SCOPE.turnMessageId, {
    sessionId: SCOPE.sessionId,
    run: (_request, signal) =>
      new Promise((resolve) =>
        signal.addEventListener(
          "abort",
          () => {
            childAborted = true;
            resolve({ ok: false, error: "stopped" });
          },
          { once: true },
        ),
      ),
  });
  const controller = new AbortController();
  const pending = callerB.call(SCOPE, { prompt: "long", isolated: false }, controller.signal);
  await Bun.sleep(150);
  controller.abort();
  expect(await pending).toEqual({ ok: false, error: RUN_AGENT_CANCELLED_ERROR });
  await Bun.sleep(150);
  expect(childAborted).toBe(true);
});
