// worker-engine/src/sandbox/__tests__/proxy-tokens.test.ts
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Redis } from "ioredis";
import {
  configureSandboxTokenDenylist,
  isSandboxTokenIssuerActive,
  isSandboxTokenRevoked,
  issueSandboxToken,
  revokeSandboxToken,
  revokeSandboxTokenAndWait,
  revokeSandboxTokensForRunScopes,
  SANDBOX_TOKEN_AUDIENCE_BROWSER,
  sandboxTokenIssuer,
  validateAndConsumeSandboxToken,
  validateSandboxTokenWithScope,
} from "../proxy/tokens.ts";
import { PROJECT_VM_SESSION_CEILING_MS } from "../timeout-deadline.ts";

describe("sandbox proxy tokens (stateless HMAC)", () => {
  test("issued token validates, then invalidates on revoke", async () => {
    const token = issueSandboxToken("sandbox-abc");
    expect(validateAndConsumeSandboxToken(token)).toBe("sandbox-abc");
    // Same token is reusable across many requests in one turn (not consumed).
    expect(validateAndConsumeSandboxToken(token)).toBe("sandbox-abc");
    revokeSandboxToken(token);
    expect(validateAndConsumeSandboxToken(token)).toBe(null);
  });

  test("signs + round-trips a host-bound run scope; unscoped tokens read scope ''", () => {
    const scoped = issueSandboxToken("chat-x", "11111111-2222-4333-8444-555555555555");
    expect(validateSandboxTokenWithScope(scoped)).toEqual({
      sandboxName: "chat-x",
      runScope: "11111111-2222-4333-8444-555555555555",
      recoveryGeneration: 0,
    });
    // A different scope in an otherwise-identical name yields a different signature.
    const unscoped = issueSandboxToken("chat-x");
    expect(validateSandboxTokenWithScope(unscoped)?.runScope).toBe("");
    // The scope is signed: tampering the scope segment fails validation.
    const tampered = scoped.replace(/\.[^.]+$/, "x"); // mangle the trailing signature
    expect(validateSandboxTokenWithScope(tampered)).toBe(null);
  });

  test("audience-scoped tokens authenticate only their exact broker audience", () => {
    const llm = issueSandboxToken("chat-openrouter", "session-1", "llm.openrouter");
    expect(validateSandboxTokenWithScope(llm, "llm.openrouter")).toEqual({
      sandboxName: "chat-openrouter",
      runScope: "session-1",
      recoveryGeneration: 0,
      audience: "llm.openrouter",
    });
    expect(validateSandboxTokenWithScope(llm, "openrouter.image")).toBeNull();
    expect(validateSandboxTokenWithScope(llm)).toBeNull();

    const general = issueSandboxToken("chat-openrouter", "session-1");
    expect(validateSandboxTokenWithScope(general, "llm.openrouter")).toBeNull();
  });

  test("supports the sandbox-only Browser audience without widening runtime-token audiences", () => {
    expect(SANDBOX_TOKEN_AUDIENCE_BROWSER).toBe("browser.browse");
    const browser = issueSandboxToken("chat-browser", "session-browser", SANDBOX_TOKEN_AUDIENCE_BROWSER);

    expect(validateSandboxTokenWithScope(browser, SANDBOX_TOKEN_AUDIENCE_BROWSER)).toEqual({
      sandboxName: "chat-browser",
      runScope: "session-browser",
      recoveryGeneration: 0,
      audience: "browser.browse",
    });
    expect(validateAndConsumeSandboxToken(browser)).toBeNull();
    expect(validateSandboxTokenWithScope(browser)).toBeNull();
    expect(validateSandboxTokenWithScope(browser, "llm.openrouter")).toBeNull();
  });

  test("signs the sole recovery generation into every scoped token", () => {
    const token = issueSandboxToken("chat-recovered", "session-1", "llm.openrouter", "turn-1", 1, "owner-2");
    expect(validateSandboxTokenWithScope(token, "llm.openrouter")).toMatchObject({
      sandboxName: "chat-recovered",
      runScope: "session-1",
      turnScope: "turn-1",
      recoveryGeneration: 1,
      recoveryOwner: "owner-2",
    });
  });

  test("round-trips sandbox names with non-ascii / dashes", () => {
    const token = issueSandboxToken("chat-90886ce9-7976-40d0-8cb6-74de0dfcaa57");
    expect(validateAndConsumeSandboxToken(token)).toBe("chat-90886ce9-7976-40d0-8cb6-74de0dfcaa57");
  });

  test("unknown / malformed token returns null", () => {
    expect(validateAndConsumeSandboxToken("garbage")).toBe(null);
    expect(validateAndConsumeSandboxToken("sbx_only-one-part")).toBe(null);
    expect(validateAndConsumeSandboxToken("")).toBe(null);
  });

  test("a token with a tampered signature is rejected", () => {
    const token = issueSandboxToken("sandbox-xyz");
    const tampered = `${token.slice(0, -2)}xx`;
    expect(validateAndConsumeSandboxToken(tampered)).toBe(null);
  });

  test("a token with a forged (re-encoded) name but stale signature is rejected", () => {
    const token = issueSandboxToken("victim");
    // Swap the name segment to another sandbox while keeping the original HMAC.
    const body = token.slice("sbx_".length);
    const firstDot = body.indexOf(".");
    const forgedName = Buffer.from("attacker").toString("base64url");
    const forged = `sbx_${forgedName}${body.slice(firstDot)}`;
    expect(validateAndConsumeSandboxToken(forged)).toBe(null);
  });
});

