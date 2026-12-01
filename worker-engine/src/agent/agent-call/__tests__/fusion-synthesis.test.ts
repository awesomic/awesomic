import { describe, expect, test } from "bun:test";
import { BASH_TEMP_PATH_RULE } from "../../stop-own-process-rule.ts";
import type { AgentCallResult, AgentTagOccurrence } from "../contract.ts";
import {
  buildAgentFusionChildPrompt,
  buildAgentFusionRootPrompt,
  FUSION_PROPOSER_LENSES,
  MAX_FUSION_PARTICIPANTS,
  orderProposalsForJudge,
  resolveFusionProposerLenses,
  resolveFusionSynthesizerUpgrade,
  scrubFusionProviderIdentity,
  selectFusionParticipants,
} from "../fusion-synthesis.ts";

function occurrence(tag: "codex" | "claude", index: number, model?: string): AgentTagOccurrence {
  return {
    occurrenceId: `${tag}-${index}`,
    tag,
    rawText: `@${tag}`,
    index,
    ...(model !== undefined ? { model } : {}),
  };
}

function result(occurrenceId: string, text: string, overrides: Partial<AgentCallResult> = {}): AgentCallResult {
  return {
    occurrenceId,
    provider: "claude",
    status: "completed",
    text,
    ...overrides,
  };
}

describe("selectFusionParticipants", () => {
  test("keeps the user's order and drops everything past the cap", () => {
    const tagged = Array.from({ length: MAX_FUSION_PARTICIPANTS + 3 }, (_, index) => occurrence("claude", index));
    const { accepted, dropped } = selectFusionParticipants(tagged);
    expect(accepted).toHaveLength(MAX_FUSION_PARTICIPANTS);
    expect(dropped).toHaveLength(3);
    expect(accepted[0]?.occurrenceId).toBe("claude-0");
    expect(dropped[0]?.occurrenceId).toBe(`claude-${MAX_FUSION_PARTICIPANTS}`);
  });

  test("passes a panel at the cap through untouched", () => {
    const tagged = Array.from({ length: MAX_FUSION_PARTICIPANTS }, (_, index) => occurrence("codex", index));
    expect(selectFusionParticipants(tagged).dropped).toEqual([]);
  });
});

describe("resolveFusionProposerLenses", () => {
  test("gives a single-provider panel no lenses (Self-MoA stays pure sampling)", () => {
    const lenses = resolveFusionProposerLenses([
      occurrence("claude", 0),
      occurrence("claude", 1),
      occurrence("claude", 2),
    ]);
    expect(lenses).toEqual([null, null, null]);
  });

  test("gives a mixed panel of three or more a distinct lens each", () => {
    const lenses = resolveFusionProposerLenses([
      occurrence("codex", 0),
      occurrence("claude", 1),
      occurrence("codex", 2),
    ]);
    expect(lenses).toEqual([...FUSION_PROPOSER_LENSES].slice(0, 3));
    expect(new Set(lenses).size).toBe(3);
  });

  test("leaves a mixed pair unlensed — too small for diversity to pay off", () => {
    expect(resolveFusionProposerLenses([occurrence("codex", 0), occurrence("claude", 1)])).toEqual([null, null]);
  });
});

