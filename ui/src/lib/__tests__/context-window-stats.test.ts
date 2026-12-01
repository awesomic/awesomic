import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope } from "@/api/agent-session";
import {
  buildContextCompactionReceipts,
  buildContextWindowStats,
  contextWindowMaxTokensForModel,
  contextWindowMaxTokensForProvider,
  contextWindowPricingThresholdForModel,
  estimateContextTokensFromEnvelopes,
  formatContextTokenCount,
  resolveLoadedSessionSkills,
  shouldShowContextWindowStats,
} from "../context-window-stats";

function envelope(
  content: AgentEventEnvelope["content"],
  seq = 1,
  createdAt = "2026-07-27T08:00:00.000Z",
): Pick<AgentEventEnvelope, "content" | "seq" | "createdAt"> {
  return { content, seq, createdAt };
}

describe("context-window-stats", () => {
  test("builds a stable deduped union of persisted and explicit user-message skills", () => {
    const skills = resolveLoadedSessionSkills(
      [
        envelope({
          type: "message",
          role: "user",
          text: "Use these",
          skills: [
            { id: "skill-1", slug: "ship-loop", name: "Old display name" },
            { id: "skill-3", slug: "visual-review", name: "Visual review" },
            { id: "skill-4", slug: "humanize", name: "Humanize" },
          ],
        }),
        envelope(
          {
            type: "message",
            role: "assistant",
            text: "Not an explicit user selection",
            skills: [{ id: "skill-5", slug: "assistant-only", name: "Assistant only" }],
          },
          2,
        ),
      ],
      [
        { id: "skill-1", slug: "ship-loop", name: "Ship loop" },
        { id: "skill-2", slug: "visual-review", name: "Visual QA" },
      ],
    );

    expect(skills).toEqual([
      { id: "skill-1", slug: "ship-loop", name: "Ship loop" },
      { id: "skill-2", slug: "visual-review", name: "Visual QA" },
      { id: "skill-4", slug: "humanize", name: "Humanize" },
    ]);
  });

  test("returns no loaded skills when neither source has evidence", () => {
    expect(resolveLoadedSessionSkills([], [])).toEqual([]);
  });

  test("formats compact token counts like the context card", () => {
    expect(formatContextTokenCount(137_300)).toBe("137.3k");
    expect(formatContextTokenCount(258_400)).toBe("258.4k");
    expect(formatContextTokenCount(1_000_000)).toBe("1.0M");
    expect(formatContextTokenCount(1_050_000)).toBe("1.05M");
    expect(formatContextTokenCount(10_798_976)).toBe("10.8M");
    expect(formatContextTokenCount(940)).toBe("940");
  });

  test("uses provider-specific context windows", () => {
    expect(contextWindowMaxTokensForProvider("codex")).toBe(258_400);
    expect(contextWindowMaxTokensForProvider("opencode")).toBe(1_000_000);
    expect(contextWindowMaxTokensForProvider("claude")).toBe(200_000);
  });

  test("opts the [1m] Claude model into the million-token window", () => {
    expect(contextWindowMaxTokensForModel("claude-opus-4-8[1m]", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-opus-5", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-sonnet-5", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-fable-5", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-fable-5-1", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-fable-5-2", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-sonnet-4-6", "claude")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("claude-haiku-4-5", "claude")).toBe(200_000);
    expect(contextWindowMaxTokensForModel("gpt-6-astra", "codex")).toBe(1_050_000);
    expect(contextWindowMaxTokensForModel("gpt-5.5", "codex")).toBe(1_050_000);
    expect(contextWindowMaxTokensForModel("gpt-5.6-sol", "codex")).toBe(1_050_000);
    expect(contextWindowMaxTokensForModel("gpt-5.6-terra", "codex")).toBe(1_050_000);
    expect(contextWindowMaxTokensForModel("gpt-6.1-terra", "codex")).toBe(1_050_000);
    expect(contextWindowMaxTokensForModel("gpt-5.6-luna", "codex")).toBe(1_050_000);
    expect(contextWindowMaxTokensForModel("gpt-5-codex", "codex")).toBe(400_000);
    expect(contextWindowMaxTokensForModel("gpt-5.3-codex", "codex")).toBe(400_000);
    expect(contextWindowMaxTokensForModel("z-ai/glm-5.2", "opencode")).toBe(1_000_000);
    expect(contextWindowMaxTokensForModel("moonshotai/kimi-k3", "opencode")).toBe(1_048_576);
    expect(contextWindowPricingThresholdForModel("gpt-6-astra")).toBe(272_000);
    expect(contextWindowPricingThresholdForModel("gpt-5.5")).toBe(272_000);
    expect(contextWindowPricingThresholdForModel("gpt-5.6-sol")).toBe(272_000);
    expect(contextWindowPricingThresholdForModel("gpt-5.6-terra")).toBe(272_000);
    expect(contextWindowPricingThresholdForModel("gpt-6.1-terra")).toBe(272_000);
    expect(contextWindowPricingThresholdForModel("gpt-5.6-luna")).toBe(272_000);
  });

  test("estimates text payloads with deterministic overheads", () => {
    const used = estimateContextTokensFromEnvelopes(
      [
        envelope({ type: "message", role: "user", text: "a".repeat(400) }),
        envelope({ type: "thinking", text: "b".repeat(200) }, 2),
      ],
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 10, charsPerToken: 4 },
    );

    expect(used).toBe(170);
  });

  test("does not build display stats before there is transcript evidence", () => {
    expect(buildContextWindowStats([], "codex")).toBeNull();
    expect(buildContextWindowStats([envelope({ type: "lifecycle", status: "running" })], "codex")).toBeNull();
  });

  test("estimates non-text payload families without dropping nested content", () => {
    const used = estimateContextTokensFromEnvelopes(
      [
        envelope({ type: "tool_use", toolName: "Read", toolUseId: "tool-1", input: { file: "design.md" } }),
        envelope({ type: "tool_result", toolUseId: "tool-1", output: "result", isError: false }, 2),
        envelope(
          {
            type: "agent_question",
            questionId: "q1",
            header: "Mode",
            question: "Pick",
            options: [{ id: "a", label: "A", description: "Alpha" }],
            multiSelect: false,
            allowFreeText: true,
            status: "pending",
            freeText: "note",
          },
          3,
        ),
        envelope(
          {
            type: "agent_answer",
            questionId: "q1",
            selectedOptionIds: ["a"],
            selectedOptions: [{ id: "a", label: "A", description: "Alpha" }],
            freeText: "note",
            text: "A",
          },
          4,
        ),
        envelope({ type: "file_write", path: "index.html", size: 123, mimeType: "text/html" }, 5),
        envelope({ type: "sub_agent", kind: "started", agentName: "Research", subagentId: "sub-1" }, 6),
        envelope({ type: "error", message: "Boom", recoverable: true }, 7),
        envelope({ type: "lifecycle", status: "running" }, 8),
      ],
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 1 },
    );

    // tool_use input is now routed through the large-blob-aware estimator
    // (Fix D) instead of a raw JSON.stringify, so the structural-overhead model
    // counts the `{ file: "design.md" }` object as 23 chars (toolName 4 +
    // object 19) rather than 24 — one fewer token at charsPerToken=1.
    expect(used).toBe(110);
  });

  test("omits raw binary tool-result blobs from the transcript estimate", () => {
    const stats = buildContextWindowStats(
      [
        envelope({
          type: "tool_result",
          toolUseId: "tool-1",
          output: { content: [{ type: "image", data: `/9j/${"A".repeat(12_000)}`, mimeType: "image/jpeg" }] },
          isError: false,
        }),
      ],
      "codex",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 4, maxTokens: 1_050_000 },
    );

    expect(stats?.usedTokens).toBeLessThan(100);
    expect(stats?.omittedToolResultCount).toBe(1);
    expect(stats?.omittedToolResultTokens).toBeGreaterThan(3_000);
    expect(stats?.omittedToolResultLabel).toBe("3.0k");
  });

  test("omits raw binary tool_use input blobs from the transcript estimate", () => {
    const stats = buildContextWindowStats(
      [
        envelope({
          type: "tool_use",
          toolName: "mcp__imagegen__edit_image",
          toolUseId: "tool-1",
          input: { image: { data: `/9j/${"A".repeat(12_000)}`, mimeType: "image/jpeg" } },
        }),
      ],
      "codex",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 4, maxTokens: 1_050_000 },
    );

    expect(stats?.usedTokens).toBeLessThan(100);
    expect(stats?.omittedToolResultCount).toBe(1);
    expect(stats?.omittedToolResultTokens).toBeGreaterThan(3_000);
  });

  test("surfaces latest billed provider usage separately from the transcript estimate", () => {
    const stats = buildContextWindowStats(
      [
        envelope({ type: "message", role: "user", text: "a".repeat(400) }, 1),
        envelope(
          {
            type: "lifecycle",
            status: "idle",
            usage: {
              model: "gpt-5.5",
              inputTokens: 988_165,
              outputTokens: 76_608,
              reasoningTokens: 22_194,
              cacheReadInputTokens: 10_798_976,
            },
          },
          2,
        ),
      ],
      "codex",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 4, maxTokens: 1_050_000 },
    );

    expect(stats).toMatchObject({
      usedTokens: 100,
      latestUsage: {
        model: "gpt-5.5",
        maxTokens: 1_050_000,
        maxLabel: "1.05M",
        inputTokens: 988_165,
        inputLabel: "988.2k",
        inputPercentLabel: "94.1%",
        outputLabel: "76.6k",
        reasoningLabel: "22.2k",
        cacheReadInputLabel: "10.8M",
      },
      pricingThreshold: {
        label: "OpenAI long-context pricing",
        tokens: 272_000,
        tokenLabel: "272.0k",
        active: true,
      },
    });
  });

  test("uses the persisted lifecycle model for last-turn usage percent", () => {
    const stats = buildContextWindowStats(
      [
        envelope({ type: "message", role: "user", text: "check this" }, 1),
        envelope(
          {
            type: "lifecycle",
            status: "idle",
            usage: {
              model: "gpt-5.5",
              inputTokens: 390_200,
            },
          },
          2,
        ),
      ],
      "codex",
      {
        systemOverheadTokens: 0,
        perEnvelopeOverheadTokens: 0,
        charsPerToken: 4,
        maxTokens: 258_400,
        modelId: "gpt-5.3-codex",
      },
    );

    expect(stats?.maxTokens).toBe(258_400);
    expect(stats?.latestUsage).toMatchObject({
      model: "gpt-5.5",
      maxTokens: 1_050_000,
      maxLabel: "1.05M",
      inputLabel: "390.2k",
      inputPercentLabel: "37.2%",
    });
    expect(stats?.pricingThreshold).toMatchObject({
      label: "OpenAI long-context pricing",
      active: true,
    });
  });

  test("infers Claude context windows from persisted lifecycle model ids", () => {
    const stats = buildContextWindowStats(
      [
        envelope({ type: "message", role: "user", text: "check this" }, 1),
        envelope(
          {
            type: "lifecycle",
            status: "idle",
            usage: {
              model: "claude-haiku-4-5-20251001",
              inputTokens: 20,
            },
          },
          2,
        ),
      ],
      "codex",
      {
        systemOverheadTokens: 0,
        perEnvelopeOverheadTokens: 0,
        charsPerToken: 4,
        maxTokens: 1_050_000,
        modelId: "gpt-5.5",
      },
    );

    expect(stats?.latestUsage).toMatchObject({
      model: "claude-haiku-4-5-20251001",
      maxTokens: 200_000,
      maxLabel: "200.0k",
      inputLabel: "20",
      inputPercentLabel: "0.0%",
    });
  });

  test("deducts DESIGN.md into its own category when present", () => {
    const stats = buildContextWindowStats(
      [envelope({ type: "message", role: "user", text: "a".repeat(400) })],
      "codex",
      {
        systemOverheadTokens: 100,
        perEnvelopeOverheadTokens: 0,
        charsPerToken: 4,
        maxTokens: 1_000,
        designMdContent: "d".repeat(200),
      },
    );

    expect(stats).toMatchObject({
      usedTokens: 250,
      usedLabel: "250",
      segments: [
        { id: "system", label: "System", tokens: 100, tokenLabel: "100", percentLabel: "10.0%" },
        { id: "chat", label: "Chat", tokens: 100, tokenLabel: "100", percentLabel: "10.0%" },
        { id: "design_md", label: "Design.md", tokens: 50, tokenLabel: "50", percentLabel: "5.0%" },
      ],
    });
    expect(stats?.segments.some((segment) => segment.id === "skills")).toBe(false);
  });

  test("only includes skills category when skill context is used", () => {
    const withoutSkills = buildContextWindowStats(
      [envelope({ type: "message", role: "user", text: "hello" })],
      "codex",
      {
        systemOverheadTokens: 0,
        perEnvelopeOverheadTokens: 0,
        charsPerToken: 1,
        maxTokens: 100,
        skillContextContent: " ",
      },
    );
    const withSkills = buildContextWindowStats([envelope({ type: "message", role: "user", text: "hello" })], "codex", {
      systemOverheadTokens: 0,
      perEnvelopeOverheadTokens: 0,
      charsPerToken: 1,
      maxTokens: 100,
      skillContextContent: ["abc", ""],
    });

    expect(withoutSkills?.segments.map((segment) => segment.label)).toEqual(["Chat"]);
    expect(withSkills?.segments.map((segment) => segment.label)).toEqual(["Chat", "Skills"]);
    expect(withSkills?.usedTokens).toBe(8);
  });

  test("builds idle workspace context stats without transcript messages", () => {
    const stats = buildContextWindowStats([], "codex", {
      systemOverheadTokens: 0,
      charsPerToken: 5,
      maxTokens: 100,
      designMdContent: "design".repeat(10),
      skillContextContent: ["skill".repeat(5), " "],
    });

    expect(stats).toMatchObject({
      usedTokens: 17,
      usedLabel: "17",
      percentLabel: "17.0%",
      segments: [
        { id: "skills", label: "Skills", tokens: 5, percentLabel: "5.0%" },
        { id: "design_md", label: "Design.md", tokens: 12, percentLabel: "12.0%" },
      ],
    });
    expect(stats?.segments.some((segment) => segment.id === "chat")).toBe(false);
  });

  test("builds display stats with capped percentage", () => {
    const stats = buildContextWindowStats(
      [envelope({ type: "message", role: "user", text: "a".repeat(400) })],
      "codex",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 4, maxTokens: 200 },
    );

    expect(stats).toMatchObject({
      usedTokens: 100,
      maxTokens: 200,
      usedLabel: "100",
      maxLabel: "200",
      percentLabel: "50.0%",
      segments: [{ id: "chat", label: "Chat", tokens: 100, tokenLabel: "100", percentLabel: "50.0%" }],
      tone: "neutral",
    });
  });

  test("sets warning and danger tones from estimated usage percentage", () => {
    const warning = buildContextWindowStats(
      [envelope({ type: "message", role: "user", text: "a".repeat(71) })],
      "claude",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 1, maxTokens: 100 },
    );
    const danger = buildContextWindowStats(
      [envelope({ type: "message", role: "user", text: "a".repeat(91) })],
      "claude",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 1, maxTokens: 100 },
    );

    expect(warning?.tone).toBe("warning");
    expect(danger?.tone).toBe("danger");
  });

  test("shows stats whenever an estimate exists", () => {
    const stats = buildContextWindowStats([envelope({ type: "message", role: "user", text: "hello" })], "codex");

    expect(shouldShowContextWindowStats(stats)).toBe(true);
    expect(shouldShowContextWindowStats(null)).toBe(false);
    expect(shouldShowContextWindowStats(undefined)).toBe(false);
  });

  test("a compact_boundary drops the pre-compaction transcript from the chat estimate", () => {
    const huge = "x".repeat(40_000);
    const withoutBoundary = buildContextWindowStats(
      [envelope({ type: "message", role: "user", text: huge })],
      "claude",
    );
    const withBoundary = buildContextWindowStats(
      [
        envelope({ type: "message", role: "user", text: huge }, 1),
        envelope({ type: "compact_boundary", summary: "short recap", compactedThroughSeq: 1, trigger: "auto" }, 2),
        envelope({ type: "message", role: "assistant", text: "ok" }, 3),
      ],
      "claude",
    );
    // The 40k-char pre-boundary message no longer occupies the window — only the
    // recap summary + the post-boundary turn count, so the estimate drops sharply.
    expect(withBoundary?.usedTokens ?? 0).toBeLessThan(withoutBoundary?.usedTokens ?? 0);
  });

  test("preserves the recent pre-boundary tail in the active meter by sequence", () => {
    const stats = buildContextWindowStats(
      [
        envelope({ type: "message", role: "user", text: "old old old" }, 1),
        envelope({ type: "message", role: "assistant", text: "tail" }, 7),
        envelope({ type: "compact_boundary", summary: "recap", compactedThroughSeq: 6, trigger: "manual" }, 10),
        envelope({ type: "message", role: "user", text: "new" }, 11),
      ],
      "claude",
      { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 1, maxTokens: 100 },
    );

    // recap + preserved pre-boundary tail + post-boundary message
    expect(stats?.usedTokens).toBe("recap".length + "tail".length + "new".length);
  });

  test("pins receipt before/after estimates to each boundary prefix and keeps active current separate", () => {
    const transcript = [
      envelope({ type: "message", role: "user", text: "aaaa" }, 1),
      envelope({ type: "message", role: "assistant", text: "bbbb" }, 2),
      envelope({ type: "compact_boundary", summary: "pppp", compactedThroughSeq: 1, trigger: "auto" }, 5),
      envelope({ type: "message", role: "user", text: "cccc" }, 6),
      envelope({ type: "message", role: "assistant", text: "eeeeeeee" }, 7),
      envelope({ type: "compact_boundary", summary: "dd", compactedThroughSeq: 6, trigger: "manual" }, 10),
      envelope({ type: "message", role: "user", text: "ffff" }, 11),
    ];
    const options = { systemOverheadTokens: 0, perEnvelopeOverheadTokens: 0, charsPerToken: 1, maxTokens: 100 };
    const receipts = buildContextCompactionReceipts(transcript, options);

    expect(receipts).toHaveLength(2);
    expect(receipts[1]).toMatchObject({
      boundarySeq: 10,
      summary: "dd",
      trigger: "manual",
      requestId: null,
      historicalBeforeTokens: 20,
      historicalAfterTokens: 10,
      historicalBeforeLabel: "20",
      historicalAfterLabel: "10",
      createdAt: "2026-07-27T08:00:00.000Z",
      metrics: null,
    });

    const withLaterMessage = buildContextCompactionReceipts(
      [...transcript, envelope({ type: "message", role: "assistant", text: "later later later" }, 12)],
      options,
    );
    expect(withLaterMessage[1]).toEqual(receipts[1]);

    const active = buildContextWindowStats(transcript, "claude", options);
    expect(active?.usedTokens).toBe(14);
  });

  test("carries server-measured boundary metrics onto the receipt untouched", () => {
    const metrics = {
      triggerTokens: 912_345,
      thresholdTokens: 900_000,
      contextWindowTokens: 1_000_000,
      model: "claude-fable-5",
    };
    const receipts = buildContextCompactionReceipts([
      envelope({ type: "message", role: "user", text: "before" }, 1),
      envelope({ type: "message", role: "assistant", text: "reply" }, 2),
      envelope({ type: "compact_boundary", summary: "recap", compactedThroughSeq: 2, trigger: "auto", metrics }, 3),
    ]);
    expect(receipts[0]?.metrics).toEqual(metrics);
  });

  test("preserves the exact opaque request id on a deferred receipt", () => {
    const requestId = "2026-07-27T08:09:10.123456Z";
    const receipts = buildContextCompactionReceipts([
      envelope({ type: "message", role: "user", text: "before" }, 1),
      envelope(
        {
          type: "compact_boundary",
          summary: "scheduled recap",
          compactedThroughSeq: 1,
          trigger: "deferred",
          requestId,
        },
        2,
      ),
    ]);

    expect(receipts[0]).toMatchObject({ trigger: "deferred", requestId });
  });

  test("does not move the active meter for typed compaction failure or expiry receipts", () => {
    const messages = Array.from({ length: 6 }, (_, index) =>
      envelope(
        {
          type: "message",
          role: "user",
          text: `message ${index + 1}`,
        },
        index + 1,
      ),
    );
    const baseline = buildContextWindowStats(messages, "codex", {
      systemOverheadTokens: 0,
      perEnvelopeOverheadTokens: 0,
    });
    const withOutcomes = buildContextWindowStats(
      [
        ...messages,
        envelope(
          {
            type: "error",
            message: "Scheduled context compaction timed out; the turn continued with existing context.",
            recoverable: true,
            code: "context_compaction_failed",
            requestId: "2026-07-27T08:00:00.000001Z",
            reason: "summary_timeout",
            turnContinued: true,
          },
          7,
        ),
        envelope(
          {
            type: "error",
            message: "Scheduled context compaction expired because the provider changed.",
            recoverable: true,
            code: "context_compaction_expired",
            requestId: "2026-07-27T08:01:00.000001Z",
            reason: "provider_changed",
            turnContinued: false,
          },
          8,
        ),
      ],
      "codex",
      {
        systemOverheadTokens: 0,
        perEnvelopeOverheadTokens: 0,
      },
    );

    expect(withOutcomes?.usedTokens).toBe(baseline?.usedTokens);
  });
});
