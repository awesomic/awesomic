import { describe, expect, test } from "bun:test";
import {
  COMPOSIO_AGENT_CALL_MAX_BYTES,
  ComposioError,
  REQUEST_TIMEOUT_CODE,
  RESPONSE_TOO_LARGE_CODE,
} from "./composio-client.ts";
import { createComposioToolRouter } from "./composio-tool-router.ts";

/** A deadline these tests never reach. */
const inTime = { signal: AbortSignal.timeout(60_000) };

function routerReturning(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const router = createComposioToolRouter({
    apiKey: "k",
    baseUrl: "https://composio.test/",
    sleep: async () => {},
    fetchImpl: (async (url: string, init: RequestInit) => {
      calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", ...headers },
      });
    }) as unknown as typeof fetch,
  });
  return { router, calls };
}

describe("Composio tool router client", () => {
  test("a session pins one account per toolkit and turns Composio's own connection, workbench and Instant tools off", async () => {
    const { router, calls } = routerReturning(201, { session_id: "trs_1" });
    expect(await router.createSession("studio_user_1", { accounts: { slack: "ca_s", gmail: "ca_g" } })).toEqual({
      sessionId: "trs_1",
    });
    expect(calls[0]).toEqual({
      url: "https://composio.test/api/v3.1/tool_router/session",
      method: "POST",
      body: {
        user_id: "studio_user_1",
        toolkits: { enable: ["gmail", "slack"] },
        connected_accounts: { gmail: ["ca_g"], slack: ["ca_s"] },
        manage_connections: { enable: false },
        workbench: { enable: false },
        instant: false,
      },
    });
  });

  test("execute parses completed, failed, blocked and input-required results without requiring a log id", async () => {
    const completed = routerReturning(200, { result_type: "completed", data: { a: 1 }, error: null, log_id: "log_1" });
    expect(await completed.router.execute("trs_1", { toolSlug: "GMAIL_FETCH_EMAILS", arguments: {} }, inTime)).toEqual({
      resultType: "completed",
      data: { a: 1 },
      error: null,
      logId: "log_1",
      instantChargeUsd: null,
    });
    // No `account`: the session pins it, and Composio refuses a connected account id there.
    expect(completed.calls[0]?.body).toEqual({ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} });

    const failed = routerReturning(200, {
      result_type: "failed",
      data: {},
      error: "boom",
      log_id: "log_2",
      instant_charge: { amount: "0.004", currency: "USD", charged_by: "composio" },
    });
    expect(await failed.router.execute("trs_1", { toolSlug: "X", arguments: {} }, inTime)).toMatchObject({
      resultType: "failed",
      error: "boom",
      instantChargeUsd: "0.004",
    });
    expect(failed.calls[0]?.body).toEqual({ tool_slug: "X", arguments: {} });

    const blocked = routerReturning(200, {
      result_type: "blocked",
      error: "ToolRouterV2_BadRequest: reconnect the account",
    });
    expect(await blocked.router.execute("trs_1", { toolSlug: "X", arguments: {} }, inTime)).toEqual({
      resultType: "blocked",
      error: "ToolRouterV2_BadRequest: reconnect the account",
      logId: null,
    });

    const input = routerReturning(200, { result_type: "input_required", input_requests: {} });
    expect(await input.router.execute("trs_1", { toolSlug: "X", arguments: {} }, inTime)).toEqual({
      resultType: "input_required",
    });
  });

  test("a failed execution may omit a log id; an upstream error carries its Retry-After and safe detail", async () => {
    const noLog = routerReturning(200, { result_type: "failed", data: {}, error: "refused" });
    await expect(noLog.router.execute("trs_1", { toolSlug: "X", arguments: {} }, inTime)).resolves.toMatchObject({
      resultType: "failed",
      logId: null,
    });
    const limited = routerReturning(
      429,
      { error: { slug: "rate_limited", message: "Composio rate limit for session trs_private" } },
      { "Retry-After": "3" },
    );
    const err = await limited.router.execute("trs_1", { toolSlug: "X", arguments: {} }, inTime).catch((e) => e);
    expect(err).toBeInstanceOf(ComposioError);
    expect(err).toMatchObject({
      status: 429,
      code: "rate_limited",
      retryAfterMs: 3_000,
      detail: "Composio rate limit for session trs_private",
    });
    // A POST is never retried by the client.
    expect(limited.calls).toHaveLength(1);
  });

  test("tool metadata keeps the hint tags; a missing tag list reads as no tags", async () => {
    const { router } = routerReturning(200, {
      slug: "GMAIL_FETCH_EMAILS",
      name: "Fetch emails",
      description: "d",
      toolkit: { slug: "GMAIL", name: "Gmail", logo: "" },
      input_parameters: { type: "object" },
      is_deprecated: false,
    });
    expect(await router.getTool("GMAIL_FETCH_EMAILS")).toEqual({
      slug: "GMAIL_FETCH_EMAILS",
      name: "Fetch emails",
      description: "d",
      toolkit: "gmail",
      tags: [],
      inputParameters: { type: "object" },
      isDeprecated: false,
      instant: false,
    });
  });

  test("a tool is deprecated by its top-level flag or its version's own (Composio's real shape)", async () => {
    const tool = (flags: Record<string, unknown>) =>
      routerReturning(200, {
        slug: "GMAIL_SEND_EMAIL",
        name: "Send email",
        toolkit: { slug: "gmail" },
        ...flags,
      }).router.getTool("GMAIL_SEND_EMAIL");
    const version = { displayName: "Send Email", version: "20261010_00", available_versions: ["20261010_00"] };
    expect((await tool({ is_deprecated: false, deprecated: { ...version, is_deprecated: false } })).isDeprecated).toBe(
      false,
    );
    expect((await tool({ is_deprecated: false, deprecated: { ...version, is_deprecated: true } })).isDeprecated).toBe(
      true,
    );
    expect((await tool({ is_deprecated: true, deprecated: { ...version, is_deprecated: false } })).isDeprecated).toBe(
      true,
    );
  });

  test("search returns primary then related slugs once, with the toolkit Composio named", async () => {
    const { router } = routerReturning(200, {
      success: true,
      results: [
        { index: 1, use_case: "q", primary_tool_slugs: ["A", "B"], related_tool_slugs: ["B", "C"], toolkits: [] },
      ],
      tool_schemas: { A: { toolkit: "GMAIL", tool_slug: "A", description: "first" } },
    });
    expect(await router.search("trs_1", "q")).toEqual([
      { toolSlug: "A", toolkit: "gmail", description: "first" },
      { toolSlug: "B", toolkit: null, description: null },
      { toolSlug: "C", toolkit: null, description: null },
    ]);
  });

  test("search surfaces an explicit provider failure instead of returning no tools", async () => {
    const { router } = routerReturning(200, {
      success: false,
      error: { slug: "ToolRouterV2_BadRequest", message: "search session is invalid" },
      results: [],
    });
    await expect(router.search("trs_1", "q")).rejects.toMatchObject({
      code: "ToolRouterV2_BadRequest",
      detail: "search session is invalid",
    });
  });

  test("search ignores an empty error object when the response succeeded", async () => {
    const { router } = routerReturning(200, { success: true, error: {}, results: [], tool_schemas: {} });
    await expect(router.search("trs_1", "q")).resolves.toEqual([]);
  });

  test("search treats any non-empty error object as a failure", async () => {
    const { router } = routerReturning(200, { error: { code: "E_SEARCH" }, results: [] });
    await expect(router.search("trs_1", "q")).rejects.toMatchObject({ code: "search_failed" });
  });
});

