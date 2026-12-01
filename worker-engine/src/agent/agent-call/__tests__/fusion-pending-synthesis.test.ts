import { describe, expect, test } from "bun:test";
import type { NormalizedEvent } from "../../providers/normalized-event.ts";
import {
  isParentModelOutput,
  pendingFusionSynthesisReply,
  readPendingFusionSynthesis,
  withPendingFusionSynthesis,
} from "../fusion-pending-synthesis.ts";

const panel = (finishedProposals: number, totalProposals = 3) => ({
  synthesisPrompt: "User request:\nthe pricing page\n\n### Proposal A\nStatus: completed\nOutput:\na grid",
  panel: [{ tag: "claude" as const, model: "claude-opus-5-5" }, { tag: "codex" as const }],
  finishedProposals,
  totalProposals,
});

describe("pendingFusionSynthesisReply", () => {
  test("keeps a panel with a finished proposal, saying how many finished", () => {
    expect(pendingFusionSynthesisReply(panel(2))).toEqual({
      text: "Agent Fusion stopped before combining: 2 of 3 agents finished. Their proposals are saved, and your next message (or Continue) combines them.",
      fusionSynthesisPending: { prompt: panel(2).synthesisPrompt, panel: panel(2).panel },
    });
    expect(pendingFusionSynthesisReply(panel(1, 1))?.text).toContain("1 of 1 agent finished");
  });

  test("keeps nothing when no proposal finished or no panel ran", () => {
    expect(pendingFusionSynthesisReply(panel(0))).toBeNull();
    expect(pendingFusionSynthesisReply(null)).toBeNull();
  });
});

describe("readPendingFusionSynthesis", () => {
  test("reads the saved prompt and its panel only from an assistant message that carries both", () => {
    const saved = { prompt: "saved", panel: [{ tag: "claude", model: "claude-opus-5-5" }, { tag: "codex" }] };
    const content = { type: "message", role: "assistant", text: "note", fusionSynthesisPending: saved };
    expect(readPendingFusionSynthesis(content)).toEqual({
      prompt: "saved",
      panel: [{ tag: "claude", model: "claude-opus-5-5" }, { tag: "codex" }],
    });
    expect(readPendingFusionSynthesis({ ...content, role: "user" })).toBeNull();
    expect(readPendingFusionSynthesis({ ...content, type: "lifecycle" })).toBeNull();
    expect(readPendingFusionSynthesis({ type: "message", role: "assistant", text: "a plain reply" })).toBeNull();
    expect(readPendingFusionSynthesis(null)).toBeNull();
    expect(readPendingFusionSynthesis([content])).toBeNull();
  });

  test("refuses a malformed record whole, so the upgrade never judges a panel it cannot read", () => {
    const withPending = (fusionSynthesisPending: unknown) => ({
      type: "message",
      role: "assistant",
      text: "note",
      fusionSynthesisPending,
    });
    const good = { prompt: "saved", panel: [{ tag: "codex" }] };
    for (const bad of [
      "saved",
      { ...good, prompt: "  " },
      { ...good, prompt: 7 },
      { ...good, panel: [] },
      { ...good, panel: "codex" },
      { ...good, panel: [{ tag: "gemini" }] },
      { ...good, panel: [{ tag: "codex", model: 5 }] },
      { ...good, panel: [{ tag: "codex", model: " " }] },
      { ...good, panel: [null] },
    ]) {
      expect(readPendingFusionSynthesis(withPending(bad))).toBeNull();
    }
  });
});

describe("withPendingFusionSynthesis", () => {
  test("puts a saved panel after the request and tells the parent not to rerun its agents", () => {
    const prompt = withPendingFusionSynthesis("saved proposals", "@codex Selected: Continue");
    // The request keeps leading: a Studio preamble stays first, a Fusion request keeps its leading tags.
    expect(prompt.startsWith("@codex Selected: Continue\n")).toBe(true);
    expect(prompt).toContain("Do not run\nthose agents again.");
    expect(prompt.endsWith("<saved_agent_fusion_proposals>\nsaved proposals\n</saved_agent_fusion_proposals>")).toBe(
      true,
    );
  });

  test("leaves the prompt alone when nothing is saved", () => {
    expect(withPendingFusionSynthesis(null, "hello")).toBe("hello");
    expect(withPendingFusionSynthesis(undefined, "hello")).toBe("hello");
    expect(withPendingFusionSynthesis("", "hello")).toBe("hello");
  });
});

describe("isParentModelOutput", () => {
  test("counts only the parent model's own output or a billed inference as having read the prompt", () => {
    const read: NormalizedEvent[] = [
      { type: "message", role: "assistant", text: "combined" },
      { type: "message.delta", messageId: "m1", textDelta: "com" },
      { type: "thinking", text: "weighing proposals" },
      { type: "tool_use", toolName: "Write", toolUseId: "t1", input: {} },
      { type: "usage.delta", usage: { inputTokens: 10, outputTokens: 1 } },
    ];
    const notRead: NormalizedEvent[] = [
      { type: "session.started", provider: "claude", providerSessionId: "s" },
      { type: "session.error", message: "usage limit", recoverable: false },
      { type: "session.completed" },
      { type: "progress" },
      { type: "usage.delta", usage: { inputTokens: 0, outputTokens: 0 } },
      { type: "usage.delta", usage: {} },
      { type: "message", role: "user", text: "echo" },
      { type: "message", role: "assistant", text: "a child", subagentId: "child-1" },
      { type: "tool_use", toolName: "Read", toolUseId: "t2", input: {}, subagentId: "child-1" },
    ];
    expect(read.map(isParentModelOutput)).toEqual(read.map(() => true));
    expect(notRead.map(isParentModelOutput)).toEqual(notRead.map(() => false));
  });
});
