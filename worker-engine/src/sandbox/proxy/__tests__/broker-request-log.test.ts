import { describe, expect, test } from "bun:test";
import { type BrokerRequestIdentity, type IdentifyBrokerRequest, observeBrokerRequest } from "../broker-request-log.ts";

/** The thresholds the module logs from; restated so a silent change fails here. */
const SLOW_BROKER_REQUEST_MS = 5_000;
const UNANSWERED_AFTER_MS = 60_000;

type Logged = { msg: string; extra: Record<string, unknown> };

function harness(durationMs: number) {
  const logged: Logged[] = [];
  const timers: { fire: () => void; ms: number; cancelled: boolean }[] = [];
  let calls = 0;
  return {
    logged,
    timers,
    deps: {
      // First read starts the clock; every later read is `durationMs` on.
      now: () => (calls++ === 0 ? 1_000 : 1_000 + durationMs),
      warn: (msg: string, extra: Record<string, unknown>) => logged.push({ msg, extra }),
      schedule: (fire: () => void, ms: number) => {
        const timer = { fire, ms, cancelled: false };
        timers.push(timer);
        return () => {
          timer.cancelled = true;
        };
      },
    },
  };
}

const ROUTE = "/proxy/site-management";
const SESSION_ID = "11111111-2222-4333-8444-555555555555";
const TURN_ID = "77777777-8888-4999-8aaa-cccccccccccc";
const VERIFIED: BrokerRequestIdentity = { sessionId: SESSION_ID, turnId: TURN_ID, sandbox: "sbx-site-1" };

function siteRequest(): Request {
  return new Request(`https://studio.test${ROUTE}`, {
    method: "POST",
    headers: { Authorization: "Bearer sbx_secret_token" },
    body: JSON.stringify({ action: "add_or_update_page", file_path: "site/private-plan.html" }),
  });
}

/** A handler that verified the token and parsed `action`, then answered `status`. */
function answeredAs(status: number, action?: string) {
  return async (identify: IdentifyBrokerRequest) => {
    identify({ ...VERIFIED, ...(action ? { action } : {}) });
    return new Response("{}", { status });
  };
}

