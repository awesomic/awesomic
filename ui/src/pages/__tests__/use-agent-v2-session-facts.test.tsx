import { afterEach, describe, expect, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope, TaskSessionResponse } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { buildAgentRunStats } from "../../lib/agent-run-stats";
import type { ContextCompactionState } from "../../lib/context-compaction-state";
import { buildVersions, latestVersionNumber } from "../../test-utils/legacy-session-versions";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const { useAgentV2SessionFacts } = await import("../use-agent-v2-session-facts");
type Facts = ReturnType<typeof useAgentV2SessionFacts>;
type FactsInput = Parameters<typeof useAgentV2SessionFacts>[0];

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_ID = "session-a";
const START = Date.parse("2026-10-23T12:00:00.000Z");
const COMPACTION_STATE: ContextCompactionState = {
  kind: "eligible",
  action: null,
  actionLabel: "Compact",
  description: "",
  actionDisabled: false,
  canCompact: true,
  announcement: "",
};

let mountedRoot: Root | null = null;
const DOM_GLOBAL_KEYS = ["document", "window", "HTMLElement"] as const;
const originalDomGlobals = new Map(
  DOM_GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
);

afterEach(() => {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  for (const key of DOM_GLOBAL_KEYS) {
    const descriptor = originalDomGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

describe("useAgentV2SessionFacts", () => {
  test("keeps comment version numbers and paths identical on a 37-version session after the stream starts at the head", () => {
    const full: AgentEventEnvelope[] = [];
    for (let version = 1; version <= 37; version += 1) {
      full.push(messageEnvelope(version * 2 - 1, "user", `Request ${version}`));
      full.push(fileEnvelope(version * 2, `site/version-${version}.html`));
    }
    const legacyVersions = buildVersions(full);
    // `/session` knows the first 30 versions; the stream carries only what came after.
    const durable: TaskSessionResponse["versions"] = legacyVersions.slice(0, 30).map((version) => ({
      ordinal: version.index + 1,
      seq: version.seq,
      htmlPath: version.resolvedPath,
    }));
    const durableHead = durable.at(-1)?.seq ?? 0;
    const live = full.filter((envelope) => envelope.seq > durableHead);

    const facts = renderFacts(input({ envelopes: live, versionCount: 30, versions: durable }));

    expect(facts().latestVersion).toBe(latestVersionNumber(legacyVersions));
    expect(facts().artifactVersion).toBe(37);
    for (let version = 1; version <= 37; version += 1) {
      expect(facts().versionPathFor(version)).toBe(legacyVersions[version - 1]?.resolvedPath ?? null);
    }

    const pinned = renderFacts(input({ envelopes: live, versionCount: 30, versions: durable, pinnedVersion: 5 }));
    expect(pinned().artifactVersion).toBe(5);
  });

  test("counts a running turn once when its rows are both loaded and replayed from the root user message", () => {
    const full = [
      messageEnvelope(1, "user", "Build a page"),
      toolEnvelope(2),
      messageEnvelope(3, "assistant", "First pass done"),
      messageEnvelope(4, "user", "Make it blue"),
      toolEnvelope(5),
      thinkingEnvelope(6),
      messageEnvelope(7, "assistant", "Working on it"),
      fileEnvelope(8, "site/index.html"),
    ];
    const items: TaskConversationItem[] = [
      messageItem(1, "user", "Build a page"),
      toolGroupItem(2, 2, 1, 0),
      messageItem(3, "assistant", "First pass done"),
      messageItem(4, "user", "Make it blue"),
      toolGroupItem(5, 6, 1, 1),
      messageItem(7, "assistant", "Working on it"),
    ];
    // Seeded at the root user message − 1: the in-flight turn replays from seq 4.
    const live = full.filter((envelope) => envelope.seq > 3);

    const stats = renderFacts(input({ items, envelopes: live, status: "running" }))().runStats;
    const legacy = buildAgentRunStats(full);

    expect({
      toolCount: stats.toolCount,
      thinkingCount: stats.thinkingCount,
      messageCount: stats.messageCount,
      fileCount: stats.fileCount,
      status: stats.status,
    }).toEqual({
      toolCount: legacy.toolCount,
      thinkingCount: legacy.thinkingCount,
      messageCount: legacy.messageCount,
      fileCount: legacy.fileCount,
      status: "running",
    });
  });

  test("reads measured usage and the compaction state into the context popover", () => {
    const facts = renderFacts(
      input({
        items: [messageItem(1, "user", "Build a page")],
        contextWindow: {
          latestUsage: {
            model: "claude-sonnet-5",
            inputTokens: 42_000,
            outputTokens: 900,
            reasoningTokens: null,
            cacheReadInputTokens: null,
          },
          latestCompaction: null,
        },
      }),
    );

    expect(facts().contextStats?.latestUsage?.inputTokens).toBe(42_000);
    expect(facts().contextStats?.compaction?.state).toBe(COMPACTION_STATE);
    expect(facts().runStats.usage?.inputTokens).toBe(42_000);
  });
});

function input(overrides: Partial<FactsInput>): FactsInput {
  return {
    items: [],
    sessionId: SESSION_ID,
    envelopes: [],
    pinnedVersion: null,
    versionCount: 0,
    versions: [],
    contextWindow: null,
    runCounts: null,
    sessionSpendUsd: null,
    status: "idle",
    model: "claude-sonnet-5-5",
    designMdContent: null,
    compactionState: COMPACTION_STATE,
    ...overrides,
  };
}

function renderFacts(value: FactsInput): () => Facts {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = createRoot(container);
  let current: Facts | null = null;
  function Probe() {
    current = useAgentV2SessionFacts(value);
    return null;
  }
  act(() => mountedRoot?.render(<Probe />));
  return () => {
    if (!current) throw new Error("hook did not render");
    return current;
  };
}

function envelope(seq: number, content: AgentEventEnvelope["content"]): AgentEventEnvelope {
  return {
    id: `row-${seq}`,
    sessionId: SESSION_ID,
    seq,
    role: content.type === "message" ? content.role : "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date(START + seq * 1000).toISOString(),
  } as AgentEventEnvelope;
}

function messageEnvelope(seq: number, role: "user" | "assistant", text: string): AgentEventEnvelope {
  return envelope(seq, { type: "message", role, text });
}

function fileEnvelope(seq: number, path: string): AgentEventEnvelope {
  return envelope(seq, { type: "file_write", path, size: 100, mimeType: "text/html" });
}

function toolEnvelope(seq: number): AgentEventEnvelope {
  return envelope(seq, { type: "tool_use", toolUseId: `tool-${seq}`, toolName: "Read", input: {} });
}

function thinkingEnvelope(seq: number): AgentEventEnvelope {
  return envelope(seq, { type: "thinking", text: "Checking" });
}

function messageItem(seq: number, role: "user" | "assistant", text: string): TaskConversationItem {
  return {
    id: `row-${seq}`,
    epochIndex: 1,
    seq,
    createdAt: new Date(START + seq * 1000).toISOString(),
    type: "message",
    sourceSessionId: SESSION_ID,
    role,
    text,
    model: null,
  };
}

function toolGroupItem(fromSeq: number, toSeq: number, callCount: number, thinkingCount: number): TaskConversationItem {
  return {
    id: `group-${fromSeq}`,
    epochIndex: 1,
    seq: fromSeq,
    createdAt: new Date(START + fromSeq * 1000).toISOString(),
    type: "tool_group",
    sessionId: SESSION_ID,
    fromSeq,
    toSeq,
    toolNames: ["Read"],
    callCount,
    thinkingCount,
    subagentCount: 0,
    previews: [],
    contentTruncated: true,
  };
}
