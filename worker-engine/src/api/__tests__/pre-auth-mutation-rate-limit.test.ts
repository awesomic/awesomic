import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRateLimiter, type PeekableRateLimiter } from "../middleware/rate-limit.ts";
// Namespace import: the factory is looked up at call time so a missing export fails one test, not the file.
import * as preAuth from "../pre-auth-mutation-rate-limit.ts";

const { checkPreAuthMutationRateLimit, preAuthClientIp } = preAuth;
const TASK_ID = "11111111-1111-4111-8111-111111111111";
const ROOM_IP = "203.0.113.7";

function limiters() {
  const calls: Array<{ bucket: string; ip: string }> = [];
  const limiter = (bucket: string): PeekableRateLimiter => ({
    async check(ip) {
      calls.push({ bucket, ip });
      return new Response("slow down", { status: 429 });
    },
    async peek() {
      return null;
    },
  });
  return {
    calls,
    limiters: {
      mutation: limiter("mutation"),
      taskReadReceipt: limiter("receipt"),
      marketingVisitor: limiter("marketing-visitor"),
      credentialedIp: limiter("credentialed-ip"),
      session: limiter("session"),
      runnerProtocol: limiter("runner-protocol"),
    },
  };
}

function request(method: string, path: string, headers: Record<string, string> = {}) {
  return new Request(`https://studio.example${path}`, {
    method,
    headers: { "x-forwarded-for": `${ROOM_IP}, 10.0.0.1`, ...headers },
  });
}

/**
 * In-memory Redis with the commands the fixed-window limiter uses; `counts` is every key it wrote.
 * `beforeIncr` runs ahead of every increment, so a test can hold charges back.
 */
function memoryRedis(counts = new Map<string, number>(), beforeIncr?: () => Promise<void>) {
  return {
    async incr(key: string) {
      await beforeIncr?.();
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return next;
    },
    async get(key: string) {
      const count = counts.get(key);
      return count === undefined ? null : String(count);
    },
    async expire() {
      return 1;
    },
    async ttl() {
      return 60;
    },
  } as never;
}

/** The production limiters, built by the module's own factory over in-memory Redis. */
function realLimiters(counts?: Map<string, number>, beforeIncr?: () => Promise<void>) {
  const redis = memoryRedis(counts, beforeIncr);
  const taskReadReceipt = createRateLimiter(redis, { maxRequests: 60, windowSec: 60, prefix: "rl:receipt-ip:" });
  return preAuth.createPreAuthMutationLimiters(redis, taskReadReceipt);
}

/**
 * A barrier for `beforeIncr`: the first `inFlight` charges each wait until all of them have
 * arrived, so every request in a burst reads its buckets before any charge lands.
 */
function untilAllRead(inFlight: number) {
  let waiting = 0;
  let release = () => {};
  const everyoneRead = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    if (waiting >= inFlight) return;
    waiting += 1;
    if (waiting === inFlight) release();
    await everyoneRead;
  };
}

const signedInRoute = () => true;
const cookie = (token: string) => ({ cookie: `__Host-somic_session=${token}` });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

async function send(
  l: ReturnType<typeof realLimiters>,
  path: string,
  headers: Record<string, string>,
  requiresAuth: (req: Request) => boolean = signedInRoute,
) {
  const response = await checkPreAuthMutationRateLimit(request("POST", path, headers), path, l, requiresAuth);
  return response?.status ?? 200;
}