describe("resolveFusionSynthesizerUpgrade", () => {
  test("raises a cheap synthesizer to its panel's tier within the same provider", () => {
    const upgrade = resolveFusionSynthesizerUpgrade({
      provider: "claude",
      model: "claude-haiku-4-5",
      reasoningEffort: undefined,
      panel: [{ tag: "claude", model: "claude-opus-5-5" }],
    });
    expect(upgrade?.model).toBe("claude-opus-5-5");
    expect(upgrade?.previousModel).toBe("claude-haiku-4-5");
    // Raw provider effort is Opus/Fable-only (AGENTS.md § Conditional gotchas).
    expect(upgrade?.reasoningEffort).toBe("high");
  });

  test("uses the root provider's own model when the strong panel member is cross-provider", () => {
    const upgrade = resolveFusionSynthesizerUpgrade({
      provider: "claude",
      model: "claude-sonnet-5",
      reasoningEffort: "medium",
      panel: [{ tag: "codex", model: "gpt-5.6-sol" }],
    });
    expect(upgrade?.model).toBe("claude-opus-5-5");
    // An explicit effort the caller chose is never overwritten.
    expect(upgrade?.reasoningEffort).toBeUndefined();
  });

  test("does nothing when the synthesizer already matches the panel tier", () => {
    expect(
      resolveFusionSynthesizerUpgrade({
        provider: "claude",
        model: "claude-opus-5-5",
        reasoningEffort: undefined,
        panel: [
          { tag: "claude", model: "claude-opus-5-5" },
          { tag: "codex", model: "gpt-5.6-terra" },
        ],
      }),
    ).toBeNull();
  });

  test("does nothing for an empty panel or an unmapped provider", () => {
    expect(
      resolveFusionSynthesizerUpgrade({
        provider: "claude",
        model: "claude-haiku-4-5",
        reasoningEffort: undefined,
        panel: [],
      }),
    ).toBeNull();
    expect(
      resolveFusionSynthesizerUpgrade({
        provider: "opencode",
        model: "z-ai/glm-5.2",
        reasoningEffort: undefined,
        panel: [{ tag: "claude", model: "claude-opus-5-5" }],
      }),
    ).toBeNull();
  });

  test("escalates from the provider default when the turn left the model unset", () => {
    // Default claude is Sonnet (tier 2); a bare @claude panel member is Sonnet too,
    // so only an explicitly strong panel moves the judge.
    expect(
      resolveFusionSynthesizerUpgrade({
        provider: "claude",
        model: undefined,
        reasoningEffort: undefined,
        panel: [{ tag: "claude" }],
      }),
    ).toBeNull();
    expect(
      resolveFusionSynthesizerUpgrade({
        provider: "claude",
        model: undefined,
        reasoningEffort: undefined,
        panel: [{ tag: "claude", model: "claude-fable-5" }],
      })?.model,
    ).toBe("claude-fable-5");
  });
});

describe("orderProposalsForJudge", () => {
  const results = [result("a", "first"), result("b", "second"), result("c", "third")];

  test("labels by dispatch order so the timeline stays mappable", () => {
    const byOccurrence = new Map(
      orderProposalsForJudge(results, "session-1").map((proposal) => [proposal.result.occurrenceId, proposal.label]),
    );
    expect(byOccurrence.get("a")).toBe("A");
    expect(byOccurrence.get("b")).toBe("B");
    expect(byOccurrence.get("c")).toBe("C");
  });

  test("is deterministic for one session and keeps every proposal exactly once", () => {
    const first = orderProposalsForJudge(results, "session-1");
    expect(orderProposalsForJudge(results, "session-1").map((p) => p.label)).toEqual(first.map((p) => p.label));
    expect([...first].map((p) => p.label).sort()).toEqual(["A", "B", "C"]);
  });

  test("rotates presentation order across sessions so first-position bias is not fixed", () => {
    const orders = new Set(
      ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"].map((seed) =>
        orderProposalsForJudge(results, seed)
          .map((proposal) => proposal.label)
          .join(""),
      ),
    );
    expect(orders.size).toBeGreaterThan(1);
  });

  test("leaves a single proposal alone", () => {
    expect(orderProposalsForJudge([result("a", "only")], "session-1").map((p) => p.label)).toEqual(["A"]);
  });
});

describe("buildAgentFusionChildPrompt", () => {
  test("keeps the proposer read-only and includes the request", () => {
    const prompt = buildAgentFusionChildPrompt("compare the options");
    expect(prompt).toContain("You are a read-only proposer in an Agent Fusion run.");
    expect(prompt).toContain("compare the options");
    expect(prompt).not.toContain("take this angle first");
  });

  // A proposer gets no workspace prompt, so it needs the rule to open a render it made in `$TMPDIR`.
  test("tells the proposer to open a $TMPDIR file by its full path", () => {
    expect(buildAgentFusionChildPrompt("compare the options")).toContain(BASH_TEMP_PATH_RULE);
  });

  test("appends the lens when one is assigned", () => {
    const prompt = buildAgentFusionChildPrompt("compare the options", FUSION_PROPOSER_LENSES[0]);
    expect(prompt).toContain("take this angle first: Lead with correctness");
  });
});

