import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentSessionStatus, TaskSessionResponse } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { buildVersions, latestVersionNumber } from "../../test-utils/legacy-session-versions";
import { type AgentRunStats, buildAgentRunStats, countEnvelopes } from "../agent-run-stats";
import { buildContextWindowStats } from "../context-window-stats";
import {
  buildDurableAgentRunStats,
  buildDurableContextWindowStats,
  compactionEligibleMessageCount,
  conversationHeadSeq,
  hasDurableAgentTurn,
  latestUsageFor,
  liveFromSeqFor,
  liveVersionCount,
  newestEligibleMessageSeq,
  PENDING_RESUME_POINT,
  resumePointFor,
  resumeSeqFor,
  SETTLED_REPLAY_SEQS,
  versionPathFor,
  withoutLiveOwnedRows,
} from "../session-durable-facts";

const SESSION_ID = "session-a";
const START = Date.parse("2026-10-23T12:00:00.000Z");

describe("session durable facts", () => {
  test("keeps all 37 version numbers and paths identical when durable rows stop at an arbitrary head", () => {
    const envelopes: AgentEventEnvelope[] = [];
    let seq = 0;
    for (let version = 1; version <= 37; version += 1) {
      seq += 1;
      envelopes.push(messageEnvelope(seq, "user", `Request ${version}`, version % 9 === 0 ? `sub-${version}` : null));
      seq += 1;
      envelopes.push(fileEnvelope(seq, `site/version-${version}.html`));
      if (version % 6 === 0) {
        seq += 1;
        envelopes.push(fileEnvelope(seq, `site/version-${version}.css`));
      }
    }

    const fullVersions = buildVersions(envelopes);
    const durableCount = 21;
    const durableVersions: TaskSessionResponse["versions"] = fullVersions.slice(0, durableCount).map((version) => ({
      ordinal: version.index + 1,
      seq: version.seq,
      htmlPath: version.resolvedPath,
    }));
    const durableHead = durableVersions.at(-1)?.seq ?? 0;
    const live = envelopes.filter((envelope) => envelope.seq > durableHead);

    expect(fullVersions).toHaveLength(37);
    expect(liveVersionCount(durableCount, durableVersions, live)).toBe(latestVersionNumber(fullVersions));
    for (let version = 1; version <= 37; version += 1) {
      expect(versionPathFor(version, durableVersions, live)).toBe(fullVersions[version - 1]?.resolvedPath ?? null);
    }
  });

  test("derives the session head and running seed from the active epoch", () => {
    const items: TaskConversationItem[] = [
      item({ id: "old", epochIndex: 1, seq: 90, type: "lifecycle", status: "idle" }),
      messageItem("root", 2, 10, "user", "Start"),
      item({
        id: "tools",
        epochIndex: 2,
        seq: 11,
        type: "tool_group",
        sessionId: SESSION_ID,
        fromSeq: 11,
        toSeq: 18,
        toolNames: ["Read"],
        callCount: 1,
        thinkingCount: 1,
        subagentCount: 0,
        previews: [],
        contentTruncated: true,
      }),
      item({ id: "life", epochIndex: 2, seq: 19, type: "lifecycle", status: "running" }),
    ];

    expect(conversationHeadSeq(items, SESSION_ID)).toBe(19);
    // Nothing of this session is loaded: replay everything.
    expect(resumeSeqFor(items, "missing", "idle")).toBe(0);
    expect(resumeSeqFor([], SESSION_ID, "running")).toBe(0);
    // Turn in flight (also after a failed refresh): replay from the newest root user message.
    expect(resumeSeqFor(items, SESSION_ID, "running")).toBe(9);
    expect(resumeSeqFor(items, SESSION_ID, "queued")).toBe(9);
    // Settled, root within the cap (also after a failed refresh): the same root.
    expect(resumeSeqFor(items, SESSION_ID, "idle")).toBe(9);
    expect(resumeSeqFor(items, SESSION_ID, "error")).toBe(9);
  });

  test("caps a settled chat's replay at the newest rows, also without a loaded root user message", () => {
    const longTurn: TaskConversationItem[] = [
      messageItem("root", 2, 10, "user", "Start"),
      item({ id: "life", epochIndex: 2, seq: 500, type: "lifecycle", status: "idle" }),
    ];
    const rootless: TaskConversationItem[] = [
      messageItem("reply", 2, 30, "assistant", "Done"),
      item({ id: "life", epochIndex: 2, seq: 400, type: "lifecycle", status: "idle" }),
    ];

    expect(resumeSeqFor(longTurn, SESSION_ID, "idle")).toBe(500 - SETTLED_REPLAY_SEQS);
    // The running seed is never capped: the live turn must replay from its root.
    expect(resumeSeqFor(longTurn, SESSION_ID, "running")).toBe(9);
    expect(resumeSeqFor(rootless, SESSION_ID, "interrupted")).toBe(400 - SETTLED_REPLAY_SEQS);
    expect(resumeSeqFor([messageItem("reply", 2, 30, "assistant", "Done")], SESSION_ID, "idle")).toBe(0);
  });

  test("a settled chat's history draws up to its loaded head; a turn in flight draws live from its root", () => {
    const longTurn: TaskConversationItem[] = [
      messageItem("root", 2, 10, "user", "Start"),
      item({ id: "life", epochIndex: 2, seq: 500, type: "lifecycle", status: "idle" }),
    ];

    expect(liveFromSeqFor(longTurn, SESSION_ID, "idle")).toBe(500);
    expect(liveFromSeqFor(longTurn, SESSION_ID, "error")).toBe(500);
    // The stream still replays the newest 300 seqs below that head for lock, previews and app names.
    expect(resumeSeqFor(longTurn, SESSION_ID, "idle")).toBe(200);
    expect(liveFromSeqFor(longTurn, SESSION_ID, "running")).toBe(9);
    expect(liveFromSeqFor(longTurn, SESSION_ID, null)).toBe(0);
    expect(liveFromSeqFor([], SESSION_ID, "idle")).toBe(0);
  });

  test("a turn whose root user message is outside the loaded page replays from that root, never from the head", () => {
    const items: TaskConversationItem[] = [
      messageItem("reply", 2, 30, "assistant", "Still working"),
      item({ id: "life", epochIndex: 2, seq: 31, type: "lifecycle", status: "running" }),
    ];

    // `/session` names the newest root user message (its newest version's seq).
    expect(resumePointFor(items, SESSION_ID, "running", 10)).toEqual({ afterSeq: 9, liveFromSeq: 9 });
    // Nothing names it: replay everything, heavy but the live turn still draws.
    expect(resumePointFor(items, SESSION_ID, "running")).toEqual({ afterSeq: 0, liveFromSeq: 0 });
    // A loaded root newer than the one `/session` saw wins.
    expect(resumeSeqFor([messageItem("root", 2, 20, "user", "Go"), ...items], SESSION_ID, "running", 10)).toBe(19);
    // A settled chat keeps its capped window.
    expect(resumeSeqFor(items, SESSION_ID, "idle", 10)).toBe(0);
  });

  test("the stream never resumes above the seq the history draws up to, in any branch", () => {
    const withRoot: TaskConversationItem[] = [
      messageItem("root", 2, 10, "user", "Start"),
      item({ id: "life", epochIndex: 2, seq: 500, type: "lifecycle", status: "idle" }),
    ];
    const rootless: TaskConversationItem[] = [
      messageItem("reply", 2, 30, "assistant", "Done"),
      item({ id: "life", epochIndex: 2, seq: 400, type: "lifecycle", status: "idle" }),
    ];
    const statuses: (AgentSessionStatus | null)[] = [
      "idle",
      "interrupted",
      "error",
      "archived",
      "queued",
      "running",
      "awaiting_user",
      null,
    ];
    // A failed refresh keeps whatever the page holds, so it is one of these item sets too.
    for (const items of [withRoot, rootless, []]) {
      for (const status of statuses) {
        const point = resumePointFor(items, SESSION_ID, status);
        expect(point.afterSeq).toBeLessThanOrEqual(point.liveFromSeq);
      }
    }
    expect(PENDING_RESUME_POINT.afterSeq).toBeLessThanOrEqual(PENDING_RESUME_POINT.liveFromSeq);
  });

  test("history hides the live session's rows after liveFromSeq except user prompts, and other sessions' rows", () => {
    const group = (id: string, epochIndex: number, sessionId: string, fromSeq: number, toSeq: number) =>
      item({
        id,
        epochIndex,
        seq: fromSeq,
        type: "tool_group",
        sessionId,
        fromSeq,
        toSeq,
        toolNames: ["Read"],
        callCount: 1,
        thinkingCount: 0,
        subagentCount: 0,
        previews: [],
        contentTruncated: true,
      });
    const items: TaskConversationItem[] = [
      group("old-session-group", 1, "session-old", 20, 25),
      messageItem("root", 2, 10, "user", "Start"),
      group("owned-group", 2, SESSION_ID, 11, 14),
      messageItem("owned-reply", 2, 15, "assistant", "Done"),
      messageItem("follow-up", 2, 16, "user", "And more"),
    ];

    expect(withoutLiveOwnedRows(items, SESSION_ID, 9).map((entry) => entry.id)).toEqual([
      "old-session-group",
      "root",
      "follow-up",
    ]);
    expect(withoutLiveOwnedRows(items, SESSION_ID, 15)).toBe(items);
    expect(withoutLiveOwnedRows(items, "missing", 0)).toBe(items);
  });

  test("REST rows and replayed rows overlapping after the seed count once in run stats and versions", () => {
    const full: AgentEventEnvelope[] = [
      messageEnvelope(1, "user", "First"),
      toolEnvelope(2),
      messageEnvelope(3, "assistant", "One"),
      fileEnvelope(4, "site/one.html"),
      lifecycleEnvelope(5, "idle", { inputTokens: 10 }),
      messageEnvelope(6, "user", "Second"),
      thinkingEnvelope(7),
      messageEnvelope(8, "assistant", "Two"),
      fileEnvelope(9, "site/two.html"),
      lifecycleEnvelope(10, "idle", { inputTokens: 20 }),
    ];
    const items = full.map(envelopeToItem);
    const seed = resumeSeqFor(items, SESSION_ID, "idle");
    const replayed = full.filter((row) => row.seq > seed);
    const versions: TaskSessionResponse["versions"] = [
      { ordinal: 1, seq: 1, htmlPath: "site/one.html" },
      { ordinal: 2, seq: 6, htmlPath: "site/two.html" },
    ];
    const runCounts = { ...countEnvelopes(full), throughSeq: 10, startedAt: null, endedAt: null };

    expect(seed).toBe(5);
    expect(replayed.map((row) => row.seq)).toEqual([6, 7, 8, 9, 10]);
    const stats = buildDurableAgentRunStats(items, SESSION_ID, replayed, null, null, "idle", runCounts);
    const reference = buildAgentRunStats(full);
    expect([stats.toolCount, stats.messageCount, stats.fileCount, stats.thinkingCount]).toEqual([
      reference.toolCount,
      reference.messageCount,
      reference.fileCount,
      reference.thinkingCount,
    ]);
    expect(buildDurableAgentRunStats(items, SESSION_ID, replayed, null, null, "idle", null).toolCount).toBe(1);
    expect(liveVersionCount(2, versions, replayed)).toBe(2);
    expect([1, 2].map((version) => versionPathFor(version, versions, replayed))).toEqual([
      "site/one.html",
      "site/two.html",
    ]);
  });

  test("matches full-envelope run and context builders when durable items plus live rows cover the same transcript", () => {
    const full = [
      messageEnvelope(1, "user", "Build a compact page"),
      toolEnvelope(2),
      thinkingEnvelope(3),
      messageEnvelope(4, "assistant", "Done", null, "claude-sonnet-5"),
      fileEnvelope(5, "site/index.html"),
      lifecycleEnvelope(6, "idle", {
        model: "claude-sonnet-5",
        inputTokens: 1200,
        outputTokens: 80,
        reasoningTokens: 20,
        cacheReadInputTokens: 400,
        costUsd: 0.42,
      }),
    ];
    const items: TaskConversationItem[] = [
      messageItem("e-1", 1, 1, "user", "Build a compact page"),
      item({
        id: "group",
        epochIndex: 1,
        seq: 2,
        type: "tool_group",
        sessionId: SESSION_ID,
        fromSeq: 2,
        toSeq: 3,
        toolNames: ["Read"],
        callCount: 1,
        thinkingCount: 1,
        subagentCount: 0,
        previews: [],
        contentTruncated: true,
      }),
      messageItem("e-4", 1, 4, "assistant", "Done", "claude-sonnet-5"),
      item({
        id: "e-5",
        epochIndex: 1,
        seq: 5,
        type: "file",
        sourceSessionId: SESSION_ID,
        path: "site/index.html",
        size: 100,
        mimeType: "text/html",
        deletedAt: null,
      }),
    ];
    const live = [full[5] as AgentEventEnvelope];
    const usage = {
      model: "claude-sonnet-5",
      inputTokens: 1200,
      outputTokens: 80,
      reasoningTokens: 20,
      cacheReadInputTokens: 400,
    };

    expect(buildDurableAgentRunStats(items, SESSION_ID, live, usage, 0.42, "idle", null)).toEqual(
      buildAgentRunStats(full),
    );

    const contextFull = [full[0] as AgentEventEnvelope, full[3] as AgentEventEnvelope, full[5] as AgentEventEnvelope];
    // Without a measured context size this is base's `buildContextWindowStats(full transcript)`, field for field.
    expect(
      buildDurableContextWindowStats(items, SESSION_ID, live, "claude", usage, null, null, { systemOverheadTokens: 0 }),
    ).toEqual(buildContextWindowStats(contextFull, "claude", { systemOverheadTokens: 0 }));
  });

  describe("context headline", () => {
    const options = { systemOverheadTokens: 0, maxTokens: 200_000 };
    const usageOf = (
      usage: NonNullable<Extract<AgentEventEnvelope["content"], { type: "lifecycle" }>["usage"]>,
    ): NonNullable<NonNullable<TaskSessionResponse["contextWindow"]>["latestUsage"]> => ({
      model: usage.model ?? null,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? null,
      reasoningTokens: usage.reasoningTokens ?? null,
      cacheReadInputTokens: usage.cacheReadInputTokens ?? null,
    });

    test("a cached Claude request: the measured request context, not the turn's 12 uncached input tokens", () => {
      const usage = { model: "claude-sonnet-5", inputTokens: 12, outputTokens: 80, cacheReadInputTokens: 94_000 };
      const full = [
        messageEnvelope(1, "user", "Build a compact page"),
        messageEnvelope(2, "assistant", "Done"),
        lifecycleEnvelope(3, "idle", usage),
      ];
      const items = full.slice(0, 2).map(envelopeToItem);
      const reference = buildContextWindowStats(full, "claude", options);

      const stats = buildDurableContextWindowStats(
        items,
        SESSION_ID,
        [],
        "claude",
        usageOf(usage),
        null,
        95_000,
        options,
      );
      expect(stats?.usedTokens).toBe(95_000);
      expect([stats?.usedLabel, stats?.percentLabel, stats?.tone]).toEqual(["95.0k", "47.5%", "neutral"]);
      // "Latest usage" and the segments read exactly as base's full-transcript stats.
      expect(stats?.latestUsage).toEqual(reference?.latestUsage ?? null);
      expect(stats?.latestUsage?.inputTokens).toBe(12);
      expect(stats?.segments).toEqual(reference?.segments ?? []);
      // No measured size (Cursor, or nothing measured since the last compaction): base's estimate.
      expect(
        buildDurableContextWindowStats(items, SESSION_ID, [], "claude", usageOf(usage), null, null, options),
      ).toEqual(reference);
    });

    test("a multi-call turn: the last request's context, not the input summed over the turn's calls", () => {
      const usage = { model: "claude-sonnet-5", inputTokens: 300_000, outputTokens: 900 };
      const full = [
        messageEnvelope(1, "user", "Research and build"),
        toolEnvelope(2),
        messageEnvelope(3, "assistant", "Built"),
        lifecycleEnvelope(4, "idle", usage),
      ];
      const items = [full[0], full[2]].map((row) => envelopeToItem(row as AgentEventEnvelope));

      const stats = buildDurableContextWindowStats(
        items,
        SESSION_ID,
        [],
        "claude",
        usageOf(usage),
        null,
        104_000,
        options,
      );
      expect(stats?.usedTokens).toBe(104_000);
      expect(stats?.percentLabel).toBe("52.0%");
      expect(stats?.latestUsage?.inputTokens).toBe(300_000);
    });

    test("after a live compaction the older measurement is stale: the estimate over the new boundary is the headline", () => {
      const usage = { model: "claude-sonnet-5", inputTokens: 40, outputTokens: 10 };
      const durableCompaction = {
        seq: 10,
        compactedThroughSeq: 8,
        trigger: "manual" as const,
        requestId: null,
        summary: "Earlier work was compacted.",
        metrics: null,
        createdAt: new Date(START + 10_000).toISOString(),
      };
      const liveBoundary = envelope(20, {
        type: "compact_boundary",
        compactedThroughSeq: 18,
        trigger: "auto",
        summary: "Everything through the logo pass was compacted again.",
      });
      const full = [
        messageEnvelope(1, "user", "Start"),
        envelope(10, {
          type: "compact_boundary",
          compactedThroughSeq: 8,
          trigger: "manual",
          summary: durableCompaction.summary,
        }),
        messageEnvelope(12, "user", "Make the logo bigger"),
        messageEnvelope(15, "assistant", "Logo updated"),
        liveBoundary,
        messageEnvelope(21, "user", "Now the footer"),
        lifecycleEnvelope(22, "idle", usage),
      ];
      const items = [full[2], full[3]].map((row) => envelopeToItem(row as AgentEventEnvelope));
      const live = full.slice(4);

      const stats = buildDurableContextWindowStats(
        items,
        SESSION_ID,
        live,
        "claude",
        usageOf(usage),
        durableCompaction,
        150_000,
        options,
      );
      expect(stats).toEqual(buildContextWindowStats(full, "claude", options));
      // Before that live compaction the measurement (recorded after the durable one) is the headline.
      expect(
        buildDurableContextWindowStats(
          items,
          SESSION_ID,
          [],
          "claude",
          usageOf(usage),
          durableCompaction,
          150_000,
          options,
        )?.usedTokens,
      ).toBe(150_000);
    });
  });

  test("a live usage newer than /session's counted seq wins", () => {
    const durable = {
      model: "a",
      inputTokens: 100,
      outputTokens: null,
      reasoningTokens: null,
      cacheReadInputTokens: null,
    };
    const live = [
      lifecycleEnvelope(8, "idle", { model: "a", inputTokens: 90 }),
      lifecycleEnvelope(12, "running", { model: "b", inputTokens: 300, outputTokens: 7 }),
      lifecycleEnvelope(11, "idle", { model: "a", inputTokens: 200 }),
    ];

    expect(latestUsageFor(durable, live, 12)).toBe(durable);
    expect(latestUsageFor(durable, live.slice(0, 1), 10)).toBe(durable);
    expect(latestUsageFor(durable, live, 10)).toEqual({
      model: "b",
      inputTokens: 300,
      outputTokens: 7,
      reasoningTokens: null,
      cacheReadInputTokens: null,
    });
    expect(latestUsageFor(null, live.slice(0, 1), null)?.inputTokens).toBe(90);
    expect(latestUsageFor(durable, [], null)).toBe(durable);
  });

  test("a durable version without an html path takes the live write up to the next version", () => {
    const versions: TaskSessionResponse["versions"] = [
      { ordinal: 1, seq: 1, htmlPath: "site/one.html" },
      { ordinal: 2, seq: 6, htmlPath: null },
    ];
    const live = [
      fileEnvelope(7, "site/late.html"),
      messageEnvelope(9, "user", "Third"),
      fileEnvelope(10, "site/three.html"),
    ];

    expect(versionPathFor(2, versions, live)).toBe("site/late.html");
    expect(versionPathFor(3, versions, live)).toBe("site/three.html");
    expect(versionPathFor(2, versions, [])).toBeNull();
  });

  test("the newest eligible message seq ignores earlier pages and empty rows", () => {
    const page = [messageItem("a", 1, 40, "user", "Latest"), messageItem("b", 1, 41, "assistant", "  ")];
    const earlier = [messageItem("c", 1, 3, "user", "Older"), ...page];

    expect(newestEligibleMessageSeq(page, SESSION_ID, [])).toBe(40);
    expect(newestEligibleMessageSeq(earlier, SESSION_ID, [])).toBe(40);
    expect(newestEligibleMessageSeq(earlier, SESSION_ID, [messageEnvelope(42, "user", "New")])).toBe(42);
    expect(newestEligibleMessageSeq(earlier, null, [])).toBe(0);
  });

  test("counts loaded and live messages after the newest compaction without duplicates", () => {
    const items: TaskConversationItem[] = [
      messageItem("before", 1, 2, "user", "Before"),
      item({
        id: "compact",
        epochIndex: 1,
        seq: 5,
        type: "compact_marker",
        compactedThroughSeq: 3,
        trigger: "manual",
      }),
      messageItem("after", 1, 6, "assistant", "After"),
      messageItem("duplicate", 1, 7, "user", "Live too"),
    ];
    const live = [
      messageEnvelope(7, "user", "Live too", null, undefined, "duplicate"),
      messageEnvelope(8, "assistant", "Newest"),
    ];

    expect(compactionEligibleMessageCount(items, SESSION_ID, live)).toBe(3);
  });

  test("uses the durable compaction receipt while estimating Chat from post-compaction messages", () => {
    const items = [messageItem("after", 1, 12, "user", "Continue from the recap")];
    const stats = buildDurableContextWindowStats(
      items,
      SESSION_ID,
      [],
      "claude",
      null,
      {
        seq: 10,
        compactedThroughSeq: 8,
        trigger: "manual",
        requestId: null,
        summary: "Earlier work was compacted.",
        metrics: null,
        createdAt: "2026-10-23T12:00:10.000Z",
      },
      null,
      { systemOverheadTokens: 0 },
      {
        kind: "eligible",
        action: "immediate",
        actionLabel: "Compact now",
        description: "Ready",
        actionDisabled: false,
        canCompact: true,
        announcement: "",
      },
    );

    expect(stats?.compaction?.latestReceipt).toMatchObject({
      boundarySeq: 10,
      summary: "Earlier work was compacted.",
      trigger: "manual",
    });
    expect(stats?.segments.find((segment) => segment.id === "chat")?.tokens).toBeGreaterThan(0);
  });
});

