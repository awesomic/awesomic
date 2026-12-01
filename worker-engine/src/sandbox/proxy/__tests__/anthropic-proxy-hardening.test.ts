import { describe, expect, test } from "bun:test";
import type { VerifyRuntimeTokenResult } from "@/runtime/runtime-token-store.ts";
import {
  RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC,
  RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER,
  runtimeProxySessionHeaders,
} from "@/runtime/runtime-wire.ts";
import { handleAnthropicProxy, handleOpenRouterLlmProxy } from "../handler.ts";
import { issueSandboxToken, revokeSandboxToken } from "../tokens.ts";

const MODEL = "claude-sonnet-4-5";
const RT_SERVER_ID = "11111111-2222-4333-8444-555555555555";
const RT_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function scopedToken(name: string): string {
  return issueSandboxToken(name, "", RUNTIME_TOKEN_AUDIENCE_LLM_ANTHROPIC);
}

function req(path: string, method: string, token: string, body?: string): Request {
  return new Request(`https://worker.example.com/proxy/anthropic${path}`, {
    method,
    headers: { "x-api-key": token, "Content-Type": "application/json" },
    body,
  });
}

/** An rt_-authenticated anthropic request (persistent DO server, the classic path). */
function rtReq(body: string): Request {
  return new Request("https://worker.example.com/proxy/anthropic/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": "rt_classic_runtime",
      "Content-Type": "application/json",
      ...runtimeProxySessionHeaders(RT_SESSION_ID),
    },
    body,
  });
}

const verifyRtOk = async (): Promise<VerifyRuntimeTokenResult> => ({
  ok: true,
  tokenId: "tok-1",
  serverId: RT_SERVER_ID,
  teamId: "team-1",
  projectId: null,
  sessionId: RT_SESSION_ID,
});

describe("anthropic broker upstream headers", () => {
  // A Studio behind a CDN edge receives the edge's client-address and proxy-chain
  // headers. Anthropic's API sits behind Cloudflare too, and refuses a request that
  // carries Cloudflare's own CF-Connecting-IP as a loop (403, error 1000), so every
  // Claude turn through such a Studio failed before reaching the model.
  test("never forwards the caller's edge or proxy-chain headers, and keeps the API's own", async () => {
    const token = scopedToken("sbx-edge-headers");
    let forwarded: Headers | null = null;
    const deps = {
      upstreamFetch: async (r: Request) => {
        forwarded = r.headers;
        return new Response("{}", { status: 200 });
      },
      getApiKey: () => "sk-ant-real",
    };
    const edge = new Request("https://worker.example.com/proxy/anthropic/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": token,
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "context-1m-2025-08-07",
        "User-Agent": "claude-cli/2.1.321",
        "CF-Connecting-IP": "203.0.113.7",
        "CF-Ray": "a5faf7faff1f1fd1-IAD",
        "CF-IPCountry": "UA",
        "CF-Visitor": '{"scheme":"https"}',
        "CDN-Loop": "cloudflare",
        "True-Client-IP": "203.0.113.7",
        "X-Forwarded-For": "203.0.113.7",
        "X-Forwarded-Proto": "https",
        "X-Forwarded-Host": "studio.example",
        "X-Real-IP": "203.0.113.7",
        Forwarded: "for=203.0.113.7",
        Via: "1.1 Caddy",
      },
      body: "{}",
    });
    try {
      expect((await handleAnthropicProxy(edge, deps)).status).toBe(200);
      const sent = forwarded as Headers | null;
      if (!sent) throw new Error("expected an upstream request");
      for (const name of [
        "cf-connecting-ip",
        "cf-ray",
        "cf-ipcountry",
        "cf-visitor",
        "cdn-loop",
        "true-client-ip",
        "x-forwarded-for",
        "x-forwarded-proto",
        "x-forwarded-host",
        "x-real-ip",
        "forwarded",
        "via",
      ]) {
        expect({ name, value: sent.get(name) }).toEqual({ name, value: null });
      }
      expect(sent.get("x-api-key")).toBe("sk-ant-real");
      expect(sent.get("anthropic-version")).toBe("2023-06-01");
      expect(sent.get("anthropic-beta")).toBe("context-1m-2025-08-07");
      expect(sent.get("user-agent")).toBe("claude-cli/2.1.321");
      expect(sent.get("content-type")).toBe("application/json");
    } finally {
      await revokeSandboxToken(token);
    }
  });
});