describe("Composio response size cap", () => {
  /** A chunked body (no Content-Length) that would be `chunks × chunkBytes` long; counts what was pulled. */
  function streamingRouter(chunks: number, chunkBytes: number) {
    let pulled = 0;
    let calls = 0;
    const chunk = new TextEncoder().encode("x".repeat(chunkBytes));
    const router = createComposioToolRouter({
      apiKey: "k",
      baseUrl: "https://composio.test/",
      sleep: async () => {},
      fetchImpl: (async () => {
        calls += 1;
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent === 0) controller.enqueue(new TextEncoder().encode('{"result_type":"completed","data":{"x":"'));
            if (sent >= chunks) {
              controller.enqueue(new TextEncoder().encode('"},"log_id":"log_1"}'));
              controller.close();
              return;
            }
            sent += 1;
            pulled += chunkBytes;
            controller.enqueue(chunk);
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    return { router, pulled: () => pulled, calls: () => calls };
  }

  test("an execution answering past 4 MB is refused while streaming, never buffered whole or retried", async () => {
    // 150 MB on offer; reading stops just past the cap.
    const { router, pulled, calls } = streamingRouter(150 * 16, 64 * 1024);
    const error = await router
      .execute("trs_1", { toolSlug: "GMAIL_FETCH_EMAILS", arguments: {} }, inTime)
      .catch((e) => e);
    expect(error).toBeInstanceOf(ComposioError);
    expect((error as ComposioError).code).toBe(RESPONSE_TOO_LARGE_CODE);
    expect(pulled()).toBeLessThanOrEqual(COMPOSIO_AGENT_CALL_MAX_BYTES + 2 * 64 * 1024);
    expect(calls()).toBe(1);
  });

  test("a declared Content-Length over the cap is refused before reading", async () => {
    const router = createComposioToolRouter({
      apiKey: "k",
      baseUrl: "https://composio.test/",
      sleep: async () => {},
      fetchImpl: (async () =>
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json", "Content-Length": String(COMPOSIO_AGENT_CALL_MAX_BYTES + 1) },
        })) as unknown as typeof fetch,
    });
    await expect(router.getTool("GMAIL_FETCH_EMAILS")).rejects.toMatchObject({ code: RESPONSE_TOO_LARGE_CODE });
  });

  test("a body under the cap still parses", async () => {
    const { router } = streamingRouter(4, 1024);
    const execution = await router.execute("trs_1", { toolSlug: "GMAIL_FETCH_EMAILS", arguments: {} }, inTime);
    expect(execution).toMatchObject({ resultType: "completed", logId: "log_1" });
  });
});

describe("Composio tool router: the caller's deadline", () => {
  /** A Composio that never answers until the request's signal aborts, like a slow app behind it. */
  function silentRouter() {
    const signals: Array<AbortSignal | null | undefined> = [];
    const router = createComposioToolRouter({
      apiKey: "k",
      baseUrl: "https://composio.test/",
      sleep: async () => {},
      fetchImpl: ((_url: string, init: RequestInit) => {
        signals.push(init.signal);
        return new Promise((_resolve, reject) => {
          const signal = init.signal as AbortSignal;
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }) as unknown as typeof fetch,
    });
    return { router, signals };
  }

  test("execute waits on the caller's deadline, and its expiry is a timeout, not a generic failure", async () => {
    const { router, signals } = silentRouter();
    const deadline = AbortSignal.timeout(20);
    const error = await router
      .execute("trs_1", { toolSlug: "FIGMA_RENDER_IMAGES_OF_FILE_NODES", arguments: {} }, { signal: deadline })
      .catch((e) => e);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toBe(deadline);
    expect(error).toBeInstanceOf(ComposioError);
    expect(error).toMatchObject({ status: 0, code: REQUEST_TIMEOUT_CODE, message: "Composio request timed out" });
  });

  test("a deadline that runs out while the answer is still arriving is a timeout too", async () => {
    const router = createComposioToolRouter({
      apiKey: "k",
      baseUrl: "https://composio.test/",
      sleep: async () => {},
      fetchImpl: (async (_url: string, init: RequestInit) => {
        const signal = init.signal as AbortSignal;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"result_type":"completed","data":{'));
            signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
          },
        });
        return new Response(body, { status: 200, headers: { "Content-Type": "application/json" } });
      }) as unknown as typeof fetch,
    });
    const error = await router
      .execute("trs_1", { toolSlug: "GMAIL_FETCH_EMAILS", arguments: {} }, { signal: AbortSignal.timeout(20) })
      .catch((e) => e);
    expect(error).toMatchObject({ code: REQUEST_TIMEOUT_CODE });
  });

  test("a connection failure that is not a timeout keeps its own name", async () => {
    const router = createComposioToolRouter({
      apiKey: "k",
      baseUrl: "https://composio.test/",
      sleep: async () => {},
      fetchImpl: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const error = await router.execute("trs_1", { toolSlug: "X", arguments: {} }, inTime).catch((e) => e);
    expect(error).toMatchObject({ status: 0, code: "request_failed", message: "Composio request failed: TypeError" });
  });
});
