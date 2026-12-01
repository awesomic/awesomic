/**
 * Compaction's context windows must agree with the capability catalog.
 *
 * Issue #1797's fourth root cause is consumers that drift: "pricing, compaction,
 * scheduling, UI aliases, and provider validation use different arrays/maps and
 * can disagree." `CONTEXT_WINDOW_TOKENS_BY_MODEL` is one of those maps — it is
 * hand-maintained beside the catalog rather than derived from it, and until now
 * nothing checked the two against each other.
 *
 * They agree today. That is exactly the state the picker was in before it
 * drifted into offering four reasoning levels the backend refused for
 * `cursor/gemini-3.1-pro`, so "currently correct" is not the property worth
 * having — "cannot silently stop being correct" is.
 *
 * This is a guard, not a refactor. Deriving the map from the catalog is the
 * better end state, but it changes what compaction does at runtime; pinning the
 * two together costs nothing and cannot regress behaviour. The direction that
 * matters is total: every catalog model with a known window must have the same
 * window here, and compaction must not invent a window for a model the catalog
 * does not know.
 */

import { describe, expect, it } from "bun:test";
import { CAPABILITY_ROWS } from "@/agent/model-capabilities/catalog.ts";
import { CONTEXT_WINDOW_TOKENS_BY_MODEL, contextWindowTokensForModel } from "../auto-compact-trigger.ts";

const COMPACTION_WINDOWS = CONTEXT_WINDOW_TOKENS_BY_MODEL as Readonly<Record<string, number>>;

describe("compaction context windows agree with the capability catalog", () => {
  it("gives every catalog model the window the catalog declares", () => {
    for (const row of CAPABILITY_ROWS) {
      if (row.contextTokens === null) continue;
      // Named in the assertion so a failure says WHICH model drifted and by how much.
      expect({ id: row.id, window: contextWindowTokensForModel(row.id) }).toEqual({
        id: row.id,
        window: row.contextTokens,
      });
    }
  });

  it("does not carry a window for a model the catalog does not know", () => {
    const catalogIds = new Set(CAPABILITY_ROWS.map((row) => row.id));
    for (const id of Object.keys(COMPACTION_WINDOWS)) {
      expect({ id, inCatalog: catalogIds.has(id) }).toEqual({ id, inCatalog: true });
    }
  });
});
