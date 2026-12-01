import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  fetchGenerationCostUsd,
  GENERATION_STATS_PATH,
  type GenerationCostConfig,
  parseGenerationStats,
  realCostUsd,
  resolveGenerationCostUsd,
} from "../openrouter-generation-cost.ts";

const CONFIG: GenerationCostConfig = {
  apiKey: "test-key-123",
  baseUrl: "https://openrouter.ai/api/v1",
  maxAttempts: 3,
  retryDelayMs: 1,
  timeoutMs: 1_000,
};

let originalFetch: typeof globalThis.fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

// --- wire contract --------------------------------------------------------

test("GENERATION_STATS_PATH pins the OpenRouter stats endpoint segment", () => {
  expect(GENERATION_STATS_PATH).toBe("generation");
});

// --- parseGenerationStats -------------------------------------------------

test("parseGenerationStats reads total_cost, upstream, is_byok", () => {
  expect(
    parseGenerationStats({ data: { total_cost: 0.0015, upstream_inference_cost: 0.0012, is_byok: false } }),
  ).toEqual({ totalCostUsd: 0.0015, upstreamInferenceCostUsd: 0.0012, isByok: false });
});

test("parseGenerationStats defaults upstream to 0 and is_byok to false", () => {
  expect(parseGenerationStats({ data: { total_cost: 0.04 } })).toEqual({
    totalCostUsd: 0.04,
    upstreamInferenceCostUsd: 0,
    isByok: false,
  });
});

test("parseGenerationStats returns null without a numeric total_cost", () => {
  expect(parseGenerationStats({ data: { is_byok: false } })).toBeNull();
  expect(parseGenerationStats({ data: { total_cost: "0.01" } })).toBeNull();
  expect(parseGenerationStats({})).toBeNull();
  expect(parseGenerationStats(null)).toBeNull();
});

// --- realCostUsd (the BYOK double-count guard) ----------------------------

test("realCostUsd trusts total_cost for non-BYOK (does NOT add upstream)", () => {
  // OpenRouter's own example: total_cost already includes the upstream charge.
  expect(realCostUsd({ totalCostUsd: 0.0015, upstreamInferenceCostUsd: 0.0012, isByok: false })).toBe(0.0015);
});

test("realCostUsd sums OpenRouter fee + upstream for BYOK", () => {
  expect(realCostUsd({ totalCostUsd: 0.02, upstreamInferenceCostUsd: 0.5, isByok: true })).toBe(0.52);
});

// --- fetchGenerationCostUsd ----------------------------------------------

test("fetchGenerationCostUsd queries /generation?id= with bearer auth", async () => {
  let captured: { url?: string; init?: RequestInit } = {};
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    captured = { url: typeof url === "string" ? url : url.toString(), init };
    return jsonResponse({ data: { total_cost: 0.04, is_byok: false } });
  }) as unknown as typeof globalThis.fetch;

  const cost = await fetchGenerationCostUsd("gen-abc", CONFIG);

  expect(cost).toBe(0.04);
  expect(captured.url).toBe("https://openrouter.ai/api/v1/generation?id=gen-abc");
  expect(captured.init?.method).toBe("GET");
  expect((captured.init?.headers as Record<string, string>).Authorization).toBe("Bearer test-key-123");
});

test("fetchGenerationCostUsd carries both runtime session and turn authority", async () => {
  const previousSessionId = process.env.SOMIC_SESSION_ID;
  const previousTurnId = process.env.SOMIC_TURN_ID;
  process.env.SOMIC_SESSION_ID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  process.env.SOMIC_TURN_ID = "11111111-2222-4333-8444-555555555555";
  let headers: Record<string, string> = {};
  globalThis.fetch = mock(async (_url: string | URL | Request, init?: RequestInit) => {
    headers = init?.headers as Record<string, string>;
    return jsonResponse({ data: { total_cost: 0.04, is_byok: false } });
  }) as unknown as typeof globalThis.fetch;

  try {
    await expect(fetchGenerationCostUsd("gen-runtime", CONFIG)).resolves.toBe(0.04);
    expect(headers).toMatchObject({
      "x-somic-runtime-session-id": process.env.SOMIC_SESSION_ID,
      "x-somic-runtime-turn-id": process.env.SOMIC_TURN_ID,
    });
  } finally {
    if (previousSessionId === undefined) delete process.env.SOMIC_SESSION_ID;
    else process.env.SOMIC_SESSION_ID = previousSessionId;
    if (previousTurnId === undefined) delete process.env.SOMIC_TURN_ID;
    else process.env.SOMIC_TURN_ID = previousTurnId;
  }
});

test("fetchGenerationCostUsd returns total_cost only for non-BYOK", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({ data: { total_cost: 0.0015, upstream_inference_cost: 0.0012, is_byok: false } }),
  ) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBe(0.0015);
});

test("fetchGenerationCostUsd sums upstream for BYOK", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({ data: { total_cost: 0.02, upstream_inference_cost: 0.8, is_byok: true } }),
  ) as unknown as typeof globalThis.fetch;

  // Raw float sum; downstream rounding (roundCost / cost-tracker) tidies it.
  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBeCloseTo(0.82, 10);
});

