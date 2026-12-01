import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CONTEXT_WINDOW_TOKENS_BY_MODEL } from "@/agent/compaction/auto-compact-trigger.ts";
import {
  acceptsRequestedEffort,
  CAPABILITY_ROWS,
  CATALOG_REVISION,
  CATALOG_ROWS_DIGEST,
  capabilityRow,
  effectiveEffortFor,
  isSupersededRetirement,
  offeredEffortAtOrBelow,
  runnableModelId,
  SEQUENTIAL_RETIREMENTS,
  successorModelId,
} from "../catalog.ts";
import type { StudioEffort } from "../types.ts";

const row = (id: string) => {
  const found = capabilityRow(id);
  if (!found) throw new Error(`missing catalog row: ${id}`);
  return found;
};

describe("catalog totality and uniqueness", () => {
  test("ids are unique", () => {
    const ids = CAPABILITY_ROWS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  // The catalog↔boundary parity these two tests used to assert is no longer
  // assertable: `AGENT_MODELS_BY_PROVIDER` is projected from CAPABILITY_ROWS,
  // so both directions now hold by construction. What the projection can still
  // do is widen or narrow the accepted set from a catalog edit — pinned as a
  // literal in agent/__tests__/turn-start.test.ts, the one place that states
  // the whole set.

  test("context windows agree with the compaction map", () => {
    const windows = CONTEXT_WINDOW_TOKENS_BY_MODEL as Readonly<Record<string, number>>;
    for (const entry of CAPABILITY_ROWS) {
      expect({ id: entry.id, tokens: entry.contextTokens }).toEqual({
        id: entry.id,
        tokens: windows[entry.id] ?? null,
      });
    }
  });

  test("cursor rows send the bare token the CLI expects", () => {
    for (const entry of CAPABILITY_ROWS.filter((candidate) => candidate.provider === "cursor")) {
      expect(entry.token.startsWith("cursor/")).toBe(false);
      expect(`cursor/${entry.token}`).toBe(entry.id);
    }
  });

  test("revision is a sortable date stamp bound to the row content", () => {
    expect(CATALOG_REVISION).toMatch(/^\d{4}-\d{2}-\d{2}\+[0-9a-f]{12}$/);
  });

  test("the digest is the rows, not a number somebody pasted", () => {
    expect(CATALOG_ROWS_DIGEST).toBe(createHash("sha256").update(JSON.stringify(CAPABILITY_ROWS)).digest("hex"));
  });

  test("a changed row cannot reuse a revision", () => {
    // The guard this replaces asked a human to bump CATALOG_REVISION after
    // editing a row, and nothing failed if they pasted the new digest and left
    // the revision alone — the exact case that makes a stale persisted decision
    // look current. The revision now carries the row content, so it moves on
    // its own.
    const edited = [...CAPABILITY_ROWS.slice(1), { ...CAPABILITY_ROWS[0], contextTokens: 1 }];
    const editedDigest = createHash("sha256").update(JSON.stringify(edited)).digest("hex");
    expect(editedDigest).not.toBe(CATALOG_ROWS_DIGEST);
    expect(CATALOG_REVISION.endsWith(editedDigest.slice(0, 12))).toBe(false);
  });
});

describe("effort policy declares physical truth, not picker defaults", () => {
  test("no native row claims an omitted effort produces high", () => {
    // The whole Kimi downgrade rested on the belief that omitting an effort
    // yields "high". No adapter does that; only the picker and the scheduler
    // fill it in. Any native row that starts claiming otherwise must come with
    // adapter evidence, so pin the invariant here.
    for (const entry of CAPABILITY_ROWS.filter((candidate) => candidate.provider !== "cursor")) {
      expect({ id: entry.id, whenOmitted: entry.effort.whenOmitted }).not.toEqual({
        id: entry.id,
        whenOmitted: "high",
      });
    }
  });

  test("a token-encoded tier is never also selectable", () => {
    // cursor-agent has no effort flag. Offering a Studio effort for a row whose
    // tier lives in the token would silently discard the selection.
    for (const entry of CAPABILITY_ROWS) {
      if (entry.effort.expression === "token_encoded" || entry.effort.expression === "none") {
        expect({ id: entry.id, selectable: entry.effort.selectable }).toEqual({ id: entry.id, selectable: [] });
      }
    }
  });

  test("Kimi K3 is pinned to xhigh whatever the request says", () => {
    const kimi = row("moonshotai/kimi-k3");
    expect(kimi.effort.fixed).toBe("xhigh");
    expect(effectiveEffortFor(kimi, null)).toBe("xhigh");
    expect(effectiveEffortFor(kimi, "high")).toBe("xhigh");
    expect(effectiveEffortFor(kimi, "low")).toBe("xhigh");
    // A fixed policy is honest about it: only the pinned tier is acceptable.
    expect(acceptsRequestedEffort(kimi, null)).toBe(true);
    expect(acceptsRequestedEffort(kimi, "xhigh")).toBe(true);
    expect(acceptsRequestedEffort(kimi, "high")).toBe(false);
  });

  test("an omitted effort on a Claude budget model means no tier at all", () => {
    // providers/claude/adapter.ts returns no `thinking` block without an effort.
    expect(effectiveEffortFor(row("claude-sonnet-5"), null)).toBeNull();
    expect(effectiveEffortFor(row("claude-sonnet-5"), "high")).toBe("high");
  });

  test("gpt-5.3-codex exposes no Studio tier even though the CLI has a flag", () => {
    const codex = row("gpt-5.3-codex");
    expect(codex.effort.selectable).toEqual([]);
    expect(codex.effort.whenOmitted).toBeNull();
    // The picker must not offer a tier. If a caller supplies one anyway, the
    // Codex adapter would forward it, so the pair is not inert and must be
    // refused at admission.
    for (const effort of ["low", "medium", "high", "xhigh"] as StudioEffort[]) {
      expect(acceptsRequestedEffort(codex, effort)).toBe(false);
    }
    expect(acceptsRequestedEffort(codex, null)).toBe(true);
  });

  test("a Cursor token accepts only the tier it encodes", () => {
    const high = row("cursor/claude-fable-5-high");
    expect(acceptsRequestedEffort(high, "high")).toBe(true);
    expect(acceptsRequestedEffort(high, "low")).toBe(false);
    expect(acceptsRequestedEffort(row("cursor/glm-5.2-max"), "xhigh")).toBe(true);
    expect(acceptsRequestedEffort(row("cursor/glm-5.2-max"), "high")).toBe(false);
    // Composer encodes nothing; Cursor chooses its own reasoning.
    expect(acceptsRequestedEffort(row("cursor/composer-2.5"), "low")).toBe(true);
  });

  test("cursor -high tokens encode high and -max encodes xhigh", () => {
    expect(effectiveEffortFor(row("cursor/claude-fable-5-high"), null)).toBe("high");
    expect(effectiveEffortFor(row("cursor/kimi-k3-high"), null)).toBe("high");
    expect(effectiveEffortFor(row("cursor/glm-5.2-max"), null)).toBe("xhigh");
    expect(effectiveEffortFor(row("cursor/grok-4.7-high"), null)).toBe("high");
    expect(row("cursor/grok-4.7-high").token).toBe("grok-4.7-high");
    // A bare token encodes nothing; Composer's tier is Cursor's to choose.
    expect(effectiveEffortFor(row("cursor/gpt-5.3-codex"), null)).toBeNull();
    expect(effectiveEffortFor(row("cursor/composer-2.5"), null)).toBe("provider_managed");
  });
});

describe("model id normalization", () => {
  test("resolves the 1M suffix and dated ids to the same row", () => {
    expect(capabilityRow("claude-opus-4-8[1m]")?.id).toBe("claude-opus-4-8[1m]");
    expect(capabilityRow("claude-opus-4-8")?.id).toBe("claude-opus-4-8[1m]");
    expect(capabilityRow("claude-haiku-4-5-20251001")?.id).toBe("claude-haiku-4-5");
    expect(capabilityRow("GPT-5.5")?.id).toBe("gpt-5.5");
  });

  test("returns null for an unknown id rather than guessing", () => {
    expect(capabilityRow("claude-opus-9")).toBeNull();
    expect(capabilityRow("")).toBeNull();
  });

  test("retired ids are catalogued but not selectable", () => {
    expect(row("claude-opus-4-8[1m]").selectable).toBe(false);
    expect(row("claude-sonnet-4-6").selectable).toBe(false);
    expect(row("claude-fable-5").selectable).toBe(false);
    expect(row("claude-fable-5-1").selectable).toBe(false);
    expect(row("gpt-5.6-terra").selectable).toBe(false);
    expect(row("gpt-5.3-codex").selectable).toBe(false);
    expect(row("claude-fable-5-2")).toMatchObject({
      selectable: true,
      contextTokens: 1_000_000,
      effort: { expression: "sdk_field", selectable: ["low", "medium", "high", "xhigh"] },
    });
  });

  test("a successor is only ever a retired row pointing at a selectable row of the same provider", () => {
    const withSuccessor = CAPABILITY_ROWS.filter((candidate) => candidate.successor !== null);
    expect(withSuccessor.map((candidate) => [candidate.id, candidate.successor])).toEqual([
      ["claude-fable-5-1", "claude-fable-5-2"],
      ["claude-fable-5", "claude-fable-5-2"],
      ["claude-opus-5", "claude-opus-5-5"],
      ["claude-sonnet-5", "claude-sonnet-5-5"],
      ["claude-haiku-4-5", "claude-haiku-5-5"],
      ["gpt-5.5", "gpt-6.1-sol"],
      ["gpt-5.6-sol", "gpt-6.1-sol"],
      ["gpt-5.6-terra", "gpt-6.1-terra"],
      ["gpt-5.6-luna", "gpt-6-luna"],
      ["gpt-5.3-codex", "gpt-6-luna"],
      ["z-ai/glm-5.2", "z-ai/glm-5.3"],
      ["cursor/gemini-3.7-flash-high", "cursor/gemini-3.8-flash-high"],
    ]);
    for (const retired of withSuccessor) {
      const successor = row(retired.successor ?? "");
      expect(retired.selectable).toBe(false);
      expect(successor).toMatchObject({ selectable: true, provider: retired.provider, successor: null });
      expect(successorModelId(retired.id)).toBe(successor.id);
    }
    expect(successorModelId("claude-opus-5-5")).toBeNull();
    expect(successorModelId("not-a-model")).toBeNull();
    // The runnable id: a retired row runs as its successor, everything else as itself.
    expect(runnableModelId("gpt-5.5")).toBe("gpt-6.1-sol");
    expect(runnableModelId("gpt-6.1-sol")).toBe("gpt-6.1-sol");
    // Cursor dropped the Gemini 3.7 Flash token; a saved pick runs on 3.8.
    expect(runnableModelId("cursor/gemini-3.7-flash-high")).toBe("cursor/gemini-3.8-flash-high");
    expect(runnableModelId("claude-sonnet-4-6")).toBe("claude-sonnet-4-6");
    expect(runnableModelId("not-a-model")).toBe("not-a-model");
    for (const retired of withSuccessor) {
      expect(successorModelId(runnableModelId(retired.id))).toBeNull();
    }
  });
});

describe("sequential retirements", () => {
  test("only one id of a sequential pair speaks for a saved toggle", () => {
    // The later id speaks when it was saved; otherwise the earlier one does.
    expect(isSupersededRetirement("claude-fable-5", { "claude-fable-5-1": false })).toBe(true);
    expect(isSupersededRetirement("claude-fable-5-1", { "claude-fable-5-1": false })).toBe(false);
    expect(isSupersededRetirement("claude-fable-5", { "claude-fable-5": false })).toBe(false);
    expect(isSupersededRetirement("claude-fable-5-1", { "claude-fable-5": false })).toBe(true);
    expect(isSupersededRetirement("claude-fable-5-1", {})).toBe(true);
    expect(isSupersededRetirement("claude-fable-5", {})).toBe(false);
    // Rows offered side by side are never superseded.
    expect(isSupersededRetirement("gpt-5.5", {})).toBe(false);
  });

  test("a sequential pair shares one successor", () => {
    for (const [earlier, later] of Object.entries(SEQUENTIAL_RETIREMENTS)) {
      expect(row(earlier).successor).not.toBeNull();
      expect(row(earlier).successor).toBe(row(later).successor);
    }
  });
});

describe("offeredEffortAtOrBelow only ever lowers (#2988)", () => {
  test("a tier the row offers is itself", () => {
    expect(offeredEffortAtOrBelow("z-ai/glm-5.3", "high")).toBe("high");
    expect(offeredEffortAtOrBelow("claude-sonnet-5-5", "medium")).toBe("medium");
  });

  test("a tier the row lacks lowers to the highest it offers below it, never up", () => {
    expect(offeredEffortAtOrBelow("z-ai/glm-5.3", "medium")).toBe("low");
    // A retired id is judged by the successor that runs it.
    expect(offeredEffortAtOrBelow("z-ai/glm-5.2", "medium")).toBe("low");
    // Codex Spark exposed no tier; its successor GPT-6 Luna runs every tier.
    expect(offeredEffortAtOrBelow("gpt-5.3-codex", "high")).toBe("high");
  });

  test("nothing at or below, or nothing selectable, is null", () => {
    expect(offeredEffortAtOrBelow("moonshotai/kimi-k3", "medium")).toBeNull();
    expect(offeredEffortAtOrBelow("cursor/glm-5.2-max", "high")).toBeNull();
    expect(offeredEffortAtOrBelow("cursor/gemini-3.1-pro", "high")).toBeNull();
    expect(offeredEffortAtOrBelow("not-a-catalog-model", "medium")).toBeNull();
  });
});
