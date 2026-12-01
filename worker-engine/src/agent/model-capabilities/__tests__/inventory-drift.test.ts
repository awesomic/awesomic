import { describe, expect, test } from "bun:test";
import { CAPABILITY_ROWS } from "../catalog.ts";
import { type InventorySnapshot, PINNED_CURSOR_INVENTORY } from "../evidence.ts";
import {
  compareInventory,
  cursorModelFamily,
  formatDriftReport,
  liveListingNeedsAction,
  newCursorModelFamilies,
  parseCursorModelListing,
  SEEN_CURSOR_MODEL_FAMILIES,
} from "../inventory-drift.ts";

function snapshot(tokens: readonly string[]): InventorySnapshot {
  return { cliVersion: "cursor-agent (test)", observedAt: "2026-08-12", tokens: [...tokens], digest: "test" };
}

const CURSOR_ROWS = CAPABILITY_ROWS.filter((row) => row.provider === "cursor");
/** The tokens Studio still offers. Retired replay rows are absent from a live inventory by definition. */
const CURSOR_TOKENS = CURSOR_ROWS.filter((row) => row.selectable).map((row) => row.token);
const RETIRED_CURSOR_TOKENS = CURSOR_ROWS.filter((row) => !row.selectable).map((row) => row.token);

describe("compareInventory", () => {
  test("the pinned snapshot matches the catalog", () => {
    const report = compareInventory(PINNED_CURSOR_INVENTORY);
    expect(report).toMatchObject({ added: [], removed: [], unknown: [], clean: true });
    expect(formatDriftReport(report)).toBe("Cursor inventory matches the catalog.");
  });

  test("a retired replay row's token vanishing is not drift, and its reappearance is not new", () => {
    // Cursor stopped offering gemini-3.7-flash-high (2026-11-13); Studio keeps the
    // row only so saved picks reach its successor.
    expect(RETIRED_CURSOR_TOKENS).toContain("gemini-3.7-flash-high");
    expect(compareInventory(snapshot(CURSOR_TOKENS))).toMatchObject({ removed: [], added: [], clean: true });
    expect(compareInventory(snapshot([...CURSOR_TOKENS, ...RETIRED_CURSOR_TOKENS]))).toMatchObject({
      added: [],
      clean: true,
    });
  });

  test("a new Cursor token is reported but never adopted", () => {
    const report = compareInventory(snapshot([...CURSOR_TOKENS, "claude-fable-6-high"]));
    expect(report.added).toEqual(["claude-fable-6-high"]);
    expect(report.clean).toBe(false);
    // Appearing in an inventory grants nothing: no claim is created, and no
    // existing claim is invalidated by an unrelated addition.
    expect(report.invalidatedClaims).toEqual([]);
    expect(formatDriftReport(report)).toContain("added (not adopted)");
  });

  test("a vanished token invalidates the claim built on it", () => {
    const report = compareInventory(snapshot(CURSOR_TOKENS.filter((token) => token !== "claude-fable-5-high")));
    expect(report.removed).toEqual(["claude-fable-5-high"]);
    expect(report.invalidatedClaims).toEqual(["cursor/claude-fable-5-high"]);
  });

  test("a removal plus an addition sharing a base reads as a rename", () => {
    const report = compareInventory(
      snapshot([...CURSOR_TOKENS.filter((token) => token !== "kimi-k3-high"), "kimi-k3-max"]),
    );
    expect(report.renamed).toEqual([{ from: "kimi-k3-high", to: "kimi-k3-max" }]);
    // A rename still invalidates: a different tier suffix is a different token,
    // not a silent continuation of the old claim.
    expect(report.invalidatedClaims).toEqual(["cursor/kimi-k3-high"]);
  });

  test("an empty snapshot proves nothing and invalidates everything", () => {
    const report = compareInventory(snapshot([]));
    expect(report.unknown).toEqual([...CURSOR_TOKENS].sort());
    expect(report.clean).toBe(false);
    expect(report.invalidatedClaims.length).toBeGreaterThan(0);
  });

  test("the report never contains credentials or account identifiers", () => {
    const text = formatDriftReport(compareInventory(snapshot([...CURSOR_TOKENS, "secret-token"])));
    expect(text).not.toMatch(/authorization|bearer|api[_-]?key/i);
  });
});

