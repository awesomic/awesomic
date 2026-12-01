import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { RuntimeTokenStore, VerifyRuntimeTokenResult } from "@/runtime/runtime-token-store.ts";
import { RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS, runtimeServerName } from "@/runtime/runtime-wire.ts";
import type { BrokerRequestIdentity } from "../broker-request-log.ts";
import { handleStudioToolsProxy } from "../studio-tools.ts";

const SESSION_ID = "11111111-1111-4111-8111-111111111111";
const TURN_ID = "22222222-2222-4222-8222-222222222222";

function request(token: string): Request {
  return new Request("https://studio.example.test/proxy/studio-tools/skills", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
}

function runtimeStore(result: VerifyRuntimeTokenResult) {
  const calls: Array<{ token: string; audience: string }> = [];
  const store: Pick<RuntimeTokenStore, "verifyBoundTurn"> = {
    async verifyBoundTurn(input) {
      calls.push(input);
      return result;
    },
  };
  return { store, calls };
}

const unusedGetOrCreate = async (): Promise<never> => {
  throw new Error("must not create a session");
};

const allowAll = { check: async () => ({ allowed: true as const, retryAfterMs: 0 }) };

describe("studio tools broker on a DigitalOcean runtime", () => {
  test("a turn-bound rt_ token reaches the session the token row names", async () => {
    const { store, calls } = runtimeStore({
      ok: true,
      tokenId: "tok-1",
      serverId: "srv-1",
      teamId: "team-1",
      projectId: null,
      sessionId: SESSION_ID,
      turnId: TURN_ID,
    });
    const looked: string[] = [];
    const identified: BrokerRequestIdentity[] = [];
    const res = await handleStudioToolsProxy(request("rt_abc"), {
      identifyRequest: (identity) => identified.push(identity),
      pool: {} as PgPool,
      store: {
        getById: async (id: string) => {
          looked.push(id);
          return null;
        },
        getOrCreate: unusedGetOrCreate,
      },
      runtimeTokenStore: store,
      rateLimiter: allowAll as never,
    });
    expect(calls).toEqual([{ token: "rt_abc", audience: RUNTIME_TOKEN_AUDIENCE_STUDIO_TOOLS }]);
    expect(looked).toEqual([SESSION_ID]);
    // The verified caller and its ids reach the request log; Studio tools name no action (the route names the server).
    expect(identified).toEqual([{ sessionId: SESSION_ID, turnId: TURN_ID, sandbox: runtimeServerName("srv-1") }]);
    // The token was accepted; the fixture simply has no such session.
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toBe("STUDIO_TOOLS_SESSION_NOT_FOUND");
  });

  test("a revoked, expired, or wrong-audience rt_ token is refused before any session lookup", async () => {
    for (const reason of ["revoked", "expired", "wrong_audience", "server_blocked"] as const) {
      const { store } = runtimeStore({ ok: false, reason });
      const res = await handleStudioToolsProxy(request("rt_abc"), {
        identifyRequest: () => {
          throw new Error("a refused token must not reach the request log");
        },
        pool: {} as PgPool,
        store: {
          getById: async () => {
            throw new Error("must not look up a session");
          },
          getOrCreate: unusedGetOrCreate,
        },
        runtimeTokenStore: store,
        rateLimiter: allowAll as never,
      });
      expect(res.status).toBe(401);
    }
  });

  test("without runtime token verification wired, rt_ tokens are refused", async () => {
    const res = await handleStudioToolsProxy(request("rt_abc"), {
      pool: {} as PgPool,
      store: { getById: async () => null, getOrCreate: unusedGetOrCreate },
      rateLimiter: allowAll as never,
    });
    expect(res.status).toBe(401);
  });
});
