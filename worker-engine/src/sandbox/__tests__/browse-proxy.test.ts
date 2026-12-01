// worker-engine/src/sandbox/__tests__/browse-proxy.test.ts

import { describe, expect, test } from "bun:test";
import type { Browser } from "playwright-core";
import type { VerifyRuntimeTokenResult } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE, runtimeServerName } from "@/runtime/runtime-wire.ts";
import type { BrowseToolResult } from "../../tools/browser/browse-core.ts";
import { PLAYWRIGHT_CLEANUP_DEADLINE_MS } from "../../tools/browser/page-realm-deadline.ts";
import { getSandboxMetrics } from "../metrics.ts";
import { handleBrowseProxy, parseBrowseBody, pinnedResolverRules } from "../proxy/browse.ts";
import type { ProxyRateLimiter } from "../proxy/rate-limit.ts";
import { issueSandboxToken, SANDBOX_TOKEN_AUDIENCE_BROWSER } from "../proxy/tokens.ts";

// launchBrowser must never fire on the auth / rate-limit / blocked-host paths below.
const failLaunch = async (): Promise<Browser> => {
  throw new Error("launchBrowser should not be called");
};
const allowAll: ProxyRateLimiter = { check: () => ({ allowed: true, retryAfterMs: 0 }) } as ProxyRateLimiter;
const denyAll: ProxyRateLimiter = { check: () => ({ allowed: false, retryAfterMs: 1_000 }) } as ProxyRateLimiter;
const resolvePublic = async () => ["93.184.216.34"]; // example.com-style public IP

const SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const TURN_ID = "11111111-2222-4333-8444-555555555555";
const SERVER_A = "server-a";
const SERVER_B = "server-b";

const verifiedRuntimeToken = (overrides: Partial<Extract<VerifyRuntimeTokenResult, { ok: true }>> = {}) => ({
  ok: true as const,
  tokenId: "token-a",
  serverId: SERVER_A,
  teamId: "team",
  projectId: null,
  sessionId: SESSION_ID,
  turnId: TURN_ID,
  ...overrides,
});

const runtimeVerifier = (result: VerifyRuntimeTokenResult = verifiedRuntimeToken()) => ({
  verifyBoundTurn: async (input: { token: string; audience: string }) => {
    expect(input.audience).toBe(RUNTIME_TOKEN_AUDIENCE_BROWSER_BROWSE);
    return result;
  },
});

const currentRuntimeAuthority = async () => ({ activeServerId: SERVER_A, turnIsCurrent: true, tokenLive: true });