describe("the nightly live listing check", () => {
  // Excerpt of real `cursor-agent --list-models` output (CLI 2026.10.19, 2026-11-13),
  // zero-width padding included.
  const LISTING = [
    "Available models",
    "",
    "auto - Auto (default)",
    "gpt-5.3-codex - Codex 5.3",
    "grok-4.7-low-fast - Grok 4.7  Low Fast\u200b\u200b",
    "gemini-3.8-flash-high - Gemini 3.8 Flash",
    "",
    "Tip: use --model <id>",
  ].join("\n");

  test("reads one bare token per `<token> - <name>` line and nothing else", () => {
    expect(parseCursorModelListing(LISTING)).toEqual([
      "auto",
      "gemini-3.8-flash-high",
      "gpt-5.3-codex",
      "grok-4.7-low-fast",
    ]);
    expect(parseCursorModelListing("Error: not logged in")).toEqual([]);
    // The pinned CLI colours the id cyan and the name dim when it thinks it has a terminal.
    expect(
      parseCursorModelListing("\u001b[36mgemini-3.8-flash-high\u001b[39m \u001b[2m- Gemini 3.8 Flash\u001b[22m"),
    ).toEqual(["gemini-3.8-flash-high"]);
  });

  test("acts only when an offered model is gone or nothing was confirmed, never on unadopted extras", () => {
    const live = (tokens: readonly string[]) => compareInventory(snapshot(tokens));
    expect(liveListingNeedsAction(live([...CURSOR_TOKENS, "auto", "grok-4.7-low-fast"]))).toBe(false);
    expect(liveListingNeedsAction(live(CURSOR_TOKENS.filter((token) => token !== "gemini-3.8-flash-high")))).toBe(true);
    expect(liveListingNeedsAction(live(parseCursorModelListing("Error: not logged in")))).toBe(true);
  });
});

describe("the nightly new-model watch", () => {
  test("a model family is its token without the tier, thinking and speed suffixes", () => {
    expect(cursorModelFamily("claude-opus-4-8-thinking-xhigh-fast")).toBe("claude-opus-4-8");
    expect(cursorModelFamily("gpt-5.5-extra-high")).toBe("gpt-5.5");
    expect(cursorModelFamily("gpt-5.4-mini-none")).toBe("gpt-5.4-mini");
    expect(cursorModelFamily("muse-spark-1.3-minimal")).toBe("muse-spark-1.3");
    expect(cursorModelFamily("composer-2.5-fast")).toBe("composer-2.5");
    expect(cursorModelFamily("claude-4-sonnet-thinking")).toBe("claude-4-sonnet");
    expect(cursorModelFamily("claude-4.6-opus-high-thinking")).toBe("claude-4.6-opus");
    expect(cursorModelFamily("gpt-5.3-codex")).toBe("gpt-5.3-codex");
    expect(cursorModelFamily("kimi-k2.7-code")).toBe("kimi-k2.7-code");
    // A model whose own name ends in a variant word keeps it once its tier follows.
    expect(cursorModelFamily("grok-4.7-fast-high")).toBe("grok-4.7-fast");
    expect(cursorModelFamily("gpt-5.6-sol-high-fast")).toBe("gpt-5.6-sol");
  });

  test("reports each unseen family once, with every token Cursor lists for it", () => {
    const seen = new Set(["gpt-5.5"]);
    const tokens = ["gpt-5.5-high", "gpt-5.5-low", "gemini-5-pro-high", "gemini-5-pro-low-fast", "auto"];
    expect(newCursorModelFamilies(tokens, new Set([...seen, "auto"]))).toEqual({
      "gemini-5-pro": ["gemini-5-pro-high", "gemini-5-pro-low-fast"],
    });
    expect(
      newCursorModelFamilies(
        tokens.filter((token) => token.startsWith("gpt-")),
        seen,
      ),
    ).toEqual({});
    // A listing that confirmed nothing has nothing new in it; the inventory check reports that failure.
    expect(newCursorModelFamilies([], seen)).toEqual({});
  });

  test("every family in the pinned snapshot has already been seen", () => {
    expect(newCursorModelFamilies(PINNED_CURSOR_INVENTORY.tokens)).toEqual({});
  });

  test("the seen ledger is sorted, unique, and covers every Cursor model the catalog knows", () => {
    const families = [...SEEN_CURSOR_MODEL_FAMILIES];
    expect(families).toEqual([...new Set(families)].sort());
    // Adopting a model records its family, so the watch never proposes it again.
    for (const row of CURSOR_ROWS) {
      expect({ token: row.token, seen: SEEN_CURSOR_MODEL_FAMILIES.has(cursorModelFamily(row.token)) }).toEqual({
        token: row.token,
        seen: true,
      });
    }
  });
});