test("fetchGenerationCostUsd retries past 404 propagation lag", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls++;
    if (calls === 1) return new Response("not found", { status: 404 });
    return jsonResponse({ data: { total_cost: 0.039, is_byok: false } });
  }) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBe(0.039);
  expect(calls).toBe(2);
});

test("fetchGenerationCostUsd returns undefined after exhausting 404 retries", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls++;
    return new Response("not found", { status: 404 });
  }) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBeUndefined();
  expect(calls).toBe(3);
});

test("fetchGenerationCostUsd treats non-404 errors as terminal", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls++;
    return new Response("server error", { status: 500 });
  }) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBeUndefined();
  expect(calls).toBe(1);
});

test("fetchGenerationCostUsd returns undefined on malformed payload", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({ data: { no_cost_here: true } }),
  ) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBeUndefined();
});

test("fetchGenerationCostUsd skips the request for an empty id", async () => {
  const f = mock(async () => jsonResponse({ data: { total_cost: 1 } }));
  globalThis.fetch = f as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("", CONFIG)).toBeUndefined();
  expect(f).not.toHaveBeenCalled();
});

// --- resolveGenerationCostUsd (shared image/video contract) ---------------

test("resolveGenerationCostUsd trusts a finite non-BYOK inline cost without a lookup", async () => {
  const f = mock(async () => jsonResponse({ data: { total_cost: 99 } }));
  globalThis.fetch = f as unknown as typeof globalThis.fetch;

  expect(await resolveGenerationCostUsd({ reported: 0.039, isByok: false, generationId: "gen-1" }, CONFIG)).toBe(0.039);
  expect(f).not.toHaveBeenCalled();
});

test("resolveGenerationCostUsd looks up cost when the inline value is absent", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({ data: { total_cost: 0.05, is_byok: false } }),
  ) as unknown as typeof globalThis.fetch;

  expect(await resolveGenerationCostUsd({ reported: undefined, isByok: false, generationId: "gen-1" }, CONFIG)).toBe(
    0.05,
  );
});

test("resolveGenerationCostUsd re-derives BYOK cost even when an inline surcharge is present", async () => {
  globalThis.fetch = mock(async () =>
    jsonResponse({ data: { total_cost: 0.02, upstream_inference_cost: 0.8, is_byok: true } }),
  ) as unknown as typeof globalThis.fetch;

  // Inline surcharge 0.05 must be ignored in favour of the authoritative sum.
  expect(await resolveGenerationCostUsd({ reported: 0.05, isByok: true, generationId: "gen-1" }, CONFIG)).toBeCloseTo(
    0.82,
    10,
  );
});

test("resolveGenerationCostUsd drops to undefined (not the surcharge) when a BYOK lookup fails", async () => {
  globalThis.fetch = mock(async () => new Response("err", { status: 500 })) as unknown as typeof globalThis.fetch;

  // BYOK inline is the surcharge only; on lookup failure prefer the flagged
  // worker-side fallback over silently recording an understatement.
  expect(
    await resolveGenerationCostUsd({ reported: 0.05, isByok: true, generationId: "gen-1" }, CONFIG),
  ).toBeUndefined();
});

test("resolveGenerationCostUsd returns undefined for a non-BYOK miss when the lookup also fails", async () => {
  globalThis.fetch = mock(async () => new Response("err", { status: 500 })) as unknown as typeof globalThis.fetch;

  expect(
    await resolveGenerationCostUsd({ reported: undefined, isByok: false, generationId: "gen-1" }, CONFIG),
  ).toBeUndefined();
});

test("resolveGenerationCostUsd cannot trust a BYOK surcharge with no generation id", async () => {
  const f = mock(async () => jsonResponse({ data: { total_cost: 1 } }));
  globalThis.fetch = f as unknown as typeof globalThis.fetch;

  expect(
    await resolveGenerationCostUsd({ reported: 0.05, isByok: true, generationId: undefined }, CONFIG),
  ).toBeUndefined();
  expect(f).not.toHaveBeenCalled();
});

test("fetchGenerationCostUsd retries a 200 HTML page like a network failure", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls += 1;
    if (calls === 1)
      return new Response("<!DOCTYPE html><html><head><title>Sign in</title></head></html>", {
        status: 200,
        headers: { "Content-Type": "text/html" },
      });
    return jsonResponse({ data: { total_cost: 0.04, upstream_inference_cost: 0, is_byok: false } });
  }) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBeCloseTo(0.04, 10);
  expect(calls).toBe(2);
});

test("fetchGenerationCostUsd gives up after the retry budget when every reply is an HTML page", async () => {
  let calls = 0;
  globalThis.fetch = mock(async () => {
    calls += 1;
    return new Response("<!DOCTYPE html><html><head><title>Sign in</title></head></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
  }) as unknown as typeof globalThis.fetch;

  expect(await fetchGenerationCostUsd("gen-1", CONFIG)).toBeUndefined();
  expect(calls).toBe(CONFIG.maxAttempts ?? 0);
});