describe("broker request log", () => {
  test("a slow verified answer is logged with route, action, ids, status and duration", async () => {
    const { logged, deps } = harness(SLOW_BROKER_REQUEST_MS + 40_000);

    const response = await observeBrokerRequest(siteRequest(), ROUTE, answeredAs(202, "publish_site"), deps);

    expect(response.status).toBe(202);
    expect(logged).toEqual([
      {
        msg: "sandbox tool broker request was slow or refused",
        extra: {
          route: ROUTE,
          method: "POST",
          action: "publish_site",
          session_id: SESSION_ID,
          turn_id: TURN_ID,
          sandbox: "sbx-site-1",
          status: 202,
          duration_ms: SLOW_BROKER_REQUEST_MS + 40_000,
        },
      },
    ]);
  });

  test("a verified refusal is logged even when it is fast", async () => {
    const { logged, deps } = harness(12);

    await observeBrokerRequest(siteRequest(), ROUTE, answeredAs(429, "site_status"), deps);

    expect(logged.map((entry) => [entry.extra.action, entry.extra.status])).toEqual([["site_status", 429]]);
  });

  test("a route without actions logs the request with its ids and no action", async () => {
    const { logged, deps } = harness(SLOW_BROKER_REQUEST_MS);

    await observeBrokerRequest(siteRequest(), "/proxy/studio-tools/somic_user", answeredAs(200), deps);

    expect(logged[0]?.extra).toMatchObject({
      route: "/proxy/studio-tools/somic_user",
      action: null,
      session_id: SESSION_ID,
      status: 200,
    });
  });

  test("a fast success logs nothing and cancels the unanswered check", async () => {
    const { logged, timers, deps } = harness(SLOW_BROKER_REQUEST_MS - 1);

    await observeBrokerRequest(siteRequest(), ROUTE, answeredAs(200, "site_status"), deps);

    expect(logged).toEqual([]);
    expect(timers.map((timer) => [timer.ms, timer.cancelled])).toEqual([[UNANSWERED_AFTER_MS, true]]);
  });

  test("a refusal before the token is verified writes nothing, however slow", async () => {
    const { logged, deps } = harness(SLOW_BROKER_REQUEST_MS * 10);

    await observeBrokerRequest(siteRequest(), ROUTE, async () => new Response("{}", { status: 401 }), deps);

    expect(logged).toEqual([]);
  });

  test("a fast 500 is left to the handler's own failure line", async () => {
    const { logged, deps } = harness(SLOW_BROKER_REQUEST_MS - 1);

    await observeBrokerRequest(siteRequest(), ROUTE, answeredAs(500, "publish_site"), deps);

    expect(logged).toEqual([]);
  });

  test("a slow 500 is logged: a failure after most of the client's wait is the stall to find", async () => {
    const { logged, deps } = harness(55_000);

    await observeBrokerRequest(siteRequest(), ROUTE, answeredAs(500, "site_status"), deps);

    expect(logged.map((entry) => [entry.extra.action, entry.extra.status, entry.extra.duration_ms])).toEqual([
      ["site_status", 500, 55_000],
    ]);
  });

  test("a verified request still open after 60 s is logged once, before it settles", async () => {
    const { logged, timers, deps } = harness(UNANSWERED_AFTER_MS);
    let answer: (response: Response) => void = () => {};

    const observed = observeBrokerRequest(
      siteRequest(),
      ROUTE,
      (identify) => {
        identify({ ...VERIFIED, action: "site_status" });
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      },
      deps,
    );
    timers[0]?.fire();

    expect(logged).toEqual([
      {
        msg: "sandbox tool broker request still unanswered after 60 s",
        extra: {
          route: ROUTE,
          method: "POST",
          action: "site_status",
          session_id: SESSION_ID,
          turn_id: TURN_ID,
          sandbox: "sbx-site-1",
          duration_ms: UNANSWERED_AFTER_MS,
        },
      },
    ]);
    answer(new Response("{}", { status: 200 }));
    await observed;
    expect(logged.map((entry) => entry.msg)).toEqual([
      "sandbox tool broker request still unanswered after 60 s",
      "sandbox tool broker request was slow or refused",
    ]);
  });

  test("a caller identified only after 60 s is logged as unanswered at that moment, once", async () => {
    const { logged, timers, deps } = harness(UNANSWERED_AFTER_MS + 1_000);
    let identifyLate: IdentifyBrokerRequest = () => {};
    let answer: (response: Response) => void = () => {};

    const observed = observeBrokerRequest(
      siteRequest(),
      ROUTE,
      (identify) => {
        identifyLate = identify;
        return new Promise<Response>((resolve) => {
          answer = resolve;
        });
      },
      deps,
    );
    // The 60 s mark passes while the token check is still running.
    timers[0]?.fire();
    expect(logged).toEqual([]);

    identifyLate({ ...VERIFIED, action: "publish_site" });
    identifyLate({ ...VERIFIED, action: "publish_site" });

    expect(logged).toEqual([
      {
        msg: "sandbox tool broker request still unanswered after 60 s",
        extra: {
          route: ROUTE,
          method: "POST",
          action: "publish_site",
          session_id: SESSION_ID,
          turn_id: TURN_ID,
          sandbox: "sbx-site-1",
          duration_ms: UNANSWERED_AFTER_MS + 1_000,
        },
      },
    ]);
    answer(new Response("{}", { status: 202 }));
    await observed;
    expect(logged.map((entry) => entry.msg)).toEqual([
      "sandbox tool broker request still unanswered after 60 s",
      "sandbox tool broker request was slow or refused",
    ]);
  });

  test("an unverified request still open at the client's deadline writes nothing", async () => {
    const { logged, timers, deps } = harness(UNANSWERED_AFTER_MS);

    const observed = observeBrokerRequest(siteRequest(), ROUTE, async () => new Response("{}", { status: 401 }), deps);
    timers[0]?.fire();
    await observed;

    expect(logged).toEqual([]);
  });

  test("a handler that throws after verification is logged and the error still reaches the caller", async () => {
    const { logged, deps } = harness(3);
    const boom = new Error("database went away");

    const observed = observeBrokerRequest(
      siteRequest(),
      ROUTE,
      async (identify) => {
        identify({ ...VERIFIED, action: "site_status" });
        throw boom;
      },
      deps,
    );

    await expect(observed).rejects.toBe(boom);
    expect(logged[0]?.extra).toEqual({
      route: ROUTE,
      method: "POST",
      action: "site_status",
      session_id: SESSION_ID,
      turn_id: TURN_ID,
      sandbox: "sbx-site-1",
      status: null,
      duration_ms: 3,
      error_name: "Error",
    });
  });

  test("the log never carries the token or the tool arguments", async () => {
    const { logged, deps } = harness(SLOW_BROKER_REQUEST_MS);

    await observeBrokerRequest(siteRequest(), ROUTE, answeredAs(400, "add_or_update_page"), deps);

    const text = JSON.stringify(logged);
    expect(text).not.toContain("sbx_secret_token");
    expect(text).not.toContain("private-plan");
  });

  test("a refusal that never reads a large body answers without the body being pulled", async () => {
    const { deps } = harness(1);
    const chunk = new Uint8Array(1024 * 1024);
    let pulledBytes = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledBytes += chunk.byteLength;
        if (pulledBytes > 400 * chunk.byteLength) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const req = new Request(`https://studio.test${ROUTE}`, { method: "POST", body, duplex: "half" } as RequestInit);

    const response = await observeBrokerRequest(req, ROUTE, async () => new Response("{}", { status: 401 }), deps);

    expect(response.status).toBe(401);
    // A ReadableStream pulls up to its high-water mark ahead of any reader; nothing more.
    expect(pulledBytes).toBeLessThanOrEqual(2 * chunk.byteLength);
  });
});
