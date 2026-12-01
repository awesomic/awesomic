/**
 * Tests for the authoritative model pricing table.
 * Covers id normalization (date suffixes, casing, fast variants), provider
 * detection, and rate resolution — including the bulletproof fallback that
 * guarantees an unknown model is never silently billed at $0.
 */

import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { DEFAULT_MODEL_BY_PROVIDER } from "@/agent/default-models.ts";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { AGENT_MODELS_BY_PROVIDER } from "@/agent/turn-start.ts";
import {
  ANTHROPIC_PRICING,
  GOOGLE_PRICING,
  MOONSHOTAI_PRICING,
  normalizeModelId,
  OPENAI_PRICING,
  providerForModel,
  resolveRates,
  XAI_PRICING,
  Z_AI_PRICING,
} from "../pricing-table.ts";

// Tests that pin the clock for a scheduled price change hand it back.
afterEach(() => setSystemTime());

const CURSOR_DEFAULT_MODEL = DEFAULT_MODEL_BY_PROVIDER.cursor;
const CURSOR_MODEL_IDS_ALLOWED_TO_FALL_BACK = new Set([CURSOR_DEFAULT_MODEL]);

describe("normalizeModelId", () => {
  test("lowercases and trims", () => {
    expect(normalizeModelId("  Claude-Opus-4-7  ")).toBe("claude-opus-4-7");
  });

  test("strips an 8-digit date suffix uniformly", () => {
    expect(normalizeModelId("claude-opus-4-7-20260115")).toBe("claude-opus-4-7");
    expect(normalizeModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
    expect(normalizeModelId("claude-sonnet-4-20250514")).toBe("claude-sonnet-4");
  });

  test("preserves -fast and -codex-max variants (distinct prices)", () => {
    expect(normalizeModelId("claude-opus-4-7-fast")).toBe("claude-opus-4-7-fast");
    expect(normalizeModelId("gpt-5.5-codex-max")).toBe("gpt-5.5-codex-max");
  });

  test("strips a [1m] / [200k] context-window suffix (billed at standard rate)", () => {
    expect(normalizeModelId("claude-opus-4-8[1m]")).toBe("claude-opus-4-8");
    expect(normalizeModelId("claude-sonnet-4-6[1m]")).toBe("claude-sonnet-4-6");
  });

  test.each([
    ["cursor/claude-opus-4-8-high", "claude-opus-4-8"],
    ["cursor/claude-opus-5-high", "claude-opus-5"],
    ["cursor/claude-fable-5-high", "claude-fable-5"],
    ["cursor/claude-sonnet-5-high", "claude-sonnet-5"],
    ["cursor/gpt-5.5-high", "gpt-5.5"],
    ["cursor/gpt-5.6-sol-high", "gpt-5.6-sol"],
    ["cursor/gpt-5.6-terra-high", "gpt-5.6-terra"],
    ["cursor/gpt-5.6-luna-high", "gpt-5.6-luna"],
    ["cursor/gpt-5.3-codex", "gpt-5.3-codex"],
    ["cursor/glm-5.2-high", "z-ai/glm-5.2"],
    ["cursor/kimi-k3-high", "moonshotai/kimi-k3"],
  ])("normalizes supported Cursor model %s", (cursorModel, canonicalModel) => {
    expect(normalizeModelId(cursorModel)).toBe(canonicalModel);
  });
});

describe("providerForModel", () => {
  test("detects anthropic", () => {
    expect(providerForModel("claude-opus-4-8")).toBe("anthropic");
  });
  test("detects openai for gpt/codex/o-series", () => {
    expect(providerForModel("gpt-5.5")).toBe("openai");
    expect(providerForModel("gpt-5.3-codex")).toBe("openai");
    expect(providerForModel("codex-mini-latest")).toBe("openai");
    expect(providerForModel("o3")).toBe("openai");
  });
  test("detects z-ai", () => {
    expect(providerForModel("z-ai/glm-5.2")).toBe("z-ai");
  });
  test("detects moonshotai", () => {
    expect(providerForModel("moonshotai/kimi-k3")).toBe("moonshotai");
  });
  test("detects google", () => {
    expect(providerForModel("gemini-3-pro")).toBe("google");
    expect(providerForModel("gemini-3.7-flash")).toBe("google");
  });
  test("detects xai", () => {
    expect(providerForModel("grok-4.6")).toBe("xai");
    expect(providerForModel("cursor/grok-4.7-high")).toBe("xai");
  });
  test("returns unknown for unrecognized providers", () => {
    expect(providerForModel("some-brand-new-frontier-model")).toBe("unknown");
  });
  test("detects cursor for cursor-owned ids without an underlying provider alias", () => {
    expect(providerForModel("cursor/composer-2.5")).toBe("cursor");
  });
});

describe("resolveRates — authoritative rates (verified 2026-07-13)", () => {
  test("Fable 5 is $10/$50", () => {
    const r = resolveRates("claude-fable-5");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(10);
    expect(r.rates.outputPerMTok).toBe(50);
  });

  test("Fable 5.2 is $8/$40 and uses its explicit $0.20 cache-read rate", () => {
    for (const id of ["claude-fable-5-2", "CLAUDE-FABLE-5-2-20261109", "claude-fable-5-2[1m]"]) {
      const r = resolveRates(id);
      expect(r).toMatchObject({
        matched: "exact",
        rates: { inputPerMTok: 8, outputPerMTok: 40, cachedInputPerMTok: 0.2 },
      });
    }
  });

  test("Fable 5.1 keeps $10/$50 and uses its explicit $0.25 cache-read rate", () => {
    for (const id of ["claude-fable-5-1", "CLAUDE-FABLE-5-1-20260901", "claude-fable-5-1[1m]"]) {
      const r = resolveRates(id);
      expect(r).toMatchObject({
        matched: "exact",
        rates: { inputPerMTok: 10, outputPerMTok: 50, cachedInputPerMTok: 0.25 },
      });
    }
  });

  test("Opus 4.8 is $5/$25 (not the retired $15/$75)", () => {
    const r = resolveRates("claude-opus-4-8");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(5);
    expect(r.rates.outputPerMTok).toBe(25);
  });

  test("Opus 4.7 is now $5/$25", () => {
    const r = resolveRates("claude-opus-4-7");
    expect(r.rates.inputPerMTok).toBe(5);
    expect(r.rates.outputPerMTok).toBe(25);
  });

  test("Opus 4.1 keeps the legacy $15/$75", () => {
    const r = resolveRates("claude-opus-4-1");
    expect(r.rates.inputPerMTok).toBe(15);
    expect(r.rates.outputPerMTok).toBe(75);
  });

  test("Sonnet 4.6 is $3/$15", () => {
    const r = resolveRates("claude-sonnet-4-6");
    expect(r.rates.inputPerMTok).toBe(3);
    expect(r.rates.outputPerMTok).toBe(15);
  });

  test("Opus 5.5 is $4/$20 with $0.20 cache reads", () => {
    const r = resolveRates("claude-opus-5-5");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(4);
    expect(r.rates.outputPerMTok).toBe(20);
    expect(r.rates.cachedInputPerMTok).toBe(0.2);
  });

  test("Opus 5 is $5/$25 (matches Opus 4.8)", () => {
    const r = resolveRates("claude-opus-5");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(5);
    expect(r.rates.outputPerMTok).toBe(25);
  });

  test("GLM 5.3 is $1.40/$4.40", () => {
    const r = resolveRates("z-ai/glm-5.3");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(1.4);
    expect(r.rates.outputPerMTok).toBe(4.4);
  });

  test("Sonnet 5.5 is $2/$10 and Haiku 5.5 starts at $0.10/$0.50", () => {
    for (const [model, input, output] of [
      ["claude-sonnet-5-5", 2, 10],
      ["claude-haiku-5-5", 0.1, 0.5],
    ] as const) {
      const r = resolveRates(model);
      expect(r.matched).toBe("exact");
      expect(r.rates.inputPerMTok).toBe(input);
      expect(r.rates.outputPerMTok).toBe(output);
    }
  });

  test("Sonnet 5 keeps its $2/$10 price as the standard rate", () => {
    const r = resolveRates("claude-sonnet-5");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(2);
    expect(r.rates.outputPerMTok).toBe(10);
  });

  test("Haiku 4.5 is $1/$5", () => {
    const r = resolveRates("claude-haiku-4-5-20251001");
    expect(r.rates.inputPerMTok).toBe(1);
    expect(r.rates.outputPerMTok).toBe(5);
  });

  test("gpt-5.5 is $5/$30 with $0.50 cached input", () => {
    const r = resolveRates("gpt-5.5");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(5);
    expect(r.rates.outputPerMTok).toBe(30);
    expect(r.rates.cachedInputPerMTok).toBe(0.5);
  });

  test("GPT-5.6 tiers and GPT-6 Astra use their exact base rates before any long-context multiplier", () => {
    for (const [model, input, cachedInput, output] of [
      ["gpt-6-astra", 10, 1, 50],
      ["gpt-6.1-sol", 2, 0.1, 10],
      ["gpt-6.1-terra", 1, 0.05, 5],
      ["gpt-6-luna", 0.1, 0.01, 0.5],
      ["gpt-5.6-sol", 5, 0.5, 30],
      ["gpt-5.6-terra", 2, 0.2, 12],
      ["gpt-5.6-luna", 1, 0.1, 6],
    ] as const) {
      const r = resolveRates(model);
      expect(r.matched).toBe("exact");
      expect(r.rates.inputPerMTok).toBe(input);
      expect(r.rates.cachedInputPerMTok).toBe(cachedInput);
      expect(r.rates.outputPerMTok).toBe(output);
    }
  });

  test("gpt-5.3-codex is $1.75/$14", () => {
    const r = resolveRates("gpt-5.3-codex");
    expect(r.rates.inputPerMTok).toBe(1.75);
    expect(r.rates.outputPerMTok).toBe(14);
  });

  test("gpt-5.4 is $2.50/$15 with $0.25 cached input (exact, not fallback)", () => {
    const r = resolveRates("gpt-5.4");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(2.5);
    expect(r.rates.outputPerMTok).toBe(15);
    expect(r.rates.cachedInputPerMTok).toBe(0.25);
  });

  test("GLM 5.2 is $1.20/$4.10 on OpenRouter", () => {
    const r = resolveRates("z-ai/glm-5.2");
    expect(r.provider).toBe("z-ai");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(1.2);
    expect(r.rates.outputPerMTok).toBe(4.1);
  });

  test("Kimi K3 is $3/$15 with $0.30 cached input on OpenRouter", () => {
    const r = resolveRates("moonshotai/kimi-k3");
    expect(r.provider).toBe("moonshotai");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(3);
    expect(r.rates.outputPerMTok).toBe(15);
    expect(r.rates.cachedInputPerMTok).toBe(0.3);
  });

  test("Cursor-exclusive Gemini 3.8 Flash and Grok 4.6 resolve to their published rates", () => {
    // The introductory Gemini Flash price; the 2027 step is pinned below.
    setSystemTime(new Date("2026-11-13T12:00:00Z"));
    expect(resolveRates("cursor/gemini-3.8-flash-high")).toMatchObject({
      provider: "google",
      matched: "exact",
      rates: { inputPerMTok: 0.75, outputPerMTok: 3.75 },
    });
    // Retired by Cursor; recorded turns keep their price.
    expect(resolveRates("cursor/gemini-3.7-flash-high")).toMatchObject({
      provider: "google",
      matched: "exact",
      rates: { inputPerMTok: 0.75, outputPerMTok: 3.75 },
    });
    expect(resolveRates("cursor/cursor-grok-4.6-high")).toMatchObject({
      provider: "xai",
      matched: "exact",
      rates: { inputPerMTok: 2, outputPerMTok: 6 },
    });
    expect(resolveRates("cursor/grok-4.7-high")).toMatchObject({
      provider: "xai",
      matched: "exact",
      rates: { inputPerMTok: 2, outputPerMTok: 6, cachedInputPerMTok: 0.5 },
    });
  });

  test("Cursor Composer 2.5 resolves to its published standard rate, not the most expensive Cursor fallback", () => {
    expect(resolveRates("cursor/composer-2.5")).toMatchObject({
      provider: "cursor",
      matched: "exact",
      rates: { inputPerMTok: 0.5, outputPerMTok: 2.5, cachedInputPerMTok: 0.2 },
    });
  });

  test("resolves a dated Claude id via normalization", () => {
    const r = resolveRates("claude-opus-4-8-20260201");
    expect(r.matched).toBe("exact");
    expect(r.rates.outputPerMTok).toBe(25);
  });

  test("resolves a [1m] context-window id to the base rate", () => {
    const r = resolveRates("claude-opus-4-8[1m]");
    expect(r.matched).toBe("exact");
    expect(r.rates.inputPerMTok).toBe(5);
    expect(r.rates.outputPerMTok).toBe(25);
  });
});

describe("resolveRates — scheduled price changes", () => {
  test("Gemini Flash moves to Google's 2027 price at 00:00 UTC on 2027-01-01, with no table edit", () => {
    for (const model of ["cursor/gemini-3.8-flash-high", "cursor/gemini-3.7-flash-high", "gemini-3.8-flash"]) {
      setSystemTime(new Date("2026-12-31T23:59:59Z"));
      expect(resolveRates(model)).toMatchObject({
        provider: "google",
        matched: "exact",
        rates: { inputPerMTok: 0.75, outputPerMTok: 3.75 },
      });
      setSystemTime(new Date("2027-01-01T00:00:00Z"));
      expect(resolveRates(model)).toMatchObject({
        provider: "google",
        matched: "exact",
        rates: { inputPerMTok: 1.5, outputPerMTok: 7.5 },
      });
    }
  });

  test("a model without a scheduled change keeps its row, and the Google fallback still over-estimates the new price", () => {
    setSystemTime(new Date("2027-06-01T00:00:00Z"));
    expect(resolveRates("cursor/gemini-3.1-pro").rates).toEqual({ inputPerMTok: 2.5, outputPerMTok: 10 });
    const fallback = resolveRates("gemini-9-unknown");
    expect(fallback.matched).toBe("fallback");
    expect(fallback.rates.inputPerMTok).toBeGreaterThanOrEqual(1.5);
    expect(fallback.rates.outputPerMTok).toBeGreaterThanOrEqual(7.5);
  });
});

describe("resolveRates — bulletproof fallback (never silent $0)", () => {
  test("unknown anthropic model falls back to the most expensive anthropic tier", () => {
    const r = resolveRates("claude-opus-5-0");
    expect(r.provider).toBe("anthropic");
    expect(r.matched).toBe("fallback");
    // Most expensive anthropic tier = $15/$75 (Opus 4.1).
    expect(r.rates.inputPerMTok).toBe(15);
    expect(r.rates.outputPerMTok).toBe(75);
  });

  test("unknown openai model falls back to the most expensive openai tier", () => {
    const r = resolveRates("gpt-6-codex");
    expect(r.provider).toBe("openai");
    expect(r.matched).toBe("fallback");
    // Most expensive standard OpenAI tier = GPT-6 Astra at $10/$50.
    expect(r.rates.inputPerMTok).toBe(10);
    expect(r.rates.outputPerMTok).toBe(50);
  });

  test("entirely unknown provider still yields nonzero conservative rates", () => {
    const r = resolveRates("some-brand-new-frontier-model");
    expect(r.matched).toBe("unknown");
    expect(r.rates.inputPerMTok).toBeGreaterThan(0);
    expect(r.rates.outputPerMTok).toBeGreaterThan(0);
  });

  test.each([
    ["cursor/claude-opus-4-8-high", "claude-opus-4-8", "anthropic"],
    ["cursor/claude-fable-5-high", "claude-fable-5", "anthropic"],
    ["cursor/claude-sonnet-5-high", "claude-sonnet-5", "anthropic"],
    ["cursor/gpt-5.5-high", "gpt-5.5", "openai"],
    ["cursor/gpt-5.6-sol-high", "gpt-5.6-sol", "openai"],
    ["cursor/gpt-5.3-codex", "gpt-5.3-codex", "openai"],
  ] as const)("uses canonical pricing for supported Cursor model %s", (cursorModel, canonicalModel, provider) => {
    const cursorRates = resolveRates(cursorModel);

    expect(cursorRates).toEqual(resolveRates(canonicalModel));
    expect(cursorRates.provider).toBe(provider);
    expect(cursorRates.matched).toBe("exact");
  });

  test("keeps unmapped Cursor models on the conservative fallback, named as Cursor", () => {
    const model = "cursor/claude-opus-99-high";
    const r = resolveRates(model);

    // Unchanged: no alias, no exact claim, never a silent $0.
    expect(normalizeModelId(model)).toBe(model);
    expect(r.provider).toBe("cursor");
    expect(r.matched).toBe("fallback");
    expect(r.rates.inputPerMTok).toBeGreaterThan(0);
    expect(r.rates.outputPerMTok).toBeGreaterThan(0);
    // Changed: the provider is written in the id, so reporting `unknown` was
    // the one part of this that was not true.
    expect(r.provider).toBe("cursor");
  });
});

describe("pricing parity with the canonical capability catalog", () => {
  const cursorRows = CAPABILITY_ROWS.filter((row) => row.provider === "cursor");

  /**
   * Cursor's own agent model, and the only catalog row with no underlying
   * vendor to price against. Every other Cursor row is a route TO a vendor
   * model, so it has an exact published rate and must use it.
   */
  const CURSOR_OWNED_FALLBACK_ID = "cursor/composer-2.5";

  test("the catalog declares Cursor rows for this check to be about", () => {
    expect(cursorRows.length).toBeGreaterThan(0);
  });

  test("every routed Cursor catalog row prices at its underlying vendor's exact rate", () => {
    // The catalog is the contract for what is runnable; this table is one of
    // its consumers. Asking only whether the provider is `unknown` can no
    // longer detect drift between them: this file now resolves EVERY id in
    // the `cursor/` namespace to provider "cursor", so a catalog row dropped
    // from CURSOR_CANONICAL_MODEL_IDS would quietly take CURSOR_FALLBACK and
    // still satisfy that check — the exact failure this parity gate exists to
    // catch. What actually binds the two lists is stronger: a Cursor row that
    // routes to a vendor model has that vendor's published rate, so it must
    // resolve `exact` against a named vendor. Only Cursor's own model may
    // fall back.
    const drifted = cursorRows
      .filter((row) => row.id !== CURSOR_OWNED_FALLBACK_ID)
      .map((row) => ({ id: row.id, resolved: resolveRates(row.id) }))
      .filter(({ resolved }) => resolved.matched !== "exact" || resolved.provider === "cursor")
      .map(({ id, resolved }) => `${id} -> ${resolved.provider}/${resolved.matched}`);

    expect(drifted).toEqual([]);
  });

  test("Cursor's own model is the only catalog row on the Cursor fallback", () => {
    // The other direction of the same contract: the fallback is a licence for
    // exactly one id. If a second row ever lands on it, either a new
    // Cursor-owned model needs its own documented rate decision or an alias
    // was lost — both are drift, and neither should pass silently.
    const onCursorFallback = cursorRows.map((row) => row.id).filter((id) => resolveRates(id).provider === "cursor");

    expect(onCursorFallback).toEqual([CURSOR_OWNED_FALLBACK_ID]);
  });

  test("a Cursor id with no published rate estimates within Cursor's own routable ceiling", () => {
    // A Cursor model nobody has priced yet must stay flagged as a fallback and be
    // bounded by the priciest model Cursor demonstrably routes to, not by the whole
    // cross-vendor table.
    const unpriced = resolveRates("cursor/some-future-model");
    const crossVendorCeiling = resolveRates("some-brand-new-frontier-model");

    expect(unpriced.provider).toBe("cursor");
    expect(unpriced.matched).toBe("fallback");
    expect(unpriced.rates.inputPerMTok).toBeGreaterThan(0);
    expect(unpriced.rates.outputPerMTok).toBeGreaterThan(0);
    expect(unpriced.rates.outputPerMTok).toBeLessThan(crossVendorCeiling.rates.outputPerMTok);
  });

  test("prices the Cursor default at Cursor's published rate", () => {
    const r = resolveRates(CURSOR_DEFAULT_MODEL);

    expect(AGENT_MODELS_BY_PROVIDER.cursor).toContain(CURSOR_DEFAULT_MODEL);
    expect(r).toMatchObject({
      provider: "cursor",
      matched: "exact",
      rates: { inputPerMTok: 0.5, outputPerMTok: 2.5, cachedInputPerMTok: 0.2 },
    });
  });
});

describe("pricing tables are internally consistent", () => {
  test("every rate is positive", () => {
    for (const table of [
      ANTHROPIC_PRICING,
      OPENAI_PRICING,
      Z_AI_PRICING,
      MOONSHOTAI_PRICING,
      GOOGLE_PRICING,
      XAI_PRICING,
    ]) {
      for (const [model, rates] of Object.entries(table)) {
        expect(rates.inputPerMTok, `${model} input`).toBeGreaterThan(0);
        expect(rates.outputPerMTok, `${model} output`).toBeGreaterThan(0);
      }
    }
  });

  test("every non-default Cursor runtime model resolves to exact pricing", () => {
    const unexpectedFallbacks = AGENT_MODELS_BY_PROVIDER.cursor.filter((model) => {
      if (CURSOR_MODEL_IDS_ALLOWED_TO_FALL_BACK.has(model)) return false;
      return resolveRates(model).matched !== "exact";
    });

    expect(unexpectedFallbacks).toEqual([]);
  });

  test("no catalog Cursor model is billed at the Cursor fallback", () => {
    // Every Cursor row is now charged to the person, so a fallback price would be a
    // real overcharge, not just an internal estimate.
    const fallbackCursorModels = AGENT_MODELS_BY_PROVIDER.cursor.filter((model) => {
      const resolved = resolveRates(model);
      return resolved.provider === "cursor" && resolved.matched === "fallback";
    });

    expect(fallbackCursorModels).toEqual([]);
  });
});