describe("hasDurableAgentTurn", () => {
  const counts = (toolCount: number, thinkingCount = 0, fileCount = 0): TaskSessionResponse["runCounts"] => ({
    toolCount,
    messageCount: 3,
    fileCount,
    thinkingCount,
    throughSeq: 3,
    startedAt: null,
    endedAt: null,
  });
  const peopleOnly = [messageItem("note", 1, 1, "user", "Can you check the copy?")];

  test("stays false for a chat only people have written in", () => {
    expect(hasDurableAgentTurn(peopleOnly, SESSION_ID, [], counts(0))).toBe(false);
    expect(hasDurableAgentTurn(peopleOnly, SESSION_ID, [], null)).toBe(false);
  });

  test("is true from live rows, counted agent work, or a loaded agent row", () => {
    expect(hasDurableAgentTurn(peopleOnly, SESSION_ID, [thinkingEnvelope(2)], null)).toBe(true);
    expect(hasDurableAgentTurn(peopleOnly, SESSION_ID, [], counts(1))).toBe(true);
    expect(hasDurableAgentTurn(peopleOnly, SESSION_ID, [], counts(0, 1))).toBe(true);
    expect(hasDurableAgentTurn(peopleOnly, SESSION_ID, [], counts(0, 0, 1))).toBe(true);
    expect(
      hasDurableAgentTurn([...peopleOnly, messageItem("reply", 1, 2, "assistant", "Done")], SESSION_ID, [], null),
    ).toBe(true);
    const group = item({
      id: "group",
      epochIndex: 1,
      seq: 2,
      type: "tool_group",
      sessionId: SESSION_ID,
      fromSeq: 2,
      toSeq: 4,
      toolNames: ["Read"],
      callCount: 1,
      thinkingCount: 0,
      subagentCount: 0,
      previews: [],
      contentTruncated: true,
    });
    expect(hasDurableAgentTurn([...peopleOnly, group], SESSION_ID, [], null)).toBe(true);
    const running = item({ id: "life", epochIndex: 1, seq: 2, type: "lifecycle", status: "running" });
    expect(hasDurableAgentTurn([...peopleOnly, running], SESSION_ID, [], null)).toBe(true);
    const idle = item({ id: "life", epochIndex: 1, seq: 2, type: "lifecycle", status: "idle" });
    expect(hasDurableAgentTurn([...peopleOnly, idle], SESSION_ID, [], null)).toBe(false);
  });
});

