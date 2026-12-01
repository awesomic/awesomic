import { describe, expect, test } from "bun:test";
import { appRuntimeBrokerTimeoutMs, brokerClientHandlers } from "../mcp-app-runtime-client.ts";

const URL = "https://worker.example.com/proxy/app-runtime";
const TOKEN = "rt_droplet_token";
const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const source = await Bun.file(new globalThis.URL("../mcp-app-runtime.ts", import.meta.url)).text();

interface Captured {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: unknown;
  signal?: unknown;
}

function stubFetch(response: Response, captured: Captured[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>)) headers[k] = v;
    captured.push({
      url: String(input),
      method: init?.method,
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      signal: init?.signal,
    });
    return response;
  }) as unknown as typeof fetch;
}

function textOf(result: { content: { text: string }[] }): unknown {
  return JSON.parse(result.content[0]!.text);
}

describe("brokerClientHandlers", () => {
  test("start POSTs op:start with the bearer token and unwraps result", async () => {
    const captured: Captured[] = [];
    const response = new Response(JSON.stringify({ result: { state: "running", preview_url: "https://preview" } }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(response, captured), SESSION_ID);

    const out = await handlers.start();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe(URL);
    expect(captured[0]!.method).toBe("POST");
    expect(captured[0]!.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(captured[0]!.headers["Content-Type"]).toBe("application/json");
    expect(captured[0]!.headers["x-somic-runtime-session-id"]).toBe(SESSION_ID);
    expect(captured[0]!.body).toEqual({ op: "start" });
    expect((out as { isError?: boolean }).isError).toBeUndefined();
    expect(textOf(out)).toEqual({ state: "running", preview_url: "https://preview" });
  });

  test("set_command forwards the command in the body", async () => {
    const captured: Captured[] = [];
    const response = new Response(JSON.stringify({ result: { configured_command: "bun run dev" } }), { status: 200 });
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(response, captured));

    await handlers.setCommand({ dev_command: "bun run dev" });
    expect(captured[0]!.body).toEqual({ op: "set_command", dev_command: "bun run dev" });
  });

  test("provision forwards one typed operation without raw shell authority", async () => {
    const captured: Captured[] = [];
    const response = new Response(JSON.stringify({ result: { state: "completed", exit_code: 0 } }), { status: 200 });
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(response, captured), SESSION_ID);

    await handlers.provision({ kind: "db_mysql", database: "app_db", user: "app_user" });
    expect(captured[0]!.body).toEqual({
      op: "provision",
      operation: { kind: "db_mysql", database: "app_db", user: "app_user" },
    });
  });

  test("maps a broker 500 to an isError ToolResult carrying the broker error", async () => {
    const captured: Captured[] = [];
    const response = new Response(JSON.stringify({ error: "app_runtime_failed" }), { status: 500 });
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(response, captured));

    const out = await handlers.start();
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(textOf(out)).toEqual({ error: "app_runtime_failed", state: "error" });
  });

  test("a proxy's non-JSON reply to start reads as an unknown outcome, never as its HTML page", async () => {
    // Production 2026-10-12: Start outlived Cloudflare's edge timeout and the
    // agent received Cloudflare's whole 524 HTML page as the tool error.
    const page = "<!DOCTYPE html><html><head><title>example.test | 524: A timeout occurred</title></head></html>";
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(new Response(page, { status: 524 }), []));

    const out = await handlers.start();
    expect((out as { isError?: boolean }).isError).toBe(true);
    const { error, state } = textOf(out) as { error: string; state: string };
    expect(state).toBe("error");
    expect(error).not.toContain("<!DOCTYPE");
    expect(error).toContain("HTTP 524");
    expect(error).toContain("may still be running");
    expect(error).toContain("app_runtime_status");
  });

  test("a proxy's non-JSON reply to status names the HTTP status without pointing back at status", async () => {
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(new Response("<html>502</html>", { status: 502 }), []));

    const out = await handlers.status();
    expect((out as { isError?: boolean }).isError).toBe(true);
    const { error } = textOf(out) as { error: string };
    expect(error).toBe("Studio did not answer the app runtime status request (HTTP 502, not a Studio response).");
  });

  test("an HTML page with a success status is an error with a named reason, not a result", async () => {
    const page = "<!DOCTYPE html><html><body>Sign in to continue</body></html>";
    const handlers = brokerClientHandlers(
      URL,
      TOKEN,
      stubFetch(new Response(page, { status: 200, headers: { "content-type": "text/html" } }), []),
    );

    const out = await handlers.status();
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(textOf(out)).toEqual({
      error: "The service answered HTTP 200 with an HTML page (text/html) instead of JSON.",
      state: "error",
    });
  });

  test("an empty body with a success status is an error with a named reason, not an empty result", async () => {
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(new Response("", { status: 200 }), []));

    const out = await handlers.status();
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect((textOf(out) as { error: string }).error).toContain("HTTP 200 with an empty body");
  });

  test("an empty error body to start reads as an unknown outcome, like a proxy page", async () => {
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(new Response("", { status: 504 }), []));

    const out = await handlers.start();
    expect((out as { isError?: boolean }).isError).toBe(true);
    const { error, state } = textOf(out) as { error: string; state: string };
    expect(state).toBe("error");
    expect(error).toContain("HTTP 504");
    expect(error).toContain("may still be running");
    expect(error).toContain("app_runtime_status");
  });

  test("maps a network throw to an isError ToolResult", async () => {
    const throwingFetch = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    const handlers = brokerClientHandlers(URL, TOKEN, throwingFetch);

    const out = await handlers.stop();
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect(textOf(out)).toEqual({ error: "connection refused", state: "error" });
  });

  test("quick requests carry the ordinary bounded broker deadline", async () => {
    const captured: Captured[] = [];
    const response = new Response(JSON.stringify({ result: { state: "running" } }), { status: 200 });
    const handlers = brokerClientHandlers(URL, TOKEN, stubFetch(response, captured));

    await handlers.status();
    expect(captured).toHaveLength(1);
    expect(captured[0]!.signal).toBeInstanceOf(AbortSignal);
  });

  test("start/stop defer settlement to the lifecycle producer; quick ops keep the 30s bound", async () => {
    expect(appRuntimeBrokerTimeoutMs("start")).toBeNull();
    expect(appRuntimeBrokerTimeoutMs("stop")).toBeNull();
    expect(appRuntimeBrokerTimeoutMs("status")).toBe(30_000);
    expect(appRuntimeBrokerTimeoutMs("set_command")).toBe(30_000);
    expect(appRuntimeBrokerTimeoutMs("set_preview_path")).toBe(30_000);
    expect(appRuntimeBrokerTimeoutMs("provision")).toBe(30_000);
    const captured: Captured[] = [];
    const response = new Response(JSON.stringify({ result: { state: "running" } }), { status: 200 });
    await brokerClientHandlers(URL, TOKEN, stubFetch(response, captured)).start();
    expect(captured[0]!.signal).toBeUndefined();
  });

  test("a timeout/abort rejection surfaces as an isError result, not an uncaught throw", async () => {
    // Mirror AbortSignal.timeout firing: fetch rejects with a TimeoutError.
    const abortingFetch = (async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    }) as unknown as typeof fetch;
    const handlers = brokerClientHandlers(URL, TOKEN, abortingFetch);

    const out = await handlers.start();
    expect((out as { isError?: boolean }).isError).toBe(true);
    expect((textOf(out) as { state?: string }).state).toBe("error");
  });
});

describe("direct host app runtime", () => {
  test("injects a separate max-one operation lock pool", () => {
    expect(source).toContain("createDevServerOperationLockPool(databaseUrl, 1)");
    expect(source).toContain("createRuntimeServerStore(db, { operationLockPool: getOperationLockPool() })");
    expect(source).toContain("withVercelAppTaskLock({ pool: getOperationLockPool(), taskId, operation })");
  });
});