describe("cross-worker token denylist (Redis)", () => {
  afterEach(() => configureSandboxTokenDenylist(null));

  function fakeRedis(): { redis: Redis; store: Set<string> } {
    const store = new Set<string>();
    const values = new Map<string, string>();
    const redis = {
      set: async (key: string, value: string) => {
        store.add(key);
        values.set(key, value);
        return "OK";
      },
      exists: async (key: string) => (store.has(key) ? 1 : 0),
      get: async (key: string) => values.get(key) ?? null,
    } as unknown as Redis;
    return { redis, store };
  }

  test("no Redis configured → the cross-worker check is always false (fail open)", async () => {
    const token = issueSandboxToken("chat-x");
    revokeSandboxToken(token);
    expect(await isSandboxTokenRevoked(token)).toBe(false);
  });

  test("revoke mirrors to Redis so ANOTHER worker sees the revocation", async () => {
    const { redis } = fakeRedis();
    configureSandboxTokenDenylist(redis);
    const token = issueSandboxToken("chat-y");
    revokeSandboxToken(token);
    await new Promise((resolve) => setTimeout(resolve, 0)); // flush the fire-and-forget SET
    expect(await isSandboxTokenRevoked(token)).toBe(true);
    // A never-revoked token is not flagged.
    expect(await isSandboxTokenRevoked(issueSandboxToken("chat-z"))).toBe(false);
  });

  test("a run-scope revocation reaches another worker and spares later tokens of that scope", async () => {
    const { redis } = fakeRedis();
    configureSandboxTokenDenylist(redis);
    const scope = "30000000-0000-4000-8000-0000000000d1";
    const before = issueSandboxToken("chat-scope", scope);
    await revokeSandboxTokensForRunScopes([scope]);
    // isSandboxTokenRevoked reads only Redis: this is what another worker sees.
    expect(await isSandboxTokenRevoked(before)).toBe(true);
    setSystemTime(new Date(Date.now() + 5));
    try {
      const after = issueSandboxToken("chat-scope", scope);
      expect(await isSandboxTokenRevoked(after)).toBe(false);
      expect(validateSandboxTokenWithScope(after)?.runScope).toBe(scope);
    } finally {
      setSystemTime();
    }
    expect(await isSandboxTokenRevoked(issueSandboxToken("chat-scope", "other-scope"))).toBe(false);
  });

  test("fails OPEN when Redis EXISTS throws (a blip can't lock out traffic)", async () => {
    const redis = {
      set: async () => "OK",
      exists: async () => {
        throw new Error("redis down");
      },
    } as unknown as Redis;
    configureSandboxTokenDenylist(redis);
    expect(await isSandboxTokenRevoked(issueSandboxToken("chat-q"))).toBe(false);
  });

  test("strict Cursor revocation exposes a cross-worker Redis write failure", async () => {
    const redis = {
      set: async () => {
        throw new Error("redis write failed");
      },
    } as unknown as Redis;
    configureSandboxTokenDenylist(redis);
    await expect(revokeSandboxTokenAndWait(issueSandboxToken("chat-strict"))).rejects.toThrow("redis write failed");
  });
});