describe("checkPreAuthMutationRateLimit", () => {
  test("charges ordinary mutations to the shared per-IP bucket and returns its 429", async () => {
    const { calls, limiters: l } = limiters();
    const response = await checkPreAuthMutationRateLimit(request("POST", "/tasks"), "/tasks", l, signedInRoute);
    expect(response?.status).toBe(429);
    expect(calls).toEqual([{ bucket: "mutation", ip: ROOM_IP }]);
  });

  test("sends read receipts to their own bucket only", async () => {
    const { calls, limiters: l } = limiters();
    const path = `/tasks/${TASK_ID}/read`;
    await checkPreAuthMutationRateLimit(request("POST", path), path, l, signedInRoute);
    expect(calls.map((call) => call.bucket)).toEqual(["receipt"]);
  });

  test("sends the marketing visitor post and read to their own bucket only, in every spelling the router dispatches", async () => {
    for (const method of ["POST", "GET"]) {
      for (const path of ["/marketing/visitor", "/marketing/visitor/", "//marketing/visitor"]) {
        const { calls, limiters: l } = limiters();
        const response = await checkPreAuthMutationRateLimit(request(method, path), path, l, () => false);
        expect(response?.status).toBe(429);
        expect(calls).toEqual([{ bucket: "marketing-visitor", ip: ROOM_IP }]);
      }
    }
  });

  test("sends the ChatGPT ad click post to the marketing visitor bucket, in every spelling the router dispatches", async () => {
    for (const path of ["/marketing/ad-click", "/marketing/ad-click/", "//marketing/ad-click"]) {
      const { calls, limiters: l } = limiters();
      const response = await checkPreAuthMutationRateLimit(request("POST", path), path, l, () => false);
      expect(response?.status).toBe(429);
      expect(calls).toEqual([{ bucket: "marketing-visitor", ip: ROOM_IP }]);
    }
  });

  test("skips reads and the public Connect endpoints, which apply their own limits", async () => {
    const { calls, limiters: l } = limiters();
    for (const [method, path] of [
      ["GET", "/tasks"],
      ["POST", "/mcp"],
      ["POST", "/connect/oauth/token"],
      ["POST", "/connect/oauth/register"],
    ] as const) {
      expect(await checkPreAuthMutationRateLimit(request(method, path), path, l, signedInRoute)).toBeNull();
    }
    expect(calls).toEqual([]);
  });

  test("falls back to x-real-ip, then unknown", () => {
    expect(preAuthClientIp(new Request("https://s.example/", { headers: { "x-real-ip": "198.51.100.2" } }))).toBe(
      "198.51.100.2",
    );
    expect(preAuthClientIp(new Request("https://s.example/"))).toBe("unknown");
  });

  test("server.ts routes the pre-auth limit and Connect wiring through the extracted owners", () => {
    const source = readFileSync(new URL("../server.ts", import.meta.url), "utf8");
    expect(source).toContain("checkPreAuthMutationRateLimit(req, pathname,");
    expect(source).toContain("createPreAuthMutationLimiters(deps.redis,");
    expect(source).toContain("routeDispatcher.requiresAuth");
    expect(source).toMatch(/\.\.\.createConnectServerScope\(\s*deps,\s*withAuth,/);
    expect(source).not.toContain("createOAuthRoutes(");
  });
});

describe("one room behind one IP", () => {
  test("60 signed-in people each send three messages without blocking each other", async () => {
    const l = realLimiters();
    const statuses: number[] = [];
    for (let round = 0; round < 3; round += 1) {
      for (let person = 0; person < 60; person += 1) {
        statuses.push(await send(l, "/agent/message", cookie(`session-${person}`)));
      }
    }
    expect(statuses.filter((status) => status === 429)).toHaveLength(0);
  });

  test("one signed-in person is still held at 60 writes a minute", async () => {
    const l = realLimiters();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) statuses.push(await send(l, "/agent/message", bearer("one-session")));
    expect(statuses.slice(0, 60).every((status) => status === 200)).toBe(true);
    expect(statuses[60]).toBe(429);
  });

  test("one person retrying past their 60 does not use up the room's backstop", async () => {
    const l = realLimiters();
    const retries: number[] = [];
    for (let i = 0; i < 2000; i += 1) retries.push(await send(l, "/agent/message", cookie("session-a")));
    expect(retries.filter((status) => status === 200)).toHaveLength(60);
    expect(retries[1999]).toBe(429);
    expect(await send(l, "/agent/message", cookie("session-b"))).toBe(200);
  });

  test("requests without a credential stay limited per IP", async () => {
    const l = realLimiters();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) statuses.push(await send(l, "/agent/message", {}));
    expect(statuses[59]).toBe(200);
    expect(statuses[60]).toBe(429);
  });

  test("a credential on a public route (login) does not escape the per-IP limit", async () => {
    const l = realLimiters();
    const isSignedInRoute = (req: Request) => new URL(req.url).pathname !== "/auth/login";
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) statuses.push(await send(l, "/auth/login", cookie(`forged-${i}`), isSignedInRoute));
    expect(statuses[59]).toBe(200);
    expect(statuses[60]).toBe(429);
  });

  test("rotating forged credentials from one IP is bounded by the room backstop", async () => {
    const l = realLimiters();
    let allowed = 0;
    for (let i = 0; i < 1300; i += 1) {
      if ((await send(l, "/agent/message", cookie(`forged-${i}`))) === 200) allowed += 1;
    }
    expect(allowed).toBe(1200);
  });

  test("once the room's 1200 ceiling is spent, refused writes create no per-session keys", async () => {
    const counts = new Map<string, number>();
    const l = realLimiters(counts);
    const sessionKeys = () => [...counts.keys()].filter((key) => key.startsWith("rl:session:")).length;
    const allowed: number[] = [];
    for (let i = 0; i < 1200; i += 1) allowed.push(await send(l, "/agent/message", cookie(`forged-${i}`)));
    expect(allowed.every((status) => status === 200)).toBe(true);
    expect(sessionKeys()).toBe(1200);

    const refused: number[] = [];
    for (let i = 1200; i < 1300; i += 1) refused.push(await send(l, "/agent/message", cookie(`forged-${i}`)));
    expect(refused.every((status) => status === 429)).toBe(true);
    expect(sessionKeys()).toBe(1200);
  });

  test("a concurrent burst at the room's ceiling creates no session key for a write the room refuses", async () => {
    const inFlight = 100;
    const counts = new Map<string, number>([[`rl:credentialed-ip:${ROOM_IP}`, 1199]]);
    const l = realLimiters(counts, untilAllRead(inFlight));
    const statuses = await Promise.all(
      Array.from({ length: inFlight }, (_, i) => send(l, "/agent/message", cookie(`burst-${i}`))),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect([...counts.keys()].filter((key) => key.startsWith("rl:session:"))).toHaveLength(1);
  });

  test("one session's concurrent burst spends at most its in-flight count of the room", async () => {
    const inFlight = 50;
    const counts = new Map<string, number>();
    let barrier: (() => Promise<void>) | undefined;
    const l = realLimiters(counts, async () => barrier?.());
    for (let i = 0; i < 59; i += 1) await send(l, "/agent/message", cookie("busy-session"));
    barrier = untilAllRead(inFlight);
    const room = () => counts.get(`rl:credentialed-ip:${ROOM_IP}`) ?? 0;
    const roomBefore = room();
    const statuses = await Promise.all(
      Array.from({ length: inFlight }, () => send(l, "/agent/message", cookie("busy-session"))),
    );
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect([...counts.keys()].filter((key) => key.startsWith("rl:session:"))).toHaveLength(1);
    expect(room() - roomBefore).toBeLessThanOrEqual(inFlight);
    // A sequential retry is refused by its session's read and leaves the room untouched.
    const roomAfterBurst = room();
    expect(await send(l, "/agent/message", cookie("busy-session"))).toBe(429);
    expect(room()).toBe(roomAfterBurst);
  });

  test("fresh tokens riding beside a spent one create no session keys and cannot dodge the room's ceiling", async () => {
    const counts = new Map<string, number>();
    const l = realLimiters(counts);
    for (let i = 0; i < 61; i += 1) await send(l, "/agent/message", cookie("spent"));
    const sessionKeys = () => [...counts.keys()].filter((key) => key.startsWith("rl:session:")).length;
    const room = () => counts.get(`rl:credentialed-ip:${ROOM_IP}`);
    const roomBefore = room();
    expect(sessionKeys()).toBe(1);

    const statuses: number[] = [];
    for (let i = 0; i < 100; i += 1) {
      const path = "/agent/message";
      const req = request("POST", `${path}?access_token=fresh-query-${i}`, {
        ...bearer(`fresh-${i}`),
        ...cookie("spent"),
      });
      statuses.push((await checkPreAuthMutationRateLimit(req, path, l, signedInRoute))?.status ?? 200);
    }
    expect(statuses.every((status) => status === 429)).toBe(true);
    expect(sessionKeys()).toBe(1);
    expect(room()).toBe(roomBefore);
  });

  test("a real session cannot escape its 60 by pairing it with a fresh forged bearer", async () => {
    const l = realLimiters();
    const statuses: number[] = [];
    for (let i = 0; i < 61; i += 1) {
      statuses.push(await send(l, "/agent/message", { ...bearer(`forged-${i}`), ...cookie("real-session") }));
    }
    expect(statuses[59]).toBe(200);
    expect(statuses[60]).toBe(429);
  });

  test("marketing visitor posts and sign-ins from one room do not spend each other's budget", async () => {
    const l = realLimiters();
    const publicRoute = () => false;
    const visits: number[] = [];
    for (let i = 0; i < 61; i += 1) visits.push(await send(l, "/marketing/visitor", {}, publicRoute));
    expect(visits[59]).toBe(200);
    expect(visits[60]).toBe(429);
    const logins: number[] = [];
    for (let i = 0; i < 60; i += 1) logins.push(await send(l, "/auth/login", {}, publicRoute));
    expect(logins.every((status) => status === 200)).toBe(true);
    // ...and the spent sign-in budget leaves a fresh room's visitor posts alone.
    const fresh = realLimiters();
    for (let i = 0; i < 61; i += 1) await send(fresh, "/auth/login", {}, publicRoute);
    expect(await send(fresh, "/marketing/visitor", {}, publicRoute)).toBe(200);
  });

  test("read receipts keep their own per-IP bucket even with a credential, without spending the write budget", async () => {
    const l = realLimiters();
    const path = `/tasks/${TASK_ID}/read`;
    const receipts: number[] = [];
    for (let person = 0; person < 61; person += 1) receipts.push(await send(l, path, cookie(`session-${person}`)));
    expect(receipts[59]).toBe(200);
    expect(receipts[60]).toBe(429);
    expect(await send(l, "/agent/message", cookie("session-0"))).toBe(200);
  });
});