describe("whole-session run counts", () => {
  // 40 finished turns, a project-chat delivery input and deleted writes, then an open 41st turn.
  function longTranscript(): AgentEventEnvelope[] {
    const rows: AgentEventEnvelope[] = [];
    const push = (content: AgentEventEnvelope["content"], subagentId: string | null = null) =>
      rows.push(envelope(rows.length + 1, content, subagentId));
    for (let turn = 1; turn <= 41; turn += 1) {
      push({ type: "message", role: "user", text: `Turn ${turn}` });
      push({ type: "lifecycle", status: "running" });
      push({ type: "thinking", text: "Planning" });
      for (let tool = 0; tool < 3; tool += 1) {
        push(
          { type: "tool_use", toolUseId: `t-${turn}-${tool}`, toolName: "Read", input: {} },
          tool === 2 ? "sub" : null,
        );
      }
      push({
        type: "file_write",
        path: `site/${turn}.html`,
        size: 1,
        mimeType: "text/html",
        ...(turn % 5 === 0 ? { deletedAt: "2026-10-23T12:00:00.000Z" } : {}),
      });
      if (turn === 20) push({ type: "message", role: "user", text: "Posted", projectChatDeliveryDepth: 1 });
      if (turn === 41) break;
      push({ type: "message", role: "assistant", text: `Reply ${turn}` });
      push({ type: "lifecycle", status: "idle" });
    }
    return rows;
  }

  // What `/session` answers at `throughSeq` (the server half is pinned by the worker parity test).
  function runCountsAt(rows: readonly AgentEventEnvelope[], throughSeq: number): TaskSessionResponse["runCounts"] {
    const seen = rows.filter((row) => row.seq <= throughSeq);
    const lifecycleAt = (statuses: readonly string[]) =>
      seen.findLast((row) => row.content.type === "lifecycle" && statuses.includes(row.content.status))?.createdAt ??
      null;
    const startedAt = lifecycleAt(["running"]) ?? seen[0]?.createdAt ?? null;
    const terminalAt = lifecycleAt(["idle", "interrupted", "error", "archived"]);
    return {
      ...countEnvelopes(seen),
      throughSeq,
      startedAt,
      endedAt: startedAt && terminalAt && terminalAt >= startedAt ? terminalAt : null,
    };
  }

  const pick = (stats: AgentRunStats) => ({
    toolCount: stats.toolCount,
    messageCount: stats.messageCount,
    fileCount: stats.fileCount,
    thinkingCount: stats.thinkingCount,
    startedAtLabel: stats.startedAtLabel,
    totalLabel: stats.totalLabel,
  });

  test("matches the full-transcript line for a settled chat whose loaded pages hold only the tail", () => {
    const full = longTranscript();
    const settled = [...full, envelope(full.length + 1, { type: "message", role: "assistant", text: "Done" })];
    settled.push(envelope(settled.length + 1, { type: "lifecycle", status: "idle" }));
    const tail = [messageItem("e-tail", 1, settled.length - 1, "assistant", "Done")];

    const stats = buildDurableAgentRunStats(
      tail,
      SESSION_ID,
      [],
      null,
      null,
      "idle",
      runCountsAt(settled, settled.length),
    );

    expect(pick(stats)).toEqual(pick(buildAgentRunStats(settled)));
    expect(stats.toolCount).toBe(123);
  });

  test("adds only live rows after the counted seq while a turn runs, with no double count", () => {
    const full = longTranscript();
    const rootUserSeq = full.findLast((row) => row.content.type === "message" && row.content.role === "user")?.seq ?? 0;
    // The stream replays the open turn from its root; /session was read in the middle of it.
    const live = full.filter((row) => row.seq >= rootUserSeq);
    const throughSeq = rootUserSeq + 3;

    const stats = buildDurableAgentRunStats([], SESSION_ID, live, null, null, "running", runCountsAt(full, throughSeq));

    expect(pick(stats)).toEqual(pick(buildAgentRunStats(full)));
  });

  test("counts loaded rows after the counted seq that the stream did not replay", () => {
    const full = longTranscript();
    const settled = [...full, envelope(full.length + 1, { type: "lifecycle", status: "idle" })];
    const rootUserSeq = full.findLast((row) => row.content.type === "message" && row.content.role === "user")?.seq ?? 0;
    // `/session` was read before the open turn; the page holds it; the stream replays only its last rows.
    const throughSeq = rootUserSeq - 1;
    const loaded = settled.filter((row) => row.seq > throughSeq).map(envelopeToItem);
    const live = settled.filter((row) => row.seq > rootUserSeq + 3);

    const stats = buildDurableAgentRunStats(
      loaded,
      SESSION_ID,
      live,
      null,
      null,
      "idle",
      runCountsAt(settled, throughSeq),
    );

    expect(pick(stats)).toEqual(pick(buildAgentRunStats(settled)));
  });
});