/**
 * Expiry is the one fail-closed clause of the sandbox token contract that had
 * no test: revocation, wrong audience, wrong scope, and tampering were all
 * covered, but nothing ever advanced a clock past `TOKEN_TTL_MS`. A token that
 * outlives its embedded expiry would keep a paid broker (imagegen included)
 * reachable from a sandbox long after its turn ended.
 */
describe("sandbox proxy token expiry", () => {
  afterEach(() => setSystemTime());

  test("a token lives for the session ceiling, so a long turn never outlives its broker credential", () => {
    setSystemTime(new Date(1_000_000));
    expect(sandboxTokenIssuer(issueSandboxToken("chat-ttl"))?.expiresAt).toBe(
      1_000_000 + PROJECT_VM_SESSION_CEILING_MS,
    );
  });

  test("every validator refuses a token once its embedded expiry has passed", () => {
    const general = issueSandboxToken("chat-expiry");
    const scoped = issueSandboxToken("chat-expiry", "session-expiry");
    const image = issueSandboxToken("chat-expiry", "session-expiry", "openrouter.image");

    // Valid right up to the embedded expiry, then refused one millisecond later.
    // The cutoff has to clear the LAST token's expiry, not the first one's: each
    // token embeds `issued + TTL`, and `verifyAndParse` refuses only on
    // `expiry < now`, so a token is still valid at exactly its expiry. When the
    // clock ticks between these three issues — routine on a loaded runner — a
    // cutoff derived from `general` alone lands exactly on `image`'s expiry and
    // leaves it valid.
    const expiresAt = Math.max(
      ...[general, scoped, image].map((token) => sandboxTokenIssuer(token)?.expiresAt ?? Number.NaN),
    );
    expect(typeof sandboxTokenIssuer(general)?.expiresAt).toBe("number");
    expect(Number.isFinite(expiresAt)).toBe(true);
    expect(validateAndConsumeSandboxToken(general)).toBe("chat-expiry");
    expect(validateSandboxTokenWithScope(image, "openrouter.image")?.runScope).toBe("session-expiry");

    setSystemTime(new Date(expiresAt + 1));

    expect(validateAndConsumeSandboxToken(general)).toBeNull();
    expect(validateSandboxTokenWithScope(scoped)).toBeNull();
    expect(validateSandboxTokenWithScope(image, "openrouter.image")).toBeNull();
  });

  test("an expired issuer is not live, so a stored JWT cannot outlive its sbx_ credential", async () => {
    const token = issueSandboxToken("chat-issuer-expiry", "session-expiry", "openrouter.image");
    const issuer = sandboxTokenIssuer(token);
    if (!issuer) throw new Error("expected an issuer identity for a freshly issued token");

    expect(await isSandboxTokenIssuerActive(issuer)).toBe(true);

    setSystemTime(new Date(issuer.expiresAt + 1));

    expect(await isSandboxTokenIssuerActive(issuer)).toBe(false);
  });

  test("a token issued before a clock rewind is still bounded by its own expiry", () => {
    const token = issueSandboxToken("chat-rewind");
    const issuer = sandboxTokenIssuer(token);
    if (!issuer) throw new Error("expected an issuer identity for a freshly issued token");

    // Reissuing after the clock moves past the original expiry must produce a
    // fresh window; the old credential stays dead.
    setSystemTime(new Date(issuer.expiresAt + 1));
    expect(validateAndConsumeSandboxToken(token)).toBeNull();
    expect(validateAndConsumeSandboxToken(issueSandboxToken("chat-rewind"))).toBe("chat-rewind");
  });
});
