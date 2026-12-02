import { describe, expect, test } from "bun:test";
import {
  isWellFormedProviderKey,
  PROVIDER_KEY_CHECK_TIMEOUT_MS,
  PROVIDER_KEY_CHECK_URL,
  PROVIDER_KEY_MAX_LENGTH,
  type ProviderKeyFetch,
  validateProviderKey,
} from "../provider-key-validation.ts";

const KEYS = {
  anthropic: "sk-ant-api03-fake-for-tests",
  openai: "sk-proj-fake-for-tests",
  openrouter: "sk-or-v1-fake-for-tests",
} as const;

function fakeFetch(answer: Response | Error) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: ProviderKeyFetch = async (url, init) => {
    calls.push({ url, init });
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return { fetch, calls };
}

describe("provider key format", () => {
  test.each([
    ["anthropic", KEYS.anthropic, true],
    ["openai", KEYS.openai, true],
    ["openrouter", KEYS.openrouter, true],
    ["anthropic", "", false],
    ["anthropic", "sk-proj-abc", false],
    ["openrouter", "sk-ant-abc", false],
    ["openai", "pk-abc", false],
    // Another provider's key carries `sk-` too, but is not an OpenAI key.
    ["openai", KEYS.anthropic, false],
    ["openai", KEYS.openrouter, false],
    ["openai", "sk-abc def", false],
    ["openai", "sk-abc\n", false],
    ["openai", `sk-${"a".repeat(PROVIDER_KEY_MAX_LENGTH - 3)}`, true],
    ["openai", `sk-${"a".repeat(PROVIDER_KEY_MAX_LENGTH - 2)}`, false],
  ] as const)("%s %p → %p", (provider, key, ok) => {
    expect(isWellFormedProviderKey(provider, key)).toBe(ok);
  });

  test("a malformed key never reaches the network", async () => {
    const { fetch, calls } = fakeFetch(new Response(null, { status: 200 }));
    expect(await validateProviderKey("anthropic", "sk-proj-abc", { fetch })).toEqual({ ok: false, reason: "format" });
    expect(calls).toHaveLength(0);
  });
});

describe("provider key check", () => {
  test("calls only each provider's fixed host, once, with its own auth header", async () => {
    expect(PROVIDER_KEY_CHECK_URL).toEqual({
      anthropic: "https://api.anthropic.com/v1/models",
      openai: "https://api.openai.com/v1/models",
      openrouter: "https://openrouter.ai/api/v1/key",
    });
    for (const provider of ["anthropic", "openai", "openrouter"] as const) {
      const { fetch, calls } = fakeFetch(new Response("{}", { status: 200 }));
      expect(await validateProviderKey(provider, KEYS[provider], { fetch })).toEqual({ ok: true });
      expect(calls).toHaveLength(1);
      const [call] = calls;
      expect(call?.url).toBe(PROVIDER_KEY_CHECK_URL[provider]);
      expect(call?.init.method).toBe("GET");
      expect(call?.init.redirect).toBe("manual");
      expect(call?.init.signal).toBeInstanceOf(AbortSignal);
      expect(call?.init.headers).toEqual(
        provider === "anthropic"
          ? { "x-api-key": KEYS.anthropic, "anthropic-version": "2023-06-01" }
          : { Authorization: `Bearer ${KEYS[provider]}` },
      );
    }
  });

  test.each([
    [200, { ok: true }],
    [204, { ok: true }],
    [401, { ok: false, reason: "invalid" }],
    [403, { ok: false, reason: "invalid" }],
    [302, { ok: false, reason: "unavailable" }],
    [429, { ok: false, reason: "unavailable" }],
    [500, { ok: false, reason: "unavailable" }],
    [503, { ok: false, reason: "unavailable" }],
  ] as const)("status %p → %p", async (status, verdict) => {
    const { fetch } = fakeFetch(new Response(status === 204 ? null : "secret body", { status }));
    expect(await validateProviderKey("openai", KEYS.openai, { fetch })).toEqual(verdict);
  });

  test("a network error is unavailable, not invalid", async () => {
    const { fetch } = fakeFetch(new TypeError("fetch failed"));
    expect(await validateProviderKey("openrouter", KEYS.openrouter, { fetch })).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  test("gives up after the timeout (10 s by default)", async () => {
    expect(PROVIDER_KEY_CHECK_TIMEOUT_MS).toBe(10_000);
    const hanging: ProviderKeyFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    expect(await validateProviderKey("anthropic", KEYS.anthropic, { fetch: hanging, timeoutMs: 5 })).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });
});