describe("run line around /session's counted seq", () => {
  const group = (id: string, fromSeq: number, toSeq: number, callCount: number): TaskConversationItem =>
    item({
      id,
      epochIndex: 1,
      seq: fromSeq,
      type: "tool_group",
      sessionId: SESSION_ID,
      fromSeq,
      toSeq,
      toolNames: ["Read"],
      callCount,
      thinkingCount: 0,
      subagentCount: 0,
      previews: [],
      contentTruncated: true,
    });
  const counted = {
    toolCount: 100,
    messageCount: 10,
    fileCount: 0,
    thinkingCount: 0,
    throughSeq: 50,
    startedAt: null,
    endedAt: null,
  };
  const toolCount = (items: TaskConversationItem[], live: AgentEventEnvelope[] = []) =>
    buildDurableAgentRunStats(items, SESSION_ID, live, null, null, "idle", counted).toolCount;

  test("a loaded tool group counts whole after the counted seq, not at all before it, and not when it straddles it", () => {
    expect(toolCount([messageItem("m", 1, 1, "user", "Go"), group("after", 51, 60, 4)])).toBe(104);
    expect(toolCount([messageItem("m", 1, 1, "user", "Go"), group("before", 40, 50, 4)])).toBe(100);
    // 45..55 has no per-row seqs, so the rows after 50 cannot be told apart: documented undercount.
    expect(toolCount([messageItem("m", 1, 1, "user", "Go"), group("straddle", 45, 55, 4)])).toBe(100);
  });

  test("a project-chat delivery's turn input after the counted seq is not a message", () => {
    const delivery = envelope(51, { type: "message", role: "user", text: "Posted", projectChatDeliveryDepth: 1 });
    const note = envelope(52, { type: "message", role: "assistant", text: "Posted from another chat" });
    const stats = buildDurableAgentRunStats([], SESSION_ID, [delivery, note], null, null, "idle", counted);

    expect(stats.messageCount).toBe(11);
  });
});

