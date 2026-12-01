import { describe, expect, test } from "bun:test";
import { resolveFusionParserTokenAccounting, resolveRootParserTokenAccounting } from "../root-parser-token-charging.ts";

describe("resolveRootParserTokenAccounting", () => {
  test("records classic Claude and Codex turns at their provider-reported cost", () => {
    for (const provider of ["claude", "codex"] as const) {
      expect(
        resolveRootParserTokenAccounting({
          provider,
          effectiveCore: "classic",
          fundingSource: "studio",
          providerCostUsd: 0.02,
        }),
      ).toEqual({ costUsd: 0.02 });
    }
  });

  test("bills a Cursor turn at Studio's own estimate, never at a provider-reported dollar figure", () => {
    // `costUsd: undefined` makes the writer price the row from the pricing
    // table — the same math as the turn's spend estimate — whatever the core
    // or a provider dollar claim says.
    for (const effectiveCore of ["classic", "thin"] as const) {
      expect(
        resolveRootParserTokenAccounting({
          provider: "cursor",
          effectiveCore,
          fundingSource: "studio",
          providerCostUsd: 0.02,
        }),
      ).toEqual({ costUsd: undefined });
    }
  });

  test("every registered provider bills its classic Studio turn (sibling parity)", () => {
    // Claude, Codex and OpenCode keep the provider's figure; only Cursor's is
    // replaced by the table price, because Cursor's dollars are never trusted.
    const expected = { claude: 0.05, codex: 0.05, opencode: 0.05, cursor: undefined } as const;
    for (const [provider, costUsd] of Object.entries(expected)) {
      expect(
        resolveRootParserTokenAccounting({
          provider,
          effectiveCore: "classic",
          fundingSource: "studio",
          providerCostUsd: 0.05,
        }),
      ).toEqual({ costUsd });
    }
  });

  test("retains Studio-funded thin token counters at zero parser cost", () => {
    expect(
      resolveRootParserTokenAccounting({
        provider: "claude",
        effectiveCore: "thin",
        fundingSource: "studio",
        providerCostUsd: 0.03,
      }),
    ).toEqual({ costUsd: 0 });
    expect(
      resolveRootParserTokenAccounting({
        provider: "codex",
        effectiveCore: "thin",
        fundingSource: "studio",
        providerCostUsd: undefined,
      }),
    ).toEqual({ costUsd: 0 });
  });

  test("preserves personal thin Codex provider cost for user-facing attribution", () => {
    expect(
      resolveRootParserTokenAccounting({
        provider: "codex",
        effectiveCore: "thin",
        fundingSource: "personal_subscription",
        providerCostUsd: 0.04,
      }),
    ).toEqual({ costUsd: 0.04 });
  });
});

describe("resolveFusionParserTokenAccounting", () => {
  test("retains token counters at zero parser cost for the Studio-funded thin provider", () => {
    expect(
      resolveFusionParserTokenAccounting({
        provider: "codex",
        thinProvider: "codex",
        fundingSource: "studio",
        providerCostUsd: 0.03,
      }),
    ).toEqual({ costUsd: 0 });
    expect(
      resolveFusionParserTokenAccounting({
        provider: "claude",
        thinProvider: "claude",
        fundingSource: "studio",
        providerCostUsd: 0.03,
      }),
    ).toEqual({ costUsd: 0 });
  });

  test("records classic siblings and personal-root Fusion children", () => {
    expect(
      resolveFusionParserTokenAccounting({
        provider: "claude",
        thinProvider: "codex",
        fundingSource: "studio",
        providerCostUsd: 0.03,
      }),
    ).toEqual({ costUsd: 0.03 });
    expect(
      resolveFusionParserTokenAccounting({
        provider: "codex",
        thinProvider: null,
        fundingSource: "studio",
        providerCostUsd: undefined,
      }),
    ).toEqual({ costUsd: undefined });
  });

  test("records a thin-provider child on the person's own proxy at its provider cost", () => {
    expect(
      resolveFusionParserTokenAccounting({
        provider: "codex",
        thinProvider: "codex",
        fundingSource: "personal_subscription",
        providerCostUsd: 0.03,
      }),
    ).toEqual({ costUsd: 0.03 });
  });

  test("bills a Cursor child at Studio's own estimate", () => {
    expect(
      resolveFusionParserTokenAccounting({
        provider: "cursor",
        thinProvider: null,
        fundingSource: "studio",
        providerCostUsd: 0.03,
      }),
    ).toEqual({ costUsd: undefined });
    expect(
      resolveFusionParserTokenAccounting({
        provider: "cursor",
        thinProvider: "claude",
        fundingSource: "studio",
        providerCostUsd: undefined,
      }),
    ).toEqual({ costUsd: undefined });
  });
});
