import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { getTestRedis, isRedisReachable } from "../__tests__/setup.ts";
import {
  APPS_CONNECT_COOKIE,
  type ConnectQueue,
  confirmCodeMatches,
  connectCookieHeader,
  cookieOpensQueue,
  createConnectStateStore,
  issueConfirmCode,
  issueConnectCookie,
  newConnectToken,
  nextToolkit,
  parseConnectStep,
  readConnectCookie,
} from "./app-connect-state.ts";

const REDIS = await isRedisReachable();

function queue(overrides: Partial<ConnectQueue> = {}): ConnectQueue {
  return {
    userId: randomUUID(),
    email: "roman@example.test",
    toolkits: ["gmail", "slack", "notion"],
    connectionIds: {},
    done: [],
    failed: [],
    returnTo: "/apps",
    connectOrigin: "https://studio.test",
    cookieHash: null,
    sessionBound: false,
    confirmCodeHash: null,
    confirmed: false,
    pendingStep: null,
    ...overrides,
  };
}

function requestWithCookie(value: string): Request {
  return new Request("https://studio.test/api/apps/connections/callback", {
    headers: { Cookie: `other=1; ${APPS_CONNECT_COOKIE}=${value}` },
  });
}

describe("connect chain state", () => {
  test("a confirmation code is 6 digits and matches only itself", () => {
    const { code, hash } = issueConfirmCode();
    expect(code).toMatch(/^\d{6}$/);
    expect(confirmCodeMatches(code, hash)).toBe(true);
    const other = code === "000000" ? "000001" : "000000";
    expect(confirmCodeMatches(other, hash)).toBe(false);
    expect(confirmCodeMatches(` ${code}`, hash)).toBe(false);
    expect(confirmCodeMatches(code, null)).toBe(false);
  });

  test("the next app skips done and failed apps in order", () => {
    expect(nextToolkit(queue({ done: ["gmail"], failed: ["slack"] }))).toBe("notion");
    expect(nextToolkit(queue({ done: ["gmail", "notion"], failed: ["slack"] }))).toBeNull();
  });

  test("a cookie opens only its own queue, and only with the secret whose hash the queue holds", () => {
    const queueId = randomUUID();
    const issued = issueConnectCookie(queueId);
    const q = queue({ cookieHash: issued.hash });
    expect(cookieOpensQueue(readConnectCookie(requestWithCookie(issued.value)), queueId, q)).toBe(true);

    const forged = `${queueId}.${newConnectToken()}`;
    expect(cookieOpensQueue(readConnectCookie(requestWithCookie(forged)), queueId, q)).toBe(false);
    expect(cookieOpensQueue(readConnectCookie(requestWithCookie(issued.value)), randomUUID(), q)).toBe(false);
    expect(cookieOpensQueue(readConnectCookie(requestWithCookie(issued.value)), queueId, queue())).toBe(false);
    expect(readConnectCookie(requestWithCookie("garbage"))).toBeNull();
    expect(cookieOpensQueue(null, queueId, q)).toBe(false);
  });

  test("the cookie is HttpOnly, Lax, scoped to the connect routes and short-lived", () => {
    const header = connectCookieHeader("v", true);
    expect(header).toContain("HttpOnly");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("Path=/api/apps/connections");
    expect(header).toContain("Max-Age=900");
    expect(header).toContain("Secure");
    expect(connectCookieHeader("v", false)).not.toContain("Secure");
  });

  test("custom MCP steps parse with stamped fields and unknown step kinds fail closed", () => {
    const custom = {
      kind: "custom_mcp" as const,
      queueId: randomUUID(),
      userId: randomUUID(),
      installationId: randomUUID(),
      pkceVerifier: "verifier",
      registrationId: randomUUID(),
      clientId: "client",
      tokenEndpoint: "https://auth.example.test/token",
      resource: "https://mcp.example.test/rpc",
      endpointUrl: "https://mcp.example.test/rpc/v1",
      redirectUri: "https://app.example.test/api/apps/connections/callback",
      issuer: "https://auth.example.test",
    };
    expect(parseConnectStep(JSON.stringify(custom))).toEqual(custom);
    expect(parseConnectStep(JSON.stringify({ ...custom, kind: "future_kind" }))).toBeNull();
    expect(parseConnectStep(JSON.stringify({ ...custom, installationId: "not-a-uuid" }))).toBeNull();
  });

  describe.skipIf(!REDIS)("in Redis", () => {
    const redis = getTestRedis();
    const store = createConnectStateStore(redis);

    test("a handoff opens its queue exactly once and expires in 60 s", async () => {
      const queueId = randomUUID();
      const token = await store.createHandoff(queueId);
      expect(await redis.ttl(`apps:connect:handoff:${token}`)).toBeLessThanOrEqual(60);
      expect(await store.consumeHandoff(token)).toBe(queueId);
      expect(await store.consumeHandoff(token)).toBeNull();
      expect(await store.consumeHandoff("../../etc")).toBeNull();
      expect(await store.consumeHandoff(null)).toBeNull();
    });

    test("a step state is single use, lives 10 minutes, and keeps the issued account id", async () => {
      const state = newConnectToken();
      const step = {
        queueId: randomUUID(),
        userId: randomUUID(),
        toolkit: "gmail",
        connectionId: randomUUID(),
        connectedAccountId: "ca_1",
      };
      await store.putStep(state, step);
      const ttl = await redis.ttl(`apps:connect:state:${state}`);
      expect(ttl).toBeGreaterThan(590);
      expect(ttl).toBeLessThanOrEqual(600);
      expect(await store.stepAlive(state)).toBe(true);
      expect(await store.consumeStep(state)).toEqual(step);
      expect(await store.consumeStep(state)).toBeNull();
      expect(await store.stepAlive(state)).toBe(false);
    });

    test("a custom MCP step round-trips its stamped OAuth boundary and unknown kinds fail closed", async () => {
      const stateToken = newConnectToken();
      const custom = {
        kind: "custom_mcp" as const,
        queueId: randomUUID(),
        userId: randomUUID(),
        installationId: randomUUID(),
        pkceVerifier: "verifier",
        registrationId: randomUUID(),
        clientId: "client",
        tokenEndpoint: "https://auth.example.test/token",
        resource: "https://mcp.example.test/rpc",
        redirectUri: "https://app.example.test/api/apps/connections/callback",
        issuer: "https://auth.example.test",
      };
      await store.putStep(stateToken, custom);
      expect(await store.consumeStep(stateToken)).toEqual(custom);
      const unknown = newConnectToken();
      await redis.set(`apps:connect:state:${unknown}`, JSON.stringify({ ...custom, kind: "future_kind" }), "EX", 60);
      expect(await store.consumeStep(unknown)).toBeNull();
    });

    test("a queue's pending custom step needs a UUID installation id and keeps its stamped endpoint", async () => {
      const queueId = randomUUID();
      const pendingStep = {
        kind: "custom_mcp" as const,
        state: newConnectToken(),
        installationId: randomUUID(),
        pkceVerifier: "verifier",
        registrationId: randomUUID(),
        endpointUrl: "https://mcp.example.test/rpc/v1",
        redirectUrl: "https://auth.example.test/authorize?state=x",
      };
      const queue = {
        userId: randomUUID(),
        email: "person@example.test",
        toolkits: [pendingStep.installationId],
        connectionIds: {},
        done: [],
        failed: [],
        returnTo: "/apps",
        connectOrigin: "https://app.example.test",
        cookieHash: null,
        sessionBound: true,
        confirmCodeHash: null,
        confirmed: false,
        pendingStep,
      };
      await store.createQueue(queueId, queue);
      expect((await store.loadQueue(queueId))?.pendingStep).toEqual(pendingStep);
      await redis.set(
        `apps:connect:queue:${queueId}`,
        JSON.stringify({ ...queue, pendingStep: { ...pendingStep, installationId: "not-a-uuid" } }),
        "EX",
        60,
      );
      expect(await store.loadQueue(queueId)).toBeNull();
      await store.deleteQueue(queueId);
    });

    test("a queue keeps its one outstanding link and its confirmation state", async () => {
      const queueId = randomUUID();
      const pendingStep = {
        state: newConnectToken(),
        toolkit: "gmail",
        connectedAccountId: "ca_1",
        redirectUrl: "https://partner.test/link/abc",
      };
      const { hash } = issueConfirmCode();
      await store.createQueue(queueId, queue({ pendingStep, confirmCodeHash: hash, confirmed: true }));
      const loaded = await store.loadQueue(queueId);
      expect(loaded?.pendingStep).toEqual(pendingStep);
      expect(loaded?.confirmCodeHash).toBe(hash);
      expect(loaded?.confirmed).toBe(true);
      await store.deleteQueue(queueId);
    });

    test("saving a queue keeps its expiry and never resurrects an expired one", async () => {
      const queueId = randomUUID();
      await store.createQueue(queueId, queue());
      await redis.expire(`apps:connect:queue:${queueId}`, 30);
      expect(await store.saveQueue(queueId, queue({ done: ["gmail"] }))).toBe(true);
      expect(await redis.ttl(`apps:connect:queue:${queueId}`)).toBeLessThanOrEqual(30);
      expect((await store.loadQueue(queueId))?.done).toEqual(["gmail"]);
      await store.deleteQueue(queueId);
      expect(await store.saveQueue(queueId, queue())).toBe(false);
      expect(await store.loadQueue(queueId)).toBeNull();
    });
  });
});