function envelope(
  seq: number,
  content: AgentEventEnvelope["content"],
  subagentId: string | null = null,
  id = `e-${seq}`,
): AgentEventEnvelope {
  return {
    id,
    sessionId: SESSION_ID,
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId,
    createdAt: new Date(START + seq * 1000).toISOString(),
  } as AgentEventEnvelope;
}

function messageEnvelope(
  seq: number,
  role: "user" | "assistant",
  text: string,
  subagentId: string | null = null,
  model?: string,
  id?: string,
): AgentEventEnvelope {
  return envelope(seq, { type: "message", role, text, ...(model ? { model } : {}) }, subagentId, id);
}

function fileEnvelope(seq: number, path: string): AgentEventEnvelope {
  return envelope(seq, { type: "file_write", path, size: 100, mimeType: "text/html" });
}

function toolEnvelope(seq: number): AgentEventEnvelope {
  return envelope(seq, { type: "tool_use", toolUseId: "tool-1", toolName: "Read", input: {} });
}

function thinkingEnvelope(seq: number): AgentEventEnvelope {
  return envelope(seq, { type: "thinking", text: "Checking" });
}

function lifecycleEnvelope(
  seq: number,
  status: AgentSessionStatus,
  usage: NonNullable<Extract<AgentEventEnvelope["content"], { type: "lifecycle" }>["usage"]>,
): AgentEventEnvelope {
  return envelope(seq, { type: "lifecycle", status, usage });
}