describe("H3 anthropic proxy exact-route allowlist", () => {
  test("admits only the exact (method, path) surface the claude CLI needs", async () => {
    const token = scopedToken("sbx-routes-ok");
    const seen: string[] = [];
    const deps = {
      upstreamFetch: async (r: Request) => {
        seen.push(new URL(r.url).pathname);
        return new Response("{}", { status: 200 });
      },
      getApiKey: () => "sk-ant-real",
    };
    try {
      expect((await handleAnthropicProxy(req("/v1/messages", "POST", token, "{}"), deps)).status).toBe(200);
      expect((await handleAnthropicProxy(req("/v1/messages/count_tokens", "POST", token, "{}"), deps)).status).toBe(
        200,
      );
      expect((await handleAnthropicProxy(req("/v1/models", "GET", token), deps)).status).toBe(200);
      expect(seen).toEqual(["/v1/messages", "/v1/messages/count_tokens", "/v1/models"]);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("rejects sub-path leaks, admin/beta, and wrong methods the prefix match used to admit", async () => {
    const token = scopedToken("sbx-routes-deny");
    let upstreamCalls = 0;
    const deps = {
      upstreamFetch: async () => {
        upstreamCalls++;
        return new Response("{}", { status: 200 });
      },
      getApiKey: () => "sk-ant-real",
    };
    try {
      // Sub-path leak under /v1/messages (batch API): previously admitted by the prefix match.
      expect((await handleAnthropicProxy(req("/v1/messages/batches", "POST", token, "{}"), deps)).status).toBe(403);
      // Admin / beta surfaces.
      expect((await handleAnthropicProxy(req("/v1/organizations", "GET", token), deps)).status).toBe(403);
      expect((await handleAnthropicProxy(req("/v1/models/claude-opus-4-8", "GET", token), deps)).status).toBe(403);
      // Wrong method on an allowed path.
      expect((await handleAnthropicProxy(req("/v1/messages", "GET", token), deps)).status).toBe(403);
      expect((await handleAnthropicProxy(req("/v1/models", "POST", token, "{}"), deps)).status).toBe(403);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(token);
    }
  });
});

describe("H2 anthropic broker audience isolation (cross-broker replay)", () => {
  test("an audience-less general token is now rejected at the anthropic broker", async () => {
    let upstreamCalls = 0;
    const generalToken = issueSandboxToken("sbx-general"); // no audience
    try {
      const res = await handleAnthropicProxy(req("/v1/messages", "POST", generalToken, "{}"), {
        upstreamFetch: async () => {
          upstreamCalls++;
          return new Response("{}", { status: 200 });
        },
        getApiKey: () => "sk-ant-real",
      });
      expect(res.status).toBe(401);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(generalToken);
    }
  });

  test("an llm.anthropic token cannot be replayed at the openrouter LLM broker", async () => {
    let upstreamCalls = 0;
    const anthropicToken = scopedToken("sbx-replay");
    try {
      const res = await handleOpenRouterLlmProxy(
        new Request("https://worker.example.com/proxy/llm-openrouter/api/v1/chat/completions", {
          method: "POST",
          headers: { Authorization: `Bearer ${anthropicToken}`, "Content-Type": "application/json" },
          body: "{}",
        }),
        {
          upstreamFetch: async () => {
            upstreamCalls++;
            return new Response("{}", { status: 200 });
          },
          getApiKey: () => "or-real",
        },
      );
      expect(res.status).toBe(401);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(anthropicToken);
    }
  });

  test("an llm.openrouter token cannot be replayed at the anthropic broker", async () => {
    let upstreamCalls = 0;
    const openrouterToken = issueSandboxToken("sbx-or", "", RUNTIME_TOKEN_AUDIENCE_LLM_OPENROUTER);
    try {
      const res = await handleAnthropicProxy(req("/v1/messages", "POST", openrouterToken, "{}"), {
        upstreamFetch: async () => {
          upstreamCalls++;
          return new Response("{}", { status: 200 });
        },
        getApiKey: () => "sk-ant-real",
      });
      expect(res.status).toBe(401);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(openrouterToken);
    }
  });
});

describe("H3 anthropic proxy request body hardening", () => {
  test("forwards every model for the upstream Anthropic API to decide", async () => {
    const token = scopedToken("sbx-modelpin");
    let upstreamCalls = 0;
    const deps = {
      upstreamFetch: async () => {
        upstreamCalls++;
        return new Response("{}", { status: 200 });
      },
      getApiKey: () => "sk-ant-real",
    };
    try {
      const ok = await handleAnthropicProxy(
        req("/v1/messages", "POST", token, JSON.stringify({ model: MODEL, messages: [] })),
        deps,
      );
      expect(ok.status).toBe(200);
      expect(upstreamCalls).toBe(1);

      const other = await handleAnthropicProxy(
        req("/v1/messages", "POST", token, JSON.stringify({ model: "claude-opus-4-8", messages: [] })),
        deps,
      );
      expect(other.status).toBe(200);
      expect(upstreamCalls).toBe(2);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("a body over the size cap is rejected 413 before any upstream call", async () => {
    const token = scopedToken("sbx-toobig");
    let upstreamCalls = 0;
    try {
      const big = JSON.stringify({ model: MODEL, blob: "x".repeat(1000) });
      const res = await handleAnthropicProxy(req("/v1/messages", "POST", token, big), {
        upstreamFetch: async () => {
          upstreamCalls++;
          return new Response("{}", { status: 200 });
        },
        getApiKey: () => "sk-ant-real",
        anthropicMaxRequestBytes: 200,
      });
      expect(res.status).toBe(413);
      expect(upstreamCalls).toBe(0);
    } finally {
      await revokeSandboxToken(token);
    }
  });

  test("rt_ classic runtime traffic is exempt from the thin-only size cap", async () => {
    let upstreamCalls = 0;
    let forwardedBody = "";
    const big = JSON.stringify({ model: "claude-opus-4-8", blob: "x".repeat(1000) });
    const res = await handleAnthropicProxy(rtReq(big), {
      upstreamFetch: async (r: Request) => {
        upstreamCalls++;
        forwardedBody = await r.text();
        return new Response("{}", { status: 200 });
      },
      getApiKey: () => "sk-ant-real",
      verifyRuntimeToken: verifyRtOk,
      anthropicMaxRequestBytes: 200,
    });
    expect(res.status).toBe(200);
    expect(upstreamCalls).toBe(1);
    expect(forwardedBody).toBe(big); // streamed through byte-for-byte
  });

  test("with no size cap configured the buffered body forwards unchanged", async () => {
    const token = scopedToken("sbx-nopolicy");
    let forwardedBody = "";
    try {
      const body = JSON.stringify({ model: "any-model", messages: [{ role: "user", content: "hi" }] });
      const res = await handleAnthropicProxy(req("/v1/messages", "POST", token, body), {
        upstreamFetch: async (r: Request) => {
          forwardedBody = await r.text();
          return new Response("{}", { status: 200 });
        },
        getApiKey: () => "sk-ant-real",
      });
      expect(res.status).toBe(200);
      expect(forwardedBody).toBe(body);
    } finally {
      await revokeSandboxToken(token);
    }
  });
});