function reqWith(token: string | null, body: unknown, extraHeaders: Record<string, string> = {}): Request {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  Object.assign(headers, extraHeaders);
  return new Request("https://worker.example.com/proxy/browse", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

function issueBrowserToken(name: string): string {
  return issueSandboxToken(name, "session-browser", SANDBOX_TOKEN_AUDIENCE_BROWSER);
}

describe("parseBrowseBody", () => {
  test("accepts a valid url and clamps the viewport", () => {
    const p = parseBrowseBody({ url: "https://example.com", viewport: { width: 99999, height: 50 } });
    expect(p?.url).toBe("https://example.com");
    expect(p?.viewport).toEqual({ width: 4000, height: 200 });
  });
  test("flags wantsSave only when save_dir is a non-empty string", () => {
    expect(parseBrowseBody({ url: "https://x.com", save_dir: "/cwd/references" })?.wantsSave).toBe(true);
    expect(parseBrowseBody({ url: "https://x.com" })?.wantsSave).toBe(false);
    expect(parseBrowseBody({ url: "https://x.com", save_dir: "" })?.wantsSave).toBe(false);
  });
  test("rejects empty / oversized url and non-object bodies", () => {
    expect(parseBrowseBody({ url: "" })).toBeNull();
    expect(parseBrowseBody({ url: `https://x.com/${"a".repeat(2100)}` })).toBeNull();
    expect(parseBrowseBody("nope")).toBeNull();
  });
});

describe("pinnedResolverRules (host pre-validation + resolver backstop)", () => {
  test("pins a public host to its validated IP, maps every other host to NOTFOUND, and keeps the proxy host", async () => {
    const { rules, ip } = await pinnedResolverRules("https://example.com/x", async () => ["93.184.216.34"]);
    expect(ip).toBe("93.184.216.34");
    expect(rules).toBe(
      "MAP example.com 93.184.216.34,MAP www.example.com 93.184.216.34,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1",
    );
  });
  test("allows only a separately validated apex/www alias for a canonical redirect", async () => {
    const { rules, ip } = await pinnedResolverRules("https://example.test", async (hostname) => {
      if (hostname === "example.test") return ["8.8.8.8"];
      if (hostname === "www.example.test") return ["1.1.1.1"];
      throw new Error(`unexpected host ${hostname}`);
    });
    expect(ip).toBe("8.8.8.8");
    expect(rules).toBe("MAP example.test 8.8.8.8,MAP www.example.test 1.1.1.1,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1");
  });
  test("omits an unavailable or private www alias instead of widening egress", async () => {
    const { rules } = await pinnedResolverRules("https://example.com", async (hostname) => {
      if (hostname === "example.com") return ["93.184.216.34"];
      return ["169.254.169.254"];
    });
    expect(rules).toBe("MAP example.com 93.184.216.34,MAP * ~NOTFOUND,EXCLUDE 127.0.0.1");
  });
  test("rejects a host that resolves to a private/reserved IP", async () => {
    await expect(pinnedResolverRules("https://evil.test/", async () => ["10.0.0.5"])).rejects.toThrow(
      /private|reserved|blocked/i,
    );
  });
  test("rejects a host that STRADDLES public + private answers (rebind attempt)", async () => {
    await expect(
      pinnedResolverRules("https://evil.test/", async () => ["93.184.216.34", "169.254.169.254"]),
    ).rejects.toThrow(/private|reserved|blocked/i);
  });
  test("brackets an IPv6 literal in the map rule", async () => {
    const { rules } = await pinnedResolverRules("https://v6.test/", async () => ["2606:2800:220:1:248:1893:25c8:1946"]);
    expect(rules).toContain("MAP v6.test [2606:2800:220:1:248:1893:25c8:1946]");
  });
});

describe("handleBrowseProxy", () => {
  test("rejects without a bearer token", async () => {
    const res = await handleBrowseProxy(reqWith(null, { url: "https://example.com" }), { launchBrowser: failLaunch });
    expect(res.status).toBe(401);
  });
  test("rejects a forged token", async () => {
    const res = await handleBrowseProxy(reqWith("sbx_forged", { url: "https://example.com" }), {
      launchBrowser: failLaunch,
    });
    expect(res.status).toBe(401);
  });
  test("rejects general and every wrong-audience sandbox token", async () => {
    const tokens = [
      issueSandboxToken("sandbox-browse-general", "session-browser"),
      issueSandboxToken("sandbox-browse-openai", "session-browser", "llm.openai"),
      issueSandboxToken("sandbox-browse-anthropic", "session-browser", "llm.anthropic"),
      issueSandboxToken("sandbox-browse-cursor", "session-browser", "llm.cursor"),
      issueSandboxToken("sandbox-browse-llm", "session-browser", "llm.openrouter"),
      issueSandboxToken("sandbox-browse-image", "session-browser", "openrouter.image"),
      issueSandboxToken("sandbox-browse-templates", "session-browser", "templates.rag"),
      issueSandboxToken("sandbox-browse-video", "session-browser", "video.studio"),
      issueSandboxToken("sandbox-browse-app", "session-browser", "app.runtime"),
    ];
    for (const token of tokens) {
      const res = await handleBrowseProxy(reqWith(token, { url: "https://example.com" }), {
        launchBrowser: failLaunch,
      });
      expect(res.status).toBe(401);
    }
  });
  test("rejects an rt_ browse token when the session project is actively attached to another server", async () => {
    const res = await handleBrowseProxy(
      reqWith("rt_server_a_token", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID }),
      {
        launchBrowser: failLaunch,
        runtimeTokenStore: runtimeVerifier(),
        resolveRuntimeBrowseAuthority: async () => ({ activeServerId: SERVER_B, turnIsCurrent: true, tokenLive: true }),
      },
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid runtime token", reason: "server_mismatch" });
  });

  test("a token the authority snapshot finds revoked is refused before any other authority refusal", async () => {
    const res = await handleBrowseProxy(
      reqWith("rt_server_a_token", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID }),
      {
        launchBrowser: failLaunch,
        runtimeTokenStore: runtimeVerifier(),
        resolveRuntimeBrowseAuthority: async () => ({
          activeServerId: SERVER_B,
          turnIsCurrent: false,
          tokenLive: false,
        }),
      },
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid runtime token", reason: "revoked" });
  });

  test.each([
    ["expired", "expired"],
    ["wrong audience", "wrong_audience"],
  ] as const)("rejects an rt_ browse token that is %s with its named reason", async (_label, reason) => {
    const res = await handleBrowseProxy(
      reqWith("rt_invalid", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID }),
      {
        launchBrowser: failLaunch,
        runtimeTokenStore: runtimeVerifier({ ok: false, reason }),
        resolveRuntimeBrowseAuthority: currentRuntimeAuthority,
      },
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "invalid runtime token", reason });
  });

  test("a valid exact-turn token on the session project's active server reaches the existing browse path", async () => {
    const browser = { close: async () => undefined } as unknown as Browser;
    const res = await handleBrowseProxy(
      reqWith("rt_valid", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID }),
      {
        launchBrowser: async () => browser,
        resolveHost: resolvePublic,
        rateLimiter: allowAll,
        runtimeTokenStore: runtimeVerifier(),
        resolveRuntimeBrowseAuthority: currentRuntimeAuthority,
        runBrowseUrl: async () => ({ content: [{ type: "text", text: "browsed" }] }),
      },
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ result: { content: [{ text: "browsed" }] } });
  });

  test("requires the independently carried session and exact token session before durable authority lookup", async () => {
    const missing = await handleBrowseProxy(reqWith("rt_missing_session", { url: "https://example.com" }), {
      launchBrowser: failLaunch,
      runtimeTokenStore: runtimeVerifier(),
      resolveRuntimeBrowseAuthority: currentRuntimeAuthority,
    });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ reason: "missing_session_identity" });

    const mismatch = await handleBrowseProxy(
      reqWith(
        "rt_wrong_session",
        { url: "https://example.com" },
        { "x-somic-runtime-session-id": "ffffffff-eeee-4ddd-8ccc-bbbbbbbbbbbb" },
      ),
      {
        launchBrowser: failLaunch,
        runtimeTokenStore: runtimeVerifier(),
        resolveRuntimeBrowseAuthority: currentRuntimeAuthority,
      },
    );
    expect(mismatch.status).toBe(401);
    expect(await mismatch.json()).toMatchObject({ reason: "turn_scope_mismatch" });
  });

  test("returns 503 when runtime verification or durable authority is unavailable", async () => {
    const request = () =>
      reqWith("rt_unavailable", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID });
    for (const runtimeTokenStore of [
      undefined,
      { verifyBoundTurn: async () => Promise.reject(new Error("db unavailable")) },
    ]) {
      const before = getSandboxMetrics().broker_5xx_count;
      const verifier = await handleBrowseProxy(request(), {
        launchBrowser: failLaunch,
        runtimeTokenStore,
        resolveRuntimeBrowseAuthority: currentRuntimeAuthority,
      });
      expect(verifier.status).toBe(503);
      expect(await verifier.json()).toMatchObject({ reason: "runtime_verifier_unavailable" });
      // A dependency that THROWS is an operator-visible broker 5xx; a dependency that is
      // simply not wired is a configuration state and stays quiet.
      expect(getSandboxMetrics().broker_5xx_count - before).toBe(runtimeTokenStore ? 1 : 0);
    }

    for (const resolveRuntimeBrowseAuthority of [undefined, async () => Promise.reject(new Error("db unavailable"))]) {
      const before = getSandboxMetrics().broker_5xx_count;
      const authority = await handleBrowseProxy(request(), {
        launchBrowser: failLaunch,
        runtimeTokenStore: runtimeVerifier(),
        resolveRuntimeBrowseAuthority,
      });
      expect(authority.status).toBe(503);
      expect(await authority.json()).toMatchObject({ reason: "runtime_authority_unavailable" });
      expect(getSandboxMetrics().broker_5xx_count - before).toBe(resolveRuntimeBrowseAuthority ? 1 : 0);
    }
  });

  test("rejects a detached server and a turn that is no longer current", async () => {
    const request = () =>
      reqWith("rt_scoped", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID });
    const detached = await handleBrowseProxy(request(), {
      launchBrowser: failLaunch,
      runtimeTokenStore: runtimeVerifier(),
      resolveRuntimeBrowseAuthority: async () => ({ activeServerId: null, turnIsCurrent: true, tokenLive: true }),
    });
    expect(detached.status).toBe(401);
    expect(await detached.json()).toMatchObject({ reason: "server_mismatch" });

    const ended = await handleBrowseProxy(request(), {
      launchBrowser: failLaunch,
      runtimeTokenStore: runtimeVerifier(),
      resolveRuntimeBrowseAuthority: async () => ({ activeServerId: SERVER_A, turnIsCurrent: false, tokenLive: true }),
    });
    expect(ended.status).toBe(401);
    expect(await ended.json()).toMatchObject({ reason: "turn_not_current" });
  });

  test("rate-limits rt_ browsing by the verified server name and session", async () => {
    const keys: string[] = [];
    const res = await handleBrowseProxy(
      reqWith("rt_rate_limited", { url: "https://example.com" }, { "x-somic-runtime-session-id": SESSION_ID }),
      {
        launchBrowser: failLaunch,
        runtimeTokenStore: runtimeVerifier(),
        resolveRuntimeBrowseAuthority: currentRuntimeAuthority,
        rateLimiter: {
          check: (key) => {
            keys.push(key);
            return { allowed: false, retryAfterMs: 1_000 };
          },
        } as ProxyRateLimiter,
      },
    );
    expect(res.status).toBe(429);
    expect(keys).toEqual([`${runtimeServerName(SERVER_A)}:${SESSION_ID}`]);
  });
  test("rejects an invalid body with 400", async () => {
    const token = issueBrowserToken("sandbox-browse-400");
    const res = await handleBrowseProxy(reqWith(token, { url: "" }), {
      launchBrowser: failLaunch,
      rateLimiter: allowAll,
    });
    expect(res.status).toBe(400);
  });
  test("returns 429 when the per-sandbox rate limit denies", async () => {
    const token = issueBrowserToken("sandbox-browse-429");
    const res = await handleBrowseProxy(reqWith(token, { url: "https://example.com" }), {
      launchBrowser: failLaunch,
      resolveHost: resolvePublic,
      rateLimiter: denyAll,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
  });
  test("SSRF: a host that resolves to a private IP is blocked BEFORE any browser launch", async () => {
    const token = issueBrowserToken("sandbox-browse-ssrf");
    const res = await handleBrowseProxy(reqWith(token, { url: "https://evil.test/" }), {
      launchBrowser: failLaunch, // asserts the browser is never launched for a blocked host
      resolveHost: async () => ["169.254.169.254"],
      rateLimiter: allowAll,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { isError?: boolean } };
    expect(body.result.isError).toBe(true);
    expect(JSON.stringify(body.result)).toMatch(/private|reserved|blocked/i);
  });

  test("returns an explicit 504 before a slow browse can become a public tunnel 524", async () => {
    const token = issueBrowserToken("sandbox-browse-timeout");
    let closeCalls = 0;
    let resolveBrowse: ((result: BrowseToolResult) => void) | null = null;
    const browser = {
      close: async () => {
        closeCalls += 1;
        resolveBrowse?.({ content: [{ type: "text", text: "closed" }], isError: true });
      },
    } as unknown as Browser;

    const res = await handleBrowseProxy(reqWith(token, { url: "https://example.com" }), {
      launchBrowser: async () => browser,
      resolveHost: resolvePublic,
      rateLimiter: allowAll,
      operationTimeoutMs: 1,
      runBrowseUrl: async () =>
        new Promise<BrowseToolResult>((resolve) => {
          resolveBrowse = resolve;
        }),
    });

    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({
      error: "browser_broker_timeout",
      code: "BROWSER_BROKER_TIMEOUT",
    });
    expect(closeCalls).toBe(1);
  });

  test("a browser that will not close still returns the 504 instead of hanging with it", async () => {
    // The timeout path is exactly when the renderer is most likely wedged, and
    // Playwright's close RPC travels to that same wedged browser. An unbounded
    // close here would replace the operation timeout we just enforced with an
    // identical unbounded wait, and the caller would never receive its 504 —
    // the public tunnel would time out instead, which is what this bounds.
    const token = issueBrowserToken("sandbox-browse-wedged-close");
    let closeCalls = 0;
    const browser = {
      close: () => {
        closeCalls += 1;
        return new Promise<void>(() => {});
      },
    } as unknown as Browser;

    const started = Date.now();
    const res = await handleBrowseProxy(reqWith(token, { url: "https://example.com" }), {
      launchBrowser: async () => browser,
      resolveHost: resolvePublic,
      rateLimiter: allowAll,
      operationTimeoutMs: 1,
      // A test-sized grace: the assertion is that the close is BOUNDED, and a
      // bound measured against the production default would race the test
      // runner's own timeout rather than the behaviour.
      cleanupDeadlineMs: 30,
      runBrowseUrl: async () => new Promise<BrowseToolResult>(() => {}),
    });

    expect(res.status).toBe(504);
    expect(await res.json()).toMatchObject({ code: "BROWSER_BROKER_TIMEOUT" });
    expect(closeCalls).toBeGreaterThan(0);
    // Bounded by the shared cleanup deadline, not by the caller's patience.
    expect(Date.now() - started).toBeLessThan(PLAYWRIGHT_CLEANUP_DEADLINE_MS);
  });
});