function item<T extends Omit<TaskConversationItem, "createdAt">>(value: T): TaskConversationItem {
  return { ...value, createdAt: new Date(START + value.seq * 1000).toISOString() } as TaskConversationItem;
}

function envelopeToItem(row: AgentEventEnvelope): TaskConversationItem {
  const content = row.content;
  const base = { id: row.id, epochIndex: 1, seq: row.seq };
  switch (content.type) {
    case "message":
      return messageItem(row.id, 1, row.seq, content.role, content.text);
    case "file_write":
      return item({
        ...base,
        type: "file",
        sourceSessionId: SESSION_ID,
        path: content.path,
        size: content.size,
        mimeType: content.mimeType,
        deletedAt: null,
      });
    case "lifecycle":
      return item({ ...base, type: "lifecycle", status: content.status });
    default:
      return item({
        ...base,
        id: `group-${row.seq}`,
        type: "tool_group",
        sessionId: SESSION_ID,
        fromSeq: row.seq,
        toSeq: row.seq,
        toolNames: ["Read"],
        callCount: content.type === "tool_use" ? 1 : 0,
        thinkingCount: content.type === "thinking" ? 1 : 0,
        subagentCount: 0,
        previews: [],
        contentTruncated: true,
      });
  }
}

function messageItem(
  id: string,
  epochIndex: number,
  seq: number,
  role: "user" | "assistant",
  text: string,
  model: string | null = null,
): TaskConversationItem {
  return item({ id, epochIndex, seq, type: "message", sourceSessionId: SESSION_ID, role, text, model });
}