describe("runner protocol writes have a verified-server budget", () => {
  const RUNNER_PATHS = [
    "/internal/runtime/runner/heartbeat",
    "/internal/runtime/runner/verify",
    "/internal/runtime/runner/tunnel/poll",
    "/internal/runtime/runner/tunnel/complete",
  ];

  test("a token-carrying runner write is left to the authenticated handler and never keyed by the token", async () => {
    for (const path of RUNNER_PATHS) {
      const { calls, limiters: set } = limiters();
      const limited = await checkPreAuthMutationRateLimit(
        request("POST", path, { authorization: "Bearer rt_forged_token_0123456789" }),
        path,
        set,
        () => false,
      );
      expect(limited).toBeNull();
      expect(calls).toEqual([]);
    }
  });

  test("a runner write without a bearer stays in the shared per-IP bucket", async () => {
    const { calls, limiters: set } = limiters();
    const path = "/internal/runtime/runner/tunnel/complete";
    await checkPreAuthMutationRateLimit(request("POST", path), path, set, () => false);
    expect(calls).toEqual([{ bucket: "mutation", ip: ROOM_IP }]);
  });

  test("a neighbouring path gets no runner treatment", async () => {
    const { calls, limiters: set } = limiters();
    const path = "/internal/runtime/runner/tunnel/complete-extra";
    await checkPreAuthMutationRateLimit(
      request("POST", path, { authorization: "Bearer rt_forged_token_0123456789" }),
      path,
      set,
      () => false,
    );
    expect(calls).toEqual([{ bucket: "mutation", ip: ROOM_IP }]);
  });

  test("one turn's 200 poll-complete pairs plus 50 heartbeats pass without spending the shared login budget", async () => {
    const counts = new Map<string, number>();
    const set = realLimiters(counts);
    const serverId = "11111111-2222-4333-8444-555555555555";
    const tokenHeaders = { authorization: "Bearer rt_valid_runner_token" };
    const paths = [
      ...Array.from({ length: 200 }, () => "/internal/runtime/runner/tunnel/poll"),
      ...Array.from({ length: 200 }, () => "/internal/runtime/runner/tunnel/complete"),
      ...Array.from({ length: 50 }, () => "/internal/runtime/runner/heartbeat"),
    ];
    for (const path of paths) {
      expect(
        await checkPreAuthMutationRateLimit(request("POST", path, tokenHeaders), path, set, () => false),
      ).toBeNull();
      expect(await set.runnerProtocol.check(serverId)).toBeNull();
    }
    expect(counts.get(`rl:runner-protocol:${serverId}`)).toBe(450);
    expect(await send(set, "/auth/login", {}, () => false)).toBe(200);
    expect(counts.get(`rl:${ROOM_IP}`)).toBe(1);
  });
});
