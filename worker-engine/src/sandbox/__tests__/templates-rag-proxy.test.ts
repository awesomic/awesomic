// worker-engine/src/sandbox/__tests__/templates-rag-proxy.test.ts
import { describe, expect, test } from "bun:test";
import type { TemplatesRagOutcome, TemplatesRagParams } from "@/rag/search-templates-rag.ts";
import { runtimeProxySessionHeaders } from "@/runtime/runtime-wire.ts";
import { handleTemplatesRagProxy, parseTemplatesRagBody } from "../proxy/templates-rag.ts";
import { issueSandboxToken, revokeSandboxToken } from "../proxy/tokens.ts";

const RUN_ID = "11111111-2222-4333-8444-555555555555";
const okSearch = async (): Promise<TemplatesRagOutcome> => ({ payload: { query: "q", results: [] }, isError: false });

/** Token bound to a host-trusted run scope (what the orchestrator issues per turn). */
const scopedToken = (name = "sandbox-tpl") => issueSandboxToken(name, RUN_ID);

function reqWith(token: string | null, body: unknown): Request {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...runtimeProxySessionHeaders(RUN_ID),
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Request("https://worker.example.com/proxy/templates-rag", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const validBody = { query: "saas pricing page", phase: "ui_design" };

describe("parseTemplatesRagBody", () => {
  test("accepts a valid body and clamps k to the cap", () => {
    expect(parseTemplatesRagBody({ ...validBody, k: 999 })?.k).toBe(5);
    expect(parseTemplatesRagBody({ ...validBody, k: 2 })?.k).toBe(2);
  });
  test("does NOT read run_id or role from the body (host-trusted only)", () => {
    const parsed = parseTemplatesRagBody({ ...validBody, run_id: "x", role: "orchestrator" }) as unknown as Record<
      string,
      unknown
    > | null;
    expect(parsed).not.toBeNull();
    expect(parsed).not.toHaveProperty("runId");
    expect(parsed).not.toHaveProperty("role");
  });
  test("rejects empty / oversized query and non-object bodies", () => {
    expect(parseTemplatesRagBody({ ...validBody, query: "" })).toBeNull();
    expect(parseTemplatesRagBody({ ...validBody, query: "x".repeat(2001) })).toBeNull();
    expect(parseTemplatesRagBody("not an object")).toBeNull();
  });
  test("caps phase length and clamps an out-of-range min_similarity to undefined", () => {
    expect(parseTemplatesRagBody({ ...validBody, phase: "p".repeat(200) })?.phase.length).toBe(64);
    expect(parseTemplatesRagBody({ ...validBody, min_similarity: 5 })?.minSimilarity).toBeUndefined();
    expect(parseTemplatesRagBody({ ...validBody, min_similarity: 0.9 })?.minSimilarity).toBe(0.9);
  });
  test("drops non-string kinds and clamps the list", () => {
    expect(parseTemplatesRagBody({ ...validBody, kinds: ["landing", 5, "pricing"] })?.kinds).toEqual([
      "landing",
      "pricing",
    ]);
  });
});

describe("handleTemplatesRagProxy", () => {
  test("rejects without a bearer token", async () => {
    const res = await handleTemplatesRagProxy(reqWith(null, validBody), { search: okSearch });
    expect(res.status).toBe(401);
  });

  test("rejects an unknown token", async () => {
    const res = await handleTemplatesRagProxy(reqWith("garbage", validBody), { search: okSearch });
    expect(res.status).toBe(401);
  });

  test("rejects a valid but UNSCOPED token (LLM-only) with 403", async () => {
    const token = issueSandboxToken("sandbox-tpl"); // no run scope
    try {
      const res = await handleTemplatesRagProxy(reqWith(token, validBody), { search: okSearch });
      expect(res.status).toBe(403);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("rejects an invalid body with 400 (token valid + scoped)", async () => {
    const token = scopedToken();
    try {
      const res = await handleTemplatesRagProxy(reqWith(token, { phase: "x" }), { search: okSearch }); // no query
      expect(res.status).toBe(400);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("429 with Retry-After when the per-sandbox limiter denies (search never runs)", async () => {
    const token = scopedToken();
    try {
      let searchRuns = 0;
      const res = await handleTemplatesRagProxy(reqWith(token, validBody), {
        search: async () => {
          searchRuns++;
          return { payload: {}, isError: false };
        },
        rateLimiter: { check: () => ({ allowed: false, retryAfterMs: 7_000 }) },
      });
      expect(res.status).toBe(429);
      expect(res.headers.get("Retry-After")).toBe("7");
      expect(searchRuns).toBe(0);
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("the rate-limit key (run_id, role) is HOST-TRUSTED — body run_id/role are ignored", async () => {
    const token = scopedToken();
    try {
      let seen: TemplatesRagParams | null = null;
      const res = await handleTemplatesRagProxy(
        // A compromised sandbox tries to spoof a different run + an unlimited role.
        reqWith(token, { ...validBody, k: 99, run_id: "99999999-9999-4999-8999-999999999999", role: "orchestrator" }),
        {
          search: async (params) => {
            seen = params;
            return { payload: { query: params.query, results: [{ source_id: "tpl-1" }] }, isError: false };
          },
        },
      );
      expect(res.status).toBe(200);
      expect((await res.json()).results.length).toBe(1);
      expect(seen!.runId).toBe(RUN_ID); // from the token, NOT the spoofed body
      expect(seen!.role).toBe("agent"); // forced, NOT the spoofed "orchestrator"
      expect(seen!.k).toBe(5); // clamped
    } finally {
      revokeSandboxToken(token);
    }
  });

  test("an unexpected search throw becomes a structured 500, not an uncaught exception", async () => {
    const token = scopedToken();
    try {
      const res = await handleTemplatesRagProxy(reqWith(token, validBody), {
        search: async () => {
          throw new Error("db exploded");
        },
      });
      expect(res.status).toBe(500);
      expect((await res.json()).error).toBe("search_failed");
    } finally {
      revokeSandboxToken(token);
    }
  });
});

describe("rt_ runtime tokens (DO servers)", () => {
  const SERVER_ID = "22222222-3333-4444-8555-666666666666";

  test("session-scoped rt_ token verifies with the templates.rag audience; run_id = token session", async () => {
    let seen: TemplatesRagParams | null = null;
    let seenAudience = "";
    let seenSessionId = "";
    const res = await handleTemplatesRagProxy(reqWith("rt_do", validBody), {
      search: async (params) => {
        seen = params;
        return okSearch();
      },
      verifyRuntimeToken: async (input) => {
        seenAudience = input.audience;
        seenSessionId = input.sessionId;
        return { ok: true, tokenId: "t1", serverId: SERVER_ID, teamId: "team", projectId: null, sessionId: RUN_ID };
      },
    });
    expect(res.status).toBe(200);
    expect(seenAudience).toBe("templates.rag");
    expect(seenSessionId).toBe(RUN_ID);
    expect(seen!.runId).toBe(RUN_ID);
    expect(seen!.role).toBe("agent");
  });

  test("missing independent session header is 401 before verification", async () => {
    let verifierCalled = false;
    const res = await handleTemplatesRagProxy(
      new Request("https://worker.example.com/proxy/templates-rag", {
        method: "POST",
        headers: { Authorization: "Bearer rt_do", "Content-Type": "application/json" },
        body: JSON.stringify(validBody),
      }),
      {
        search: okSearch,
        verifyRuntimeToken: async () => {
          verifierCalled = true;
          return { ok: false, reason: "scope_mismatch" };
        },
      },
    );
    expect(res.status).toBe(401);
    expect(verifierCalled).toBe(false);
  });

  test("rt_ token WITHOUT a session scope is 403 (never reaches the ::uuid cast)", async () => {
    const res = await handleTemplatesRagProxy(reqWith("rt_no_session", validBody), {
      search: okSearch,
      verifyRuntimeToken: async () => ({
        ok: true,
        tokenId: "t1",
        serverId: SERVER_ID,
        teamId: "team",
        projectId: null,
        sessionId: null,
      }),
    });
    expect(res.status).toBe(403);
  });

  test("rejected rt_ token is 401; no verifier wired is also 401 (fail closed)", async () => {
    const rejected = await handleTemplatesRagProxy(reqWith("rt_bad", validBody), {
      search: okSearch,
      verifyRuntimeToken: async () => ({ ok: false, reason: "revoked" }),
    });
    expect(rejected.status).toBe(401);
    const orphan = await handleTemplatesRagProxy(reqWith("rt_orphan", validBody), { search: okSearch });
    expect(orphan.status).toBe(401);
  });
});