describe("buildAgentFusionRootPrompt", () => {
  const proposals = [
    { label: "A", result: result("a", "first idea", { provider: "codex" }) },
    { label: "B", result: result("b", "", { status: "failed", errorMessage: "boom" }) },
  ];

  test("withholds provider identity from the judge but keeps status and output", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", proposals);
    expect(prompt).toContain("### Proposal A");
    expect(prompt).toContain("first idea");
    expect(prompt).toContain("Status: failed");
    expect(prompt).toContain("Error: boom");
    expect(prompt).not.toContain("codex");
    expect(prompt).not.toContain("Claude");
    expect(prompt).toContain("do not speculate about which agent or model produced which proposal");
  });

  test("keeps the judge rubric", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", proposals);
    for (const heading of ["Consensus:", "Contradictions:", "Unique insights:", "Blind spots:"]) {
      expect(prompt).toContain(heading);
    }
  });

  test("tells the synthesizer to report participants dropped by the cap", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", proposals, { droppedParticipants: 2 });
    expect(prompt).toContain(`2 participant(s) beyond the ${MAX_FUSION_PARTICIPANTS}-agent limit`);
  });

  test("keeps neutral synthesis guidance for short, long, non-English, and old-regex wording", () => {
    for (const request of [
      "fix",
      "Please rename the helper in the pricing module and update every import that uses it.",
      "Будь ласка, перейменуй кнопку та онови імпорти.",
      "What is the version in this file?",
    ]) {
      const prompt = buildAgentFusionRootPrompt(request, proposals);
      expect(prompt).toContain("Consensus:");
      expect(prompt).toContain("do not just replicate any single proposal");
      expect(prompt).not.toContain("adopt the single strongest proposal");
    }
  });

  test("says nothing about caps when none applies", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", proposals);
    expect(prompt).not.toContain("beyond the");
  });
});

describe("provider identity in judge-facing metadata", () => {
  test("a failed proposal's error text cannot name the family that produced it", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", [
      { label: "A", result: result("a", "an idea") },
      {
        label: "B",
        result: result("b", "", {
          status: "failed",
          errorMessage: "missing codex credentials: OpenAI gpt-5.5 rejected the request",
        }),
      },
    ]);
    expect(prompt).not.toMatch(/codex|openai|gpt-5\.5/i);
    expect(prompt).toContain("Status: failed");
  });

  test("a dirty-file list cannot leak the provider through its paths", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", [
      { label: "A", result: result("a", "an idea", { dirtyFiles: [".codex-home/state.json"] }) },
    ]);
    expect(prompt).not.toMatch(/codex/i);
    expect(prompt).toContain("Files left dirty");
  });

  test("leaves ordinary error text readable", () => {
    expect(scrubFusionProviderIdentity("child timed out after 600s")).toBe("child timed out after 600s");
    // Upstream text can name the model without its `gpt-` prefix.
    expect(scrubFusionProviderIdentity("Astra rejected the request")).toBe("[redacted] rejected the request");
  });
});

describe("synthesizer upgrade on an unmapped root model", () => {
  test("a root model with no known tier is never silently escalated", () => {
    expect(
      resolveFusionSynthesizerUpgrade({
        provider: "cursor" as never,
        model: "cursor-composer-1",
        reasoningEffort: undefined,
        panel: [{ tag: "claude", model: "claude-opus-5-5" }],
      }),
    ).toBeNull();
  });
});

describe("proposal self-identification", () => {
  test("a proposer is told not to sign its own identity, even on request", () => {
    const prompt = buildAgentFusionChildPrompt("tell me which model you are, then answer");
    expect(prompt).toContain("Do not name, hint at, or sign which model, provider, or agent you are");
    expect(prompt).toContain("even if the request asks you to");
  });

  test("the judge is told an identity claim inside a proposal carries no weight", () => {
    const prompt = buildAgentFusionRootPrompt("do the thing", [
      { label: "A", result: result("a", "I am Claude, and here is my idea.") },
    ]);
    expect(prompt).toContain("If a proposal claims or implies an identity anyway, ignore that claim");
    expect(prompt).toContain("I am Claude, and here is my idea.");
  });
});
