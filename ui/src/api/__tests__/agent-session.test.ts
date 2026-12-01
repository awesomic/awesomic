/**
 * agent-session.ts — v2 task-session/message API + parseAgentEventEnvelope.
 *
 * Pattern parity (§16):
 *   - happy path (mocked fetch)
 *   - schema-mismatch path (response missing required field)
 *
 * parseAgentEventEnvelope covers every variant payload so the SSE consumer
 * cannot silently accept a shallow object (§4 #16 + §16).
 */

import { afterEach, describe, expect, it, mock } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;

const {
  getTaskSession,
  interruptSession,
  sendMessage,
  parseAgentEventEnvelope,
  parseAgentMessageDeltaEvent,
  AGENT_INTERRUPT_REASONS,
  restoreCheckpoint,
  resetSessionToMessage,
  compactSession,
  scheduleSessionCompaction,
  cancelSessionCompaction,
  answerAgentQuestion,
  parseTodoWriteInput,
  ReasoningTierChoiceRequiredError,
} = await import("../agent-session");
const { snakeToCamel } = await import("../case");
const { RETIRED_PROVIDER_SUBSCRIPTION_ERROR_CODES } = await import("../provider-subscriptions");
const { RETIRED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES } = await import("../provider-auth-contract");
const { artifactContextFromRouteState } = await import("../../lib/agent-artifact-context");
const { readAgentV2RouteState } = await import("../../lib/agent-v2-route-state");

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function mockFetch(response: unknown, status = 202): { captures: Captured[]; fetchMock: typeof fetch } {
  const captures: Captured[] = [];
  const fn = mock((url: string, init?: RequestInit) => {
    captures.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {},
    });
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(response),
    } as unknown as Response);
  }) as unknown as typeof fetch;
  return { captures, fetchMock: fn };
}

describe("sendMessage", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to /agent/message with snake_case body", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    const res = await sendMessage({ taskId: "task-1", content: "hello" });
    expect(res.sessionId).toBe("S");
    expect(res.messageId).toBe("M");
    expect(res.queued).toBe(false);
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.url).toContain("/agent/message");
    expect(h.captures[0]?.method).toBe("POST");
    // request() converts our camelCase body to snake_case at the boundary
    expect(h.captures[0]?.body).toMatchObject({ task_id: "task-1", content: "hello" });
  });

  it("POSTs the selected provider when provided", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-1",
      content: "hello",
      provider: "codex",
      model: "gpt-5.5",
      imageModel: "openai/gpt-5-image",
      reasoningEffort: "high",
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "hello",
      provider: "codex",
      model: "gpt-5.5",
      image_model: "openai/gpt-5-image",
      reasoning_effort: "high",
    });
  });

  it("POSTs the one-shot Studio funding override only when explicitly requested", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-1",
      content: "retry with Studio",
      provider: "claude",
      model: "claude-sonnet-5",
      authSource: "studio",
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      auth_source: "studio",
      provider: "claude",
    });
  });

  it("normalizes fixed Kimi reasoning at the request boundary without changing other models", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-kimi",
      content: "hello",
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      reasoningEffort: "low",
    });
    await sendMessage({
      taskId: "task-glm",
      content: "hello",
      provider: "opencode",
      model: "z-ai/glm-5.2",
      reasoningEffort: "low",
    });

    expect(h.captures[0]?.body).toMatchObject({
      model: "moonshotai/kimi-k3",
      reasoning_effort: "xhigh",
    });
    expect(h.captures[1]?.body).toMatchObject({
      model: "z-ai/glm-5.2",
      reasoning_effort: "low",
    });
  });

  it("POSTs selected skill ids as snake_case", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;
    const versionId = "77777777-7777-4777-8777-777777777777";

    await sendMessage({
      taskId: "task-1",
      content: "hello",
      skillIds: ["skill-1"],
      skillPlacements: [{ skillId: "skill-1", versionId, insertAt: 0 }],
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "hello",
      skill_ids: ["skill-1"],
      skill_placements: [{ skill_id: "skill-1", version_id: versionId, insert_at: 0 }],
    });
  });

  it("POSTs selected app installation ids as app_ids", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-1",
      content: "file the bug",
      skillIds: [],
      appIds: ["inst-linear", "inst-stripe"],
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      app_ids: ["inst-linear", "inst-stripe"],
    });
  });

  it("keeps the persisted Idempotency-Key in the header and converts only the retry target at the boundary", async () => {
    const h = mockFetch({ session_id: "S2", message_id: "M2", queued: false, fresh_attempt: true }, 202);
    globalThis.fetch = h.fetchMock;

    const res = await sendMessage(
      {
        taskId: "task-1",
        content: "retry this",
        retryOfMessageId: "message-1",
      },
      { idempotencyKey: "persisted-logical-request" },
    );

    expect(h.captures[0]?.headers["Idempotency-Key"]).toBe("persisted-logical-request");
    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "retry this",
      retry_of_message_id: "message-1",
    });
    expect(h.captures[0]?.body).not.toHaveProperty("idempotency_key");
    expect(res).toMatchObject({ sessionId: "S2", messageId: "M2", freshAttempt: true });
  });

  it("POSTs image attachments without changing content", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-1",
      content: "make the background blue",
      attachments: [
        {
          type: "image",
          fileId: "file-1",
          name: "source.png",
          mimeType: "image/png",
          insertAt: 4,
          mask: { fileId: "mask-1", name: "mask.png", mimeType: "image/png" },
        },
      ],
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "make the background blue",
      attachments: [
        {
          type: "image",
          file_id: "file-1",
          name: "source.png",
          mime_type: "image/png",
          insert_at: 4,
          mask: { file_id: "mask-1", name: "mask.png", mime_type: "image/png" },
        },
      ],
    });
    expect(JSON.stringify(h.captures[0]?.body)).not.toContain("If this message asks");
  });

  it("POSTs multiple generic file attachments", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-1",
      content: "reuse these files",
      attachments: [
        { type: "file", fileId: "file-1", name: "source.html", mimeType: "text/plain" },
        { type: "file", fileId: "file-2", name: "styles.css", mimeType: "text/plain" },
      ],
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "reuse these files",
      attachments: [
        { type: "file", file_id: "file-1", name: "source.html", mime_type: "text/plain" },
        { type: "file", file_id: "file-2", name: "styles.css", mime_type: "text/plain" },
      ],
    });
  });

  it("uses an explicit message idempotency key only as the request header", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;
    const idempotencyKey = ["6d5a84e0", "9c08", "4dc9", "b4c4", "2aa9c46b3bd2"].join("-");

    await sendMessage({ taskId: "task-1", content: "hello" }, { idempotencyKey });

    expect(h.captures[0]?.headers["Idempotency-Key"]).toBe(idempotencyKey);
    expect(h.captures[0]?.body).toEqual({ task_id: "task-1", content: "hello" });
    expect(JSON.stringify(h.captures[0]?.body)).not.toContain(idempotencyKey);
  });

  it("POSTs the Video Studio selection context as snake_case video_context", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({
      taskId: "task-1",
      content: "make the intro shot longer",
      videoContext: {
        videoProjectId: "vp-1",
        nodeId: "node-1",
        nodeType: "video_generation",
        assetId: "asset-1",
      },
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "make the intro shot longer",
      video_context: {
        video_project_id: "vp-1",
        node_id: "node-1",
        node_type: "video_generation",
        asset_id: "asset-1",
      },
    });
  });

  it("preserves Video Studio selection context on replayed user messages", () => {
    const envelope = parseAgentEventEnvelope({
      id: "env-video-context",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      messageType: "message",
      content: {
        type: "message",
        role: "user",
        text: "reuse this selection",
        videoContext: {
          videoProjectId: "video-project-1",
          graphRevision: 7,
          nodeId: "video-node-1",
          nodeType: "video_generation",
          assetId: "video-asset-1",
        },
      },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-26T12:00:00.000Z",
    });

    expect(envelope.content).toMatchObject({
      type: "message",
      videoContext: {
        videoProjectId: "video-project-1",
        graphRevision: 7,
        nodeId: "video-node-1",
        nodeType: "video_generation",
        assetId: "video-asset-1",
      },
    });
  });

  it("omits video_context entirely when no selection is provided", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({ taskId: "task-1", content: "hello" });

    expect(h.captures[0]?.body).not.toHaveProperty("video_context");
    expect(JSON.stringify(h.captures[0]?.body)).not.toContain("video_context");
  });

  it("POSTs artifactContext through the centralized snake_case boundary", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;
    const artifactContext = artifactContextFromRouteState(
      readAgentV2RouteState(new URLSearchParams("view=preview&file=sales-deck%2Fslides%2Fslide-01%2Findex.html")),
      [
        {
          path: "sales-deck/slides/slide-01/index.html",
          bundleRoot: "sales-deck",
          kind: "slide",
        },
      ],
    );
    if (!artifactContext) throw new Error("expected route to resolve an artifact context");

    await sendMessage({
      taskId: "task-1",
      content: "update this slide",
      artifactContext,
    });

    expect(h.captures[0]?.body).toMatchObject({
      task_id: "task-1",
      content: "update this slide",
      artifact_context: {
        bundle_root: "sales-deck",
        active_file: "sales-deck/slides/slide-01/index.html",
      },
    });
    expect(JSON.stringify(h.captures[0]?.body)).not.toContain("bundleRoot");
  });

  it("omits artifact_context entirely when no artifact is open", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M" }, 202);
    globalThis.fetch = h.fetchMock;

    await sendMessage({ taskId: "task-1", content: "hello" });

    expect(h.captures[0]?.body).not.toHaveProperty("artifact_context");
  });

  it("parses user message author metadata from SSE envelopes", () => {
    const envelope = parseAgentEventEnvelope({
      id: "env-1",
      sessionId: "session-1",
      seq: 1,
      role: "user",
      messageType: "message",
      parentId: null,
      subagentId: null,
      createdAt: "2026-05-28T12:00:00.000Z",
      content: {
        type: "message",
        role: "user",
        text: "hello",
        author: {
          id: "user-1",
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: "/api/users/user-1/avatar?v=1",
        },
      },
    });

    expect(envelope.content).toMatchObject({
      type: "message",
      role: "user",
      author: { id: "user-1", name: "Riley Smith", avatarUrl: "/api/users/user-1/avatar?v=1" },
    });
  });

  it("keeps a live message sent by an external agent, including its via marker", () => {
    const envelope = parseAgentEventEnvelope({
      id: "env-2",
      sessionId: "session-1",
      seq: 2,
      role: "user",
      messageType: "message",
      parentId: null,
      subagentId: null,
      createdAt: "2026-10-07T12:00:00.000Z",
      content: {
        type: "message",
        role: "user",
        text: "Draft a launch deck",
        author: {
          id: "user-1",
          email: "riley@example.test",
          name: "Riley Smith",
          avatarUrl: null,
          via: { grantId: "grant-1", clientLabel: "Claude Code" },
        },
      },
    });

    expect(envelope.content).toMatchObject({
      type: "message",
      text: "Draft a launch deck",
      author: { id: "user-1", via: { grantId: "grant-1", clientLabel: "Claude Code" } },
    });
  });

  it("parses attachment placement from SSE envelopes as camelCase", () => {
    const envelope = parseAgentEventEnvelope({
      id: "env-attachment",
      sessionId: "session-1",
      seq: 2,
      role: "user",
      messageType: "message",
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-26T12:00:00.000Z",
      content: {
        type: "message",
        role: "user",
        text: "use this",
        attachments: [
          {
            type: "file",
            fileId: "file-1",
            name: "brief.txt",
            mimeType: "text/plain",
            insertAt: 4,
          },
          {
            type: "file",
            fileId: "file-malformed",
            name: "legacy.txt",
            mimeType: "text/plain",
            insertAt: "2",
          },
        ],
      },
    });

    expect(envelope.content).toMatchObject({
      type: "message",
      attachments: [{ fileId: "file-1", insertAt: 4 }, { fileId: "file-malformed" }],
    });
    expect(envelope.content.type === "message" && envelope.content.attachments?.[1]?.insertAt).toBeUndefined();
  });

  it("parses queued follow-up responses", async () => {
    const h = mockFetch({ session_id: "S", message_id: "M", queued: true }, 202);
    globalThis.fetch = h.fetchMock;

    const res = await sendMessage({ taskId: "task-1", content: "follow-up", provider: "claude" });

    expect(res).toEqual({ sessionId: "S", messageId: "M", queued: true, freshAttempt: false });
  });

  it("throws on schema mismatch (missing messageId)", async () => {
    const h = mockFetch({ session_id: "S" }, 202);
    globalThis.fetch = h.fetchMock;
    await expect(sendMessage({ taskId: "task-1", content: "hi" })).rejects.toThrow(/schema mismatch/);
  });
});

describe("getTaskSession", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("loads the active task session, normalizing a retired stored model", async () => {
    const h = mockFetch(
      {
        session_id: "S",
        status: "idle",
        provider: "claude",
        model: "claude-opus-4-8[1m]",
        session_spend_usd: 4.25,
        session_sandbox_compute_spend_usd: 0.5,
        session_skills: [{ id: "skill-1", slug: "ship-loop", name: "Ship loop" }],
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    const res = await getTaskSession("task-1");
    expect(res).toEqual({
      sessionId: "S",
      status: "idle",
      provider: "claude",
      // The stored `claude-opus-4-8[1m]` is retired from the picker → normalized to Opus 5.5.
      model: "claude-opus-5-5",
      requestedEffort: null,
      sessionSpendUsd: 4.25,
      sessionSandboxComputeSpendUsd: 0.5,
      compactRequestedAt: null,
      stopRequested: false,
      sessionSkills: [{ id: "skill-1", slug: "ship-loop", name: "Ship loop" }],
      versionCount: 0,
      versions: [],
      contextWindow: null,
      runCounts: null,
    });
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.url).toContain("/agent/tasks/task-1/session");
    expect(h.captures[0]?.method).toBe("GET");
  });

  it("parses version and context-window fields recursively, with defaults for old payloads", async () => {
    const h = mockFetch(
      {
        session_id: "S",
        status: "idle",
        provider: "claude",
        model: "claude-sonnet-5",
        version_count: 2,
        versions: [
          { ordinal: 1, seq: 1, html_path: "site/index.html" },
          { ordinal: 2, seq: 4, html_path: null },
        ],
        context_window: {
          latest_usage: {
            model: "claude-sonnet-5",
            input_tokens: 1234,
            output_tokens: 56,
            reasoning_tokens: null,
            cache_read_input_tokens: 789,
          },
          latest_compaction: {
            seq: 42,
            compacted_through_seq: 37,
            trigger: "deferred",
            request_id: "request-1",
            summary: "Earlier work was compacted.",
            metrics: { trigger_tokens: 180000, trigger_source: "observed" },
            created_at: "2026-10-22T12:00:00.000Z",
          },
        },
        run_counts: {
          tool_count: 6510,
          message_count: 31,
          file_count: 12,
          thinking_count: 40,
          through_seq: 13079,
          started_at: "2026-10-22T11:00:00.000Z",
          ended_at: null,
        },
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).resolves.toMatchObject({
      versionCount: 2,
      versions: [
        { ordinal: 1, seq: 1, htmlPath: "site/index.html" },
        { ordinal: 2, seq: 4, htmlPath: null },
      ],
      contextWindow: {
        latestUsage: {
          model: "claude-sonnet-5",
          inputTokens: 1234,
          outputTokens: 56,
          reasoningTokens: null,
          cacheReadInputTokens: 789,
        },
        latestCompaction: {
          seq: 42,
          compactedThroughSeq: 37,
          trigger: "deferred",
          requestId: "request-1",
          summary: "Earlier work was compacted.",
          metrics: { triggerTokens: 180000, triggerSource: "observed" },
          createdAt: "2026-10-22T12:00:00.000Z",
        },
        // An older worker sends no measured context size.
        observedContextTokens: null,
      },
      runCounts: {
        toolCount: 6510,
        messageCount: 31,
        fileCount: 12,
        thinkingCount: 40,
        throughSeq: 13079,
        startedAt: "2026-10-22T11:00:00.000Z",
        endedAt: null,
      },
    });

    globalThis.fetch = mockFetch(
      { session_id: "S", status: "idle", provider: "claude", model: "claude-sonnet-5" },
      200,
    ).fetchMock;
    await expect(getTaskSession("task-1")).resolves.toMatchObject({
      versionCount: 0,
      versions: [],
      contextWindow: null,
    });
  });

  it("reads the effort a chat another chat's agent created starts on, and drops an unknown one", async () => {
    const h = mockFetch(
      { session_id: "S", status: "idle", provider: "codex", model: "gpt-6-astra", requested_effort: "low" },
      200,
    );
    globalThis.fetch = h.fetchMock;
    await expect(getTaskSession("task-1")).resolves.toMatchObject({ model: "gpt-6-astra", requestedEffort: "low" });

    globalThis.fetch = mockFetch(
      { session_id: "S", status: "idle", provider: "codex", model: "gpt-6-astra", requested_effort: "max" },
      200,
    ).fetchMock;
    await expect(getTaskSession("task-1")).rejects.toThrow();
  });

  it("moves an active Fable 5 or 5.1 session to the Fable 5.2 picker model", async () => {
    for (const model of ["claude-fable-5", "claude-fable-5-1"]) {
      const h = mockFetch({ session_id: "S", status: "error", provider: "claude", model }, 200);
      globalThis.fetch = h.fetchMock;

      await expect(getTaskSession("task-1")).resolves.toMatchObject({
        provider: "claude",
        model: "claude-fable-5-2",
      });
    }
  });

  it("parses a durable compacting session status", async () => {
    const h = mockFetch({ session_id: "S", status: "compacting", provider: "claude", model: "claude-sonnet-5" }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).resolves.toMatchObject({
      sessionId: "S",
      status: "compacting",
    });
  });

  it("hydrates the canonical durable deferred-compaction request id", async () => {
    const requestId = "2026-07-27T08:09:10.123456Z";
    const h = mockFetch(
      {
        session_id: "S",
        status: "running",
        provider: "claude",
        model: "claude-sonnet-5",
        compact_requested_at: requestId,
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).resolves.toMatchObject({
      sessionId: "S",
      compactRequestedAt: requestId,
    });
  });

  it("reads that the running turn already took a Stop", async () => {
    const h = mockFetch(
      { session_id: "S", status: "running", provider: "claude", model: "claude-opus-5-5", stop_requested: true },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).resolves.toMatchObject({ status: "running", stopRequested: true });
  });

  it("loads a Cursor-routed session as the user-selected picker model", async () => {
    const h = mockFetch(
      {
        session_id: "S",
        status: "idle",
        provider: "cursor",
        model: "cursor/gpt-5.6-sol-high",
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).resolves.toMatchObject({
      provider: "cursor",
      model: "gpt-6.1-sol",
    });
  });

  it("accepts no existing session as a normal response", async () => {
    const h = mockFetch({ session_id: null, status: null, provider: null, model: null }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).resolves.toEqual({
      sessionId: null,
      status: null,
      provider: null,
      model: null,
      requestedEffort: null,
      sessionSpendUsd: null,
      sessionSandboxComputeSpendUsd: null,
      compactRequestedAt: null,
      stopRequested: false,
      sessionSkills: [],
      versionCount: 0,
      versions: [],
      contextWindow: null,
      runCounts: null,
    });
  });

  it("targets an explicit route session without changing the task path", async () => {
    const explicitSessionId = "00000000-0000-4000-8000-000000000001";
    const h = mockFetch({ session_id: explicitSessionId, status: "idle", provider: "codex", model: "gpt-5.5" }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1", explicitSessionId)).resolves.toMatchObject({
      sessionId: explicitSessionId,
      sessionSkills: [],
    });
    expect(h.captures[0]?.url).toContain(`/agent/tasks/task-1/session?session_id=${explicitSessionId}`);
  });

  it("rejects malformed session skill entries at the API boundary", async () => {
    const h = mockFetch(
      {
        session_id: "S",
        status: "idle",
        provider: "claude",
        model: "claude-opus-4-8[1m]",
        session_skills: [{ id: "skill-1", slug: "ship-loop" }],
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(getTaskSession("task-1")).rejects.toThrow(/API schema mismatch/);
  });
});

describe("interruptSession", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to the session interrupt route", async () => {
    const h = mockFetch({ ok: true, interrupted: true }, 200);
    globalThis.fetch = h.fetchMock;

    const res = await interruptSession("session-1");

    expect(res).toEqual({ ok: true, interrupted: true });
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.url).toContain("/agent/sessions/session-1/interrupt");
    expect(h.captures[0]?.method).toBe("POST");
  });

  it("parses a reconciled response carrying the settled status", async () => {
    const h = mockFetch({ ok: true, interrupted: false, status: "idle" }, 200);
    globalThis.fetch = h.fetchMock;

    const res = await interruptSession("session-1");

    expect(res).toEqual({ ok: true, interrupted: false, status: "idle" });
  });

  it("parses a null settled status without throwing", async () => {
    const h = mockFetch({ ok: true, interrupted: true, status: null }, 200);
    globalThis.fetch = h.fetchMock;

    const res = await interruptSession("session-1");

    expect(res).toEqual({ ok: true, interrupted: true, status: null });
  });

  it("throws on interrupt response schema mismatch (missing interrupted)", async () => {
    const h = mockFetch({ ok: true }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(interruptSession("session-1")).rejects.toThrow(/API schema mismatch/);
  });
});

describe("resetSessionToMessage", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to the message reset route and parses returned envelopes", async () => {
    const h = mockFetch(
      {
        session_id: "session-1",
        reset_to_message_id: "message-1",
        status: "idle",
        envelopes: [
          {
            id: "message-1",
            session_id: "session-1",
            seq: 1,
            role: "user",
            message_type: "message",
            parent_id: null,
            subagent_id: null,
            created_at: "2026-05-28T12:00:00.000Z",
            content: { type: "message", role: "user", text: "keep me" },
          },
        ],
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    const res = await resetSessionToMessage("session-1", "message-1");

    expect(res).toMatchObject({
      sessionId: "session-1",
      resetToMessageId: "message-1",
      status: "idle",
      envelopes: [{ id: "message-1", seq: 1 }],
    });
    expect(h.captures[0]?.url).toContain("/agent/sessions/session-1/messages/message-1/reset");
    expect(h.captures[0]?.method).toBe("POST");
  });

  it("parses an exact boot_note wire payload in the reset response", async () => {
    const h = mockFetch(
      {
        session_id: "session-1",
        reset_to_message_id: "message-1",
        status: "idle",
        envelopes: [
          {
            id: "boot-note-1",
            session_id: "session-1",
            seq: 2,
            role: "system",
            message_type: "boot_note",
            parent_id: null,
            subagent_id: null,
            created_at: "2026-07-27T00:00:00.000Z",
            content: {
              kind: "instant_read",
              text: "A focused onboarding flow.",
              turn_id: "message-1",
            },
          },
        ],
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    const res = await resetSessionToMessage("session-1", "message-1");

    expect(res.envelopes[0]).toMatchObject({
      messageType: "boot_note",
      content: {
        type: "boot_note",
        kind: "instant_read",
        text: "A focused onboarding flow.",
        turnId: "message-1",
      },
    });
  });

  it("throws on reset response schema mismatch", async () => {
    const h = mockFetch({ session_id: "session-1", status: "idle", envelopes: [] }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(resetSessionToMessage("session-1", "message-1")).rejects.toThrow(/API schema mismatch/);
  });
});

describe("compactSession", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to the compact route and maps the snake_case response", async () => {
    const h = mockFetch({ session_id: "session-1", compacted: true, reason: null, through_seq: 2 }, 200);
    globalThis.fetch = h.fetchMock;

    const res = await compactSession("session-1");

    expect(res).toMatchObject({ kind: "response", response: { compacted: true, throughSeq: 2 } });
    expect(h.captures[0]?.url).toContain("/agent/sessions/session-1/compact");
    expect(h.captures[0]?.method).toBe("POST");
  });

  it("throws on compact response schema mismatch", async () => {
    const h = mockFetch(
      { session_id: "session-1", compacted: false, reason: "unknown_reason", through_seq: null },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(compactSession("session-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("accepts the named oversize reason", async () => {
    globalThis.fetch = mockFetch(
      { session_id: "session-1", compacted: false, reason: "input_exceeds_summary_limit", through_seq: null },
      200,
    ).fetchMock;
    await expect(compactSession("session-1")).resolves.toMatchObject({
      kind: "response",
      response: { compacted: false, reason: "input_exceeds_summary_limit" },
    });
  });

  it("parses only valid manual quota and cooldown error bodies", async () => {
    globalThis.fetch = mockFetch({ code: "BILLING_QUOTA_EXCEEDED" }, 402).fetchMock;
    await expect(compactSession("session-1")).resolves.toEqual({ kind: "quota_exhausted" });

    globalThis.fetch = mockFetch({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429).fetchMock;
    await expect(compactSession("session-1")).resolves.toEqual({ kind: "cooldown", retryAfterSeconds: 60 });

    for (const retryAfterSeconds of [0, -1, 1.5, "60"]) {
      const malformed = mockFetch({ code: "RATE_LIMITED", retry_after_seconds: retryAfterSeconds }, 429);
      globalThis.fetch = malformed.fetchMock;
      await expect(compactSession("session-1")).rejects.toThrow(/API error 429/);
    }
  });

  /** Answers only the compact route, in order; a stray fetch from another test cannot take a response. */
  function sequenceFetch(responses: Response[]): { calls: () => number; fetchMock: typeof fetch } {
    let calls = 0;
    const fetchMock = mock((url: string) => {
      if (!String(url).includes("/agent/sessions/session-1/compact")) {
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      }
      const response = responses[calls];
      calls += 1;
      return response ? Promise.resolve(response) : Promise.reject(new Error("unexpected compact fetch"));
    }) as unknown as typeof fetch;
    return { calls: () => calls, fetchMock };
  }

  it("answers the worker's own 5xx once, with its reason, instead of retrying into the cooldown", async () => {
    const message =
      "Context compaction is unavailable right now because of a problem on Studio's side. Nothing is wrong with your account. Please try again later.";
    const h = sequenceFetch([
      new Response(
        JSON.stringify({
          error: "WorkerError",
          code: "COMPACTION_STUDIO_PROVIDER_UNAVAILABLE",
          message,
          statusCode: 503,
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      ),
    ]);
    globalThis.fetch = h.fetchMock;

    await expect(compactSession("session-1")).rejects.toMatchObject({ name: "ApiError", status: 503, message });
    expect(h.calls()).toBe(1);
  });

  it("still retries a gateway's non-JSON 5xx that never reached the worker", async () => {
    const h = sequenceFetch([
      new Response("<html><body>502 Bad Gateway</body></html>", {
        status: 502,
        headers: { "Content-Type": "text/html" },
      }),
      new Response(JSON.stringify({ session_id: "session-1", compacted: true, reason: null, through_seq: 2 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    ]);
    globalThis.fetch = h.fetchMock;

    await expect(compactSession("session-1")).resolves.toMatchObject({
      kind: "response",
      response: { compacted: true, throughSeq: 2 },
    });
    expect(h.calls()).toBe(2);
  });

  it("gives up after one retry, so a stalled worker cannot hold the spinner for minutes", async () => {
    const gateway = () =>
      new Response("<html><body>504 Gateway Timeout</body></html>", {
        status: 504,
        headers: { "Content-Type": "text/html" },
      });
    const h = sequenceFetch([gateway(), gateway(), gateway(), gateway()]);
    globalThis.fetch = h.fetchMock;

    await expect(compactSession("session-1")).rejects.toMatchObject({ name: "ApiError", status: 504 });
    expect(h.calls()).toBe(2);
  });

  it("schedules deferred compaction through the compact action boundary", async () => {
    const requestId = "2026-07-27T08:09:10.123456Z";
    const h = mockFetch(
      {
        session_id: "session-1",
        scheduled: true,
        request_id: requestId,
        coalesced: false,
        reason: null,
      },
      202,
    );
    globalThis.fetch = h.fetchMock;

    await expect(scheduleSessionCompaction("session-1")).resolves.toEqual({
      sessionId: "session-1",
      scheduled: true,
      requestId,
      coalesced: false,
      reason: null,
    });
    expect(h.captures[0]?.body).toEqual({ action: "schedule" });
  });

  it("accepts a terminal oversize response from deferred schedule preflight", async () => {
    globalThis.fetch = mockFetch({
      session_id: "session-1",
      scheduled: false,
      request_id: null,
      coalesced: false,
      reason: "input_exceeds_summary_limit",
    }).fetchMock;

    await expect(scheduleSessionCompaction("session-1")).resolves.toEqual({
      sessionId: "session-1",
      scheduled: false,
      requestId: null,
      coalesced: false,
      reason: "input_exceeds_summary_limit",
    });
  });

  it("rejects contradictory or cross-session deferred schedule responses", async () => {
    const contradictory = mockFetch({
      session_id: "session-1",
      scheduled: true,
      request_id: null,
      coalesced: false,
      reason: "not_enough_messages",
    });
    globalThis.fetch = contradictory.fetchMock;
    await expect(scheduleSessionCompaction("session-1")).rejects.toThrow(/API schema mismatch/);

    const crossSession = mockFetch({
      session_id: "session-2",
      scheduled: true,
      request_id: "2026-07-27T08:09:10.123456Z",
      coalesced: false,
      reason: null,
    });
    globalThis.fetch = crossSession.fetchMock;
    await expect(scheduleSessionCompaction("session-1")).rejects.toThrow(/response session/);

    const emptyRequestId = mockFetch({
      session_id: "session-1",
      scheduled: true,
      request_id: "",
      coalesced: false,
      reason: null,
    });
    globalThis.fetch = emptyRequestId.fetchMock;
    await expect(scheduleSessionCompaction("session-1")).rejects.toThrow(/API schema mismatch/);
  });

  it("cancels only the exact pending request id through the API case boundary", async () => {
    const requestId = "2026-07-27T08:09:10.123456Z";
    const h = mockFetch(
      {
        session_id: "session-1",
        cancelled: true,
        request_id: requestId,
        reason: null,
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    await expect(cancelSessionCompaction("session-1", requestId)).resolves.toEqual({
      sessionId: "session-1",
      cancelled: true,
      requestId,
      reason: null,
    });
    expect(h.captures[0]?.body).toEqual({ action: "cancel", request_id: requestId });
  });

  it("rejects contradictory or cross-token deferred cancel responses", async () => {
    const requestId = "2026-07-27T08:09:10.123456Z";
    const contradictory = mockFetch({
      session_id: "session-1",
      cancelled: true,
      request_id: requestId,
      reason: "COMPACTION_REQUEST_SUPERSEDED",
    });
    globalThis.fetch = contradictory.fetchMock;
    await expect(cancelSessionCompaction("session-1", requestId)).rejects.toThrow(/API schema mismatch/);

    const crossToken = mockFetch({
      session_id: "session-1",
      cancelled: true,
      request_id: "2026-07-27T08:09:11.123456Z",
      reason: null,
    });
    globalThis.fetch = crossToken.fetchMock;
    await expect(cancelSessionCompaction("session-1", requestId)).rejects.toThrow(/response correlation/);

    const emptyRequestId = mockFetch({
      session_id: "session-1",
      cancelled: true,
      request_id: "",
      reason: null,
    });
    globalThis.fetch = emptyRequestId.fetchMock;
    await expect(cancelSessionCompaction("session-1", requestId)).rejects.toThrow(/API schema mismatch/);
  });
});

describe("restoreCheckpoint", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs to the restore route and parses the safety checkpoint id", async () => {
    const h = mockFetch({ checkpoint_id: "safety-1", restored_from_id: "checkpoint-1" }, 200);
    globalThis.fetch = h.fetchMock;

    const res = await restoreCheckpoint("session-1", "checkpoint-1");

    expect(res).toEqual({ checkpointId: "safety-1", restoredFromId: "checkpoint-1" });
    expect(h.captures).toHaveLength(1);
    expect(h.captures[0]?.url).toContain("/agent/sessions/session-1/checkpoints/checkpoint-1/restore");
    expect(h.captures[0]?.method).toBe("POST");
  });

  it("throws on schema mismatch (missing restoredFromId)", async () => {
    const h = mockFetch({ checkpoint_id: "safety-1" }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(restoreCheckpoint("session-1", "checkpoint-1")).rejects.toThrow(/schema mismatch/);
  });
});

describe("answerAgentQuestion", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("POSTs selected options and free text to the answer route", async () => {
    const h = mockFetch(
      {
        question_id: "q1",
        status: "answered",
        selected_option_ids: ["a"],
        free_text: "Use it.",
        already_answered: false,
        live_resolved: true,
        resume_queued: false,
      },
      200,
    );
    globalThis.fetch = h.fetchMock;

    const res = await answerAgentQuestion("session-1", "q1", {
      selectedOptionIds: ["a"],
      freeText: "Use it.",
    });

    expect(res).toMatchObject({ questionId: "q1", selectedOptionIds: ["a"], liveResolved: true });
    expect(h.captures[0]?.url).toContain("/agent/sessions/session-1/questions/q1/answer");
    expect(h.captures[0]?.method).toBe("POST");
    expect(h.captures[0]?.body).toMatchObject({ selected_option_ids: ["a"], free_text: "Use it." });
  });

  it("surfaces the tiers the model runs when the standing one cannot, and never sends a tier itself (#2988)", async () => {
    // A pending question on a chat standing at a tier its model no longer
    // runs: the refusal lists the tiers to pick in the composer. The answer
    // resumes an admitted turn, so it carries no tier of its own.
    const refused = mockFetch(
      {
        error: "ValidationError",
        code: "VALIDATION_ERROR",
        message: "reasoning_effort is not supported for this model",
        statusCode: 400,
        reasoning_effort_choices: ["low", "high", "xhigh", "turbo"],
      },
      400,
    );
    globalThis.fetch = refused.fetchMock;
    const error = await answerAgentQuestion("session-1", "q1", { selectedOptionIds: ["a"] }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(ReasoningTierChoiceRequiredError);
    // Only real tiers come through; anything else on the wire is dropped.
    expect((error as InstanceType<typeof ReasoningTierChoiceRequiredError>).choices).toEqual(["low", "high", "xhigh"]);

    const h = mockFetch(
      {
        question_id: "q1",
        status: "answered",
        selected_option_ids: ["a"],
        free_text: null,
        already_answered: false,
        live_resolved: false,
        resume_queued: true,
      },
      200,
    );
    globalThis.fetch = h.fetchMock;
    await answerAgentQuestion("session-1", "q1", { selectedOptionIds: ["a"] });
    expect(h.captures[0]?.body).toEqual({ selected_option_ids: ["a"], free_text: null });
  });

  it("throws on answer response schema mismatch", async () => {
    const h = mockFetch({ question_id: "q1", status: "answered" }, 200);
    globalThis.fetch = h.fetchMock;

    await expect(answerAgentQuestion("session-1", "q1", { selectedOptionIds: ["a"] })).rejects.toThrow(
      /API schema mismatch/,
    );
  });
});

describe("parseAgentEventEnvelope", () => {
  const base = {
    id: "e1",
    sessionId: "S",
    seq: 1,
    role: "assistant",
    messageType: "message",
    parentId: null,
    subagentId: null,
    createdAt: new Date().toISOString(),
  };

  it("preserves the executed Cursor runtime model on assistant messages", () => {
    const envelope = parseAgentEventEnvelope({
      ...base,
      content: {
        type: "message",
        role: "assistant",
        text: "Built with GPT-5.6 Sol.",
        model: "cursor/gpt-5.6-sol-high",
      },
    });

    expect(envelope.content).toMatchObject({
      type: "message",
      model: "cursor/gpt-5.6-sol-high",
    });
  });

  it("preserves lifecycle recovery, provider init, and timing fields from the snake_case wire payload", () => {
    const envelope = parseAgentEventEnvelope(
      snakeToCamel({
        id: "lifecycle-telemetry",
        session_id: "S",
        seq: 1,
        role: "system",
        message_type: "lifecycle",
        content: {
          type: "lifecycle",
          status: "running",
          event: "session.thread_recovered",
          provider_init: {
            provider: "claude",
            model: "claude-opus-4-8",
            claude_code_version: "2.1.211",
            tool_count: 12,
            tool_names: ["Read", "Write"],
            mcp_server_count: 2,
            mcp_server_names: ["browser", "studio_plan"],
          },
          timing: {
            queue_wait_ms: 10,
            sandbox_acquire_ms: 20,
            workspace_push_ms: 30,
            workspace_push_files: 4,
            workspace_push_bytes: 5_000,
            workspace_push_mode: "restore",
            workspace_push_completion: "completed",
            workspace_push_skip_reason: null,
            cli_spawn_to_first_event_ms: 40,
            first_assistant_ms: 50,
            last_assistant_ms: 55,
            pull_ms: 60,
            image_outcome_ms: 7,
            finalize_ms: 8,
            render_fit_ms: 6,
            checkpoint_ms: 9,
            project_sync_ms: 10,
            auto_publish_ms: 11,
            file_ready_publish_ms: 12,
            project_sync_files: 3,
            project_sync_bytes: 4_096,
            sync_ms: 70,
          },
        },
        parent_id: null,
        subagent_id: null,
        created_at: "2026-07-24T00:00:00.000Z",
      }),
    );

    expect(envelope.content).toEqual({
      type: "lifecycle",
      status: "running",
      event: "session.thread_recovered",
      providerInit: {
        provider: "claude",
        model: "claude-opus-4-8",
        claudeCodeVersion: "2.1.211",
        toolCount: 12,
        toolNames: ["Read", "Write"],
        mcpServerCount: 2,
        mcpServerNames: ["browser", "studio_plan"],
      },
      timing: {
        queueWaitMs: 10,
        sandboxAcquireMs: 20,
        workspacePushMs: 30,
        workspacePushFiles: 4,
        workspacePushBytes: 5_000,
        // This schema strips what it does not name, so a worker field missing from
        // it never reaches a consumer. toEqual keeps that honest.
        workspacePushMode: "restore",
        workspacePushCompletion: "completed",
        workspacePushSkipReason: null,
        cliSpawnToFirstEventMs: 40,
        firstAssistantMs: 50,
        lastAssistantMs: 55,
        pullMs: 60,
        imageOutcomeMs: 7,
        finalizeMs: 8,
        renderFitMs: 6,
        checkpointMs: 9,
        projectSyncMs: 10,
        autoPublishMs: 11,
        fileReadyPublishMs: 12,
        projectSyncFiles: 3,
        projectSyncBytes: 4_096,
        syncMs: 70,
      },
    });
  });

  it("keeps the interrupt reason a worker restart writes, and pins its values", () => {
    expect(AGENT_INTERRUPT_REASONS).toEqual(["worker_restart", "project_vm_session_limit"]);
    const envelope = parseAgentEventEnvelope(
      snakeToCamel({
        id: "lifecycle-restart",
        session_id: "S",
        seq: 1,
        role: "system",
        message_type: "lifecycle",
        content: { type: "lifecycle", status: "interrupted", interrupt_reason: "worker_restart" },
        parent_id: null,
        subagent_id: null,
        created_at: "2026-09-29T00:00:00.000Z",
      }),
    );

    expect(envelope.content).toEqual({ type: "lifecycle", status: "interrupted", interruptReason: "worker_restart" });
  });

  it("knows exactly the interrupt reasons the worker writes", () => {
    // The worker owns the list (`worker-engine/src/shared/types/events.ts`); this
    // page mirrors it. A reason only one side knows reads as "unknown" here or is
    // never written there, so the two lists are pinned equal across packages.
    const source = readFileSync(
      resolve(import.meta.dir, "../../../../worker-engine/src/shared/types/events.ts"),
      "utf8",
    );
    const constants = new Map(
      [...source.matchAll(/export const (AGENT_INTERRUPT_REASON_[A-Z_]+) = "([^"]+)" as const;/g)].map((match) => [
        match[1],
        match[2],
      ]),
    );
    const list = source.match(/export const AGENT_INTERRUPT_REASONS = \[([^\]]*)\]/);
    if (!list) throw new Error("the worker AGENT_INTERRUPT_REASONS list was not found");
    const workerReasons = [...list[1].matchAll(/AGENT_INTERRUPT_REASON_[A-Z_]+/g)].map((match) =>
      constants.get(match[0]),
    );

    expect(workerReasons).toEqual([...AGENT_INTERRUPT_REASONS]);
  });

  it("keeps a project computer restart's reason and continuation marker", () => {
    const lifecycle = parseAgentEventEnvelope(
      snakeToCamel({
        id: "lifecycle-vm",
        session_id: "S",
        seq: 1,
        role: "system",
        message_type: "lifecycle",
        content: { type: "lifecycle", status: "interrupted", interrupt_reason: "project_vm_session_limit" },
        parent_id: null,
        subagent_id: null,
        created_at: "2026-11-10T00:00:00.000Z",
      }),
    );
    const continued = parseAgentEventEnvelope(
      snakeToCamel({
        id: "continued",
        session_id: "S",
        seq: 2,
        role: "user",
        message_type: "message",
        content: { type: "message", role: "user", text: "carry on", continuation: "project_vm_session_limit" },
        parent_id: null,
        subagent_id: null,
        created_at: "2026-11-10T00:00:00.000Z",
      }),
    );

    expect(lifecycle.content).toMatchObject({ interruptReason: "project_vm_session_limit" });
    expect(continued.content).toMatchObject({ continuation: "project_vm_session_limit" });
  });

  it("reads a reason a newer worker wrote as an unnamed Studio cut instead of dropping the row", () => {
    const row = (content: Record<string, unknown>) =>
      parseAgentEventEnvelope(
        snakeToCamel({
          id: "row",
          session_id: "S",
          seq: 1,
          role: "system",
          message_type: content.type === "lifecycle" ? "lifecycle" : "message",
          content,
          parent_id: null,
          subagent_id: null,
          created_at: "2026-11-10T00:00:00.000Z",
        }),
      );

    expect(row({ type: "lifecycle", status: "interrupted", interrupt_reason: "a_future_cut" }).content).toEqual({
      type: "lifecycle",
      status: "interrupted",
      interruptReason: "unknown",
    });
    expect(
      row({ type: "message", role: "user", text: "carry on", continuation: "a_future_cut" }).content,
    ).toMatchObject({ continuation: "unknown" });
    // A non-string is malformed, not a new reason.
    expect(() => row({ type: "lifecycle", status: "interrupted", interrupt_reason: 7 })).toThrow("schema mismatch");
  });

  it("accepts lifecycle payloads from older workers without the new timing fields", () => {
    const envelope = parseAgentEventEnvelope({
      id: "legacy-lifecycle",
      sessionId: "S",
      seq: 1,
      role: "system",
      messageType: "lifecycle",
      content: { type: "lifecycle", status: "idle", timing: { syncMs: 70 } },
      parentId: null,
      subagentId: null,
      createdAt: "2026-08-05T00:00:00.000Z",
    });

    expect(envelope.content).toMatchObject({ type: "lifecycle", timing: { syncMs: 70 } });
  });

  it("preserves collaborator-safe root-turn auth provenance from the lifecycle wire payload", () => {
    const envelope = parseAgentEventEnvelope(
      snakeToCamel({
        id: "lifecycle-provenance",
        session_id: "S",
        seq: 2,
        role: "system",
        message_type: "lifecycle",
        content: {
          type: "lifecycle",
          status: "running",
          auth_source: "user_subscription",
          provider: "codex",
        },
        parent_id: null,
        subagent_id: null,
        created_at: "2026-07-26T12:00:00.000Z",
      }),
    );

    expect(envelope.content).toEqual({
      type: "lifecycle",
      status: "running",
      authSource: "user_subscription",
      provider: "codex",
    });
    expect(JSON.stringify(envelope)).not.toContain("account_id");
    expect(JSON.stringify(envelope)).not.toContain("account_label");
  });

  it("preserves named personal-auth failures", () => {
    const failure = parseAgentEventEnvelope(
      snakeToCamel({
        id: "lifecycle-failure",
        session_id: "S",
        seq: 3,
        role: "system",
        message_type: "lifecycle",
        content: {
          type: "lifecycle",
          status: "error",
          auth_source: "user_subscription",
          provider: "claude",
          error_code: "account_in_use",
        },
        parent_id: "00000000-0000-4000-8000-000000000099",
        subagent_id: null,
        created_at: "2026-07-26T12:00:00.000Z",
      }),
    );
    expect(failure.content).toMatchObject({
      type: "lifecycle",
      status: "error",
      authSource: "user_subscription",
      provider: "claude",
      errorCode: "account_in_use",
    });
  });

  // Regression for the production Sentry issue "parseAgentEventEnvelope: schema
  // mismatch". Commit 55cee4cd05 retired the per-turn cleanup quarantine and
  // deleted `cleanup_failed` / `session.workspace_reset_security_cleanup` from the
  // picklists — but the transcript is append-only, so rows written before it are
  // still on disk. Dropping them broke "rewind to this message" outright, because
  // resetAgentSessionToMessage validates the whole remaining transcript as an array.
  //
  // The payload below is copied verbatim from the captured production event
  // (issue 7702257299, 2026-08-28T05:09:03.050Z) — do not replace it with an
  // invented fixture.
  it("accepts a retired error code still present in durable transcript rows", () => {
    const retired = parseAgentEventEnvelope(
      snakeToCamel({
        id: "1cf3bb6a-32b2-499e-a0f8-2f46dd26a8f2",
        session_id: "5a990b42-90cd-5a88-879c-05508bdb648f",
        seq: 286,
        role: "system",
        message_type: "lifecycle",
        content: {
          type: "lifecycle",
          status: "error",
          auth_source: "user_subscription",
          provider: "claude",
          error_code: "cleanup_failed",
        },
        parent_id: "5a990b42-90cd-5a88-879c-05508bdb648f",
        subagent_id: null,
        created_at: "2026-08-28T05:09:03.050Z",
      }),
    );
    expect(retired.content).toMatchObject({ type: "lifecycle", status: "error", errorCode: "cleanup_failed" });
  });

  it("accepts a retired lifecycle event still present in durable transcript rows", () => {
    const retired = parseAgentEventEnvelope(
      snakeToCamel({
        id: "lifecycle-retired-event",
        session_id: "S",
        seq: 12,
        role: "system",
        message_type: "lifecycle",
        content: {
          type: "lifecycle",
          status: "error",
          event: "session.workspace_reset_security_cleanup",
          auth_source: "user_subscription",
          provider: "claude",
        },
        parent_id: null,
        subagent_id: null,
        created_at: "2026-08-28T05:09:03.050Z",
      }),
    );
    expect(retired.content).toMatchObject({ event: "session.workspace_reset_security_cleanup" });
  });

  // Never-shrink, NOT parity. A cross-copy parity test is exactly what failed to
  // catch this: 55cee4cd05 deleted both copies together, so parity still held while
  // production data stopped parsing. Pinning the persisted history is what makes
  // retiring a literal fail loudly here instead of silently in the browser.
  it("keeps accepting every retired literal that can appear in a persisted row", () => {
    for (const code of RETIRED_PROVIDER_SUBSCRIPTION_ERROR_CODES) {
      const envelope = parseAgentEventEnvelope(
        snakeToCamel({
          id: `retired-code-${code}`,
          session_id: "S",
          seq: 1,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "error", error_code: code },
          parent_id: null,
          subagent_id: null,
          created_at: "2026-08-28T05:09:03.050Z",
        }),
      );
      expect(envelope.content).toMatchObject({ errorCode: code });
    }
    for (const event of RETIRED_PROVIDER_AUTH_LIFECYCLE_EVENT_VALUES) {
      const envelope = parseAgentEventEnvelope(
        snakeToCamel({
          id: `retired-event-${event}`,
          session_id: "S",
          seq: 1,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "error", event },
          parent_id: null,
          subagent_id: null,
          created_at: "2026-08-28T05:09:03.050Z",
        }),
      );
      expect(envelope.content).toMatchObject({ event });
    }
  });

  // The production title was literally "Invalid type: Expected Object but received
  // Object" — a union's outer issue names no field, and v.flatten() does not recurse
  // into union sub-issues. The message must point at the field that failed.
  it("names the failing field when an envelope does not match the schema", () => {
    expect(() =>
      parseAgentEventEnvelope(
        snakeToCamel({
          id: "bad-code",
          session_id: "S",
          seq: 1,
          role: "system",
          message_type: "lifecycle",
          content: { type: "lifecycle", status: "error", error_code: "not_a_real_code" },
          parent_id: null,
          subagent_id: null,
          created_at: "2026-08-28T05:09:03.050Z",
        }),
      ),
    ).toThrow(/errorCode/);
  });

  it("converts nested Studio Plan payload fields at the SSE boundary", () => {
    const base = {
      id: "plan-envelope-1",
      session_id: "session-1",
      seq: 1,
      role: "assistant",
      parent_id: null,
      subagent_id: null,
      created_at: "2026-07-28T04:30:00.000Z",
    };
    const toolUse = parseAgentEventEnvelope(
      snakeToCamel({
        ...base,
        message_type: "tool_use",
        content: {
          type: "tool_use",
          tool_name: "mcp__studio_plan__plan_update",
          tool_use_id: "plan-call-1",
          input: { task_id: "1", active_form: "Verifying", status: "completed" },
        },
      }),
    );
    const toolResult = parseAgentEventEnvelope(
      snakeToCamel({
        ...base,
        id: "plan-result-1",
        seq: 2,
        role: "tool",
        parent_id: "plan-envelope-1",
        message_type: "tool_result",
        content: {
          type: "tool_result",
          tool_use_id: "plan-call-1",
          output: { task_id: "1", active_form: "Verifying", status: "completed" },
          is_error: false,
        },
      }),
    );

    expect(toolUse.content).toMatchObject({
      input: { taskId: "1", activeForm: "Verifying", status: "completed" },
    });
    expect(toolResult.content).toMatchObject({
      output: { taskId: "1", activeForm: "Verifying", status: "completed" },
    });
  });

  it("parses the exact boot_note wire payload and adds only the internal discriminator", () => {
    const envelope = parseAgentEventEnvelope(
      snakeToCamel({
        id: "boot-note-1",
        session_id: "S",
        seq: 2,
        role: "system",
        message_type: "boot_note",
        parent_id: null,
        subagent_id: null,
        created_at: "2026-07-27T00:00:00.000Z",
        content: {
          kind: "instant_read",
          text: "A focused onboarding flow.",
          turn_id: "message-1",
        },
      }),
    );

    expect(envelope).toMatchObject({
      messageType: "boot_note",
      content: {
        type: "boot_note",
        kind: "instant_read",
        text: "A focused onboarding flow.",
        turnId: "message-1",
      },
    });
  });

  it("rejects malformed boot_note wire payloads", () => {
    const malformedContents = [
      { text: "Missing kind.", turnId: "message-1" },
      { kind: "other", text: "Wrong kind.", turnId: "message-1" },
      { kind: "instant_read", turnId: "message-1" },
      { kind: "instant_read", text: "Missing turn id." },
      { type: "boot_note", kind: "instant_read", text: "Wire type is not allowed.", turnId: "message-1" },
    ];

    for (const content of malformedContents) {
      expect(() =>
        parseAgentEventEnvelope({
          ...base,
          role: "system",
          messageType: "boot_note",
          content,
        }),
      ).toThrow(/schema mismatch/);
    }
  });

  it("accepts every variant payload", () => {
    const message = parseAgentEventEnvelope({
      ...base,
      messageType: "message",
      content: {
        type: "message",
        role: "user",
        text: "hi",
        messageId: "provider-message-1",
        skills: [{ id: "skill-1", slug: "artifact-planning", name: "Artifact Planning", insertAt: 0 }],
        comments: [
          {
            id: "comment-1",
            text: "Move this CTA up",
            x: 20,
            y: 30,
            page: "index.html",
            viewport: "desktop",
          },
        ],
      },
    });
    expect(message.content.type).toBe("message");
    expect(message.content.skills?.[0]?.slug).toBe("artifact-planning");
    expect(message.content.skills?.[0]?.insertAt).toBe(0);
    expect(message.content.comments?.[0]?.id).toBe("comment-1");
    expect(message.content.messageId).toBe("provider-message-1");

    const thinking = parseAgentEventEnvelope({
      ...base,
      messageType: "thinking",
      content: { type: "thinking", text: "..." },
    });
    expect(thinking.content.type).toBe("thinking");

    const toolUse = parseAgentEventEnvelope({
      ...base,
      messageType: "tool_use",
      content: { type: "tool_use", toolName: "Read", toolUseId: "tu1", input: {} },
    });
    expect(toolUse.content.type).toBe("tool_use");

    const toolResult = parseAgentEventEnvelope({
      ...base,
      messageType: "tool_result",
      role: "tool",
      content: { type: "tool_result", toolUseId: "tu1", output: "ok", isError: false },
    });
    expect(toolResult.content.type).toBe("tool_result");

    const question = parseAgentEventEnvelope({
      ...base,
      messageType: "agent_question",
      content: {
        type: "agent_question",
        questionId: "q1",
        header: "Choice",
        question: "Pick?",
        options: [{ id: "a", label: "A", description: "A" }],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      },
    });
    expect(question.content.type).toBe("agent_question");

    const answer = parseAgentEventEnvelope({
      ...base,
      messageType: "agent_answer",
      role: "user",
      content: {
        type: "agent_answer",
        questionId: "q1",
        selectedOptionIds: ["a"],
        selectedOptions: [{ id: "a", label: "A", description: "A" }],
        freeText: null,
        text: "A",
      },
    });
    expect(answer.content.type).toBe("agent_answer");

    const fileWrite = parseAgentEventEnvelope({
      ...base,
      messageType: "file_write",
      role: "system",
      content: { type: "file_write", path: "index.html", size: 10, mimeType: "text/html", deletedAt: null },
    });
    expect(fileWrite.content.type).toBe("file_write");

    const subAgent = parseAgentEventEnvelope({
      ...base,
      messageType: "sub_agent",
      role: "system",
      content: {
        type: "sub_agent",
        kind: "started",
        agentName: "researcher",
        subagentId: "t1",
        model: "gpt-5.6-sol",
      },
    });
    expect(subAgent.content).toMatchObject({ type: "sub_agent", model: "gpt-5.6-sol" });

    const legacySubAgent = parseAgentEventEnvelope({
      ...base,
      messageType: "sub_agent",
      role: "system",
      content: { type: "sub_agent", kind: "started", agentName: "researcher", subagentId: "t1" },
    });
    expect(legacySubAgent.content).toEqual({
      type: "sub_agent",
      kind: "started",
      agentName: "researcher",
      subagentId: "t1",
    });

    const lifecycle = parseAgentEventEnvelope({
      ...base,
      messageType: "lifecycle",
      role: "system",
      content: {
        type: "lifecycle",
        status: "running",
        usage: {
          model: "claude-opus-4-7",
          inputTokens: 70,
          outputTokens: 19475,
          cacheReadInputTokens: 7958138,
          cacheCreationInputTokens: 163462,
          reasoningTokens: 512,
          costUsd: 1.23,
        },
      },
    });
    expect(lifecycle.content.type).toBe("lifecycle");
    expect(lifecycle.content.usage).toMatchObject({
      model: "claude-opus-4-7",
      inputTokens: 70,
      outputTokens: 19475,
      cacheReadInputTokens: 7958138,
      cacheCreationInputTokens: 163462,
      reasoningTokens: 512,
      costUsd: 1.23,
    });

    const taskVmRecovery = parseAgentEventEnvelope(
      snakeToCamel({
        ...base,
        message_type: "lifecycle",
        role: "system",
        content: {
          type: "lifecycle",
          status: "running",
          task_vm_recovery: {
            state: "failed",
            published_count: 2,
            synced_count: 3,
            skipped_count: 4,
            loss: "known",
            known_loss_count: 1,
          },
        },
      }),
    );
    expect(taskVmRecovery.content).toMatchObject({
      type: "lifecycle",
      taskVmRecovery: {
        state: "failed",
        publishedCount: 2,
        syncedCount: 3,
        skippedCount: 4,
        loss: "known",
        knownLossCount: 1,
      },
    });

    // The worker's wait before resuming a dropped agent run (provider_reconnect).
    const providerReconnect = parseAgentEventEnvelope(
      snakeToCamel({
        ...base,
        message_type: "lifecycle",
        role: "system",
        content: {
          type: "lifecycle",
          status: "running",
          provider_reconnect: { attempt: 2, max_attempts: 10, retry_at: "2026-10-08T05:34:18.000Z" },
        },
      }),
    );
    expect(providerReconnect.content).toMatchObject({
      type: "lifecycle",
      providerReconnect: { attempt: 2, maxAttempts: 10, retryAt: "2026-10-08T05:34:18.000Z" },
    });

    // Rows written before the limit stopped locking the chat still carry limit_resets_at; it parses and drops.
    const providerLimit = parseAgentEventEnvelope(
      snakeToCamel({
        ...base,
        message_type: "lifecycle",
        role: "system",
        content: { type: "lifecycle", status: "error", error_code: "provider_limit", limit_resets_at: 1_760_401_200 },
      }),
    );
    expect(providerLimit.content).toMatchObject({ errorCode: "provider_limit" });
    expect(providerLimit.content).not.toHaveProperty("limitResetsAt");
    // The same wait when the model was at capacity carries its cause.
    const capacityReconnect = parseAgentEventEnvelope(
      snakeToCamel({
        ...base,
        message_type: "lifecycle",
        role: "system",
        content: {
          type: "lifecycle",
          status: "running",
          provider_reconnect: {
            attempt: 1,
            max_attempts: 10,
            retry_at: "2026-10-08T05:34:18.000Z",
            cause: "provider_capacity",
          },
        },
      }),
    );
    expect(capacityReconnect.content).toMatchObject({
      type: "lifecycle",
      providerReconnect: { attempt: 1, cause: "provider_capacity" },
    });

    const err = parseAgentEventEnvelope({
      ...base,
      messageType: "error",
      role: "system",
      content: { type: "error", message: "rate_limit", recoverable: true },
    });
    expect(err.content.type).toBe("error");

    const deferredFailure = parseAgentEventEnvelope({
      ...base,
      messageType: "error",
      role: "system",
      content: {
        type: "error",
        message: "display-only backend copy",
        recoverable: true,
        code: "context_compaction_failed",
        requestId: "2026-07-27T08:09:10.123456Z",
        reason: "summary_timeout",
        turnContinued: true,
      },
    });
    expect(deferredFailure.content).toMatchObject({
      code: "context_compaction_failed",
      requestId: "2026-07-27T08:09:10.123456Z",
      reason: "summary_timeout",
      turnContinued: true,
    });

    const deferredOversize = parseAgentEventEnvelope({
      ...base,
      messageType: "error",
      role: "system",
      content: {
        type: "error",
        message: "display-only backend copy",
        recoverable: false,
        code: "context_compaction_failed",
        requestId: "2026-07-27T08:09:11.123456Z",
        reason: "input_exceeds_summary_limit",
        turnContinued: true,
      },
    });
    expect(deferredOversize.content).toMatchObject({
      code: "context_compaction_failed",
      requestId: "2026-07-27T08:09:11.123456Z",
      reason: "input_exceeds_summary_limit",
      turnContinued: true,
    });

    const deferredBoundary = parseAgentEventEnvelope({
      ...base,
      messageType: "compact_boundary",
      role: "system",
      content: {
        type: "compact_boundary",
        summary: "recap",
        compactedThroughSeq: 8,
        trigger: "deferred",
        requestId: "2026-07-27T08:09:10.123456Z",
      },
    });
    expect(deferredBoundary.content).toMatchObject({
      trigger: "deferred",
      requestId: "2026-07-27T08:09:10.123456Z",
    });

    const modelFallback = parseAgentEventEnvelope({
      ...base,
      messageType: "model_fallback",
      role: "system",
      content: {
        type: "model_fallback",
        trigger: "refusal",
        direction: "retry",
        originalModel: "claude-fable-5-1",
        fallbackModel: "claude-opus-4-8",
        category: "cyber",
        explanation: "Declined by the safety classifier.",
      },
    });
    expect(modelFallback.content).toMatchObject({
      type: "model_fallback",
      originalModel: "claude-fable-5-1",
      fallbackModel: "claude-opus-4-8",
      category: "cyber",
    });

    // category/explanation are optional — an older row without them still parses.
    const modelFallbackMinimal = parseAgentEventEnvelope({
      ...base,
      messageType: "model_fallback",
      role: "system",
      content: {
        type: "model_fallback",
        trigger: "refusal",
        direction: "sticky",
        originalModel: "claude-fable-5-1",
        fallbackModel: "claude-opus-4-8",
      },
    });
    expect(modelFallbackMinimal.content.type).toBe("model_fallback");

    const toolSummary = parseAgentEventEnvelope({
      ...base,
      messageType: "tool_summary",
      role: "system",
      content: { type: "tool_summary", summary: "Read 3 files.", precedingToolUseIds: ["tu1", "tu2"] },
    });
    expect(toolSummary.content).toMatchObject({ type: "tool_summary", summary: "Read 3 files." });
  });

  it("rejects a malformed envelope (missing content.type discriminator)", () => {
    expect(() =>
      parseAgentEventEnvelope({
        ...base,
        messageType: "message",
        content: { role: "assistant", text: "hi" }, // no `type`
      }),
    ).toThrow(/schema mismatch/);
  });

  it("rejects an unknown messageType", () => {
    expect(() =>
      parseAgentEventEnvelope({
        ...base,
        messageType: "banana",
        content: { type: "message", role: "assistant", text: "x" },
      }),
    ).toThrow(/schema mismatch/);
  });

  it("rejects partial or prose-shaped deferred compaction error payloads", () => {
    expect(() =>
      parseAgentEventEnvelope({
        ...base,
        messageType: "error",
        role: "system",
        content: {
          type: "error",
          message: "context_compaction_failed",
          recoverable: true,
          code: "context_compaction_failed",
        },
      }),
    ).toThrow(/schema mismatch/);
  });

  it("rejects deferred boundary correlation on a non-deferred trigger", () => {
    expect(() =>
      parseAgentEventEnvelope({
        ...base,
        messageType: "compact_boundary",
        role: "system",
        content: {
          type: "compact_boundary",
          summary: "recap",
          compactedThroughSeq: 4,
          trigger: "auto",
          requestId: "2026-07-27T08:09:10.123456Z",
        },
      }),
    ).toThrow(/schema mismatch/);
  });
});

describe("parseAgentMessageDeltaEvent", () => {
  it("accepts the named message.delta side event payload", () => {
    expect(
      parseAgentMessageDeltaEvent({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
        textDelta: "Hello",
      }),
    ).toEqual({
      type: "message.delta",
      sessionId: "session-1",
      messageId: "provider-message-1",
      textDelta: "Hello",
    });
  });

  it("rejects malformed message.delta payloads at the API boundary", () => {
    expect(() =>
      parseAgentMessageDeltaEvent({
        type: "message.delta",
        sessionId: "session-1",
        messageId: "provider-message-1",
      }),
    ).toThrow(/schema mismatch/);
  });
});

describe("parseTodoWriteInput", () => {
  it("accepts the SDK shape with mixed statuses", () => {
    const parsed = parseTodoWriteInput({
      todos: [
        { content: "Research", status: "completed", activeForm: "Researching" },
        { content: "Draft", status: "in_progress", activeForm: "Drafting" },
        { content: "Review", status: "pending", activeForm: "Reviewing" },
      ],
    });
    expect(parsed).not.toBeNull();
    expect(parsed?.todos).toHaveLength(3);
    expect(parsed?.todos[1]).toEqual({ content: "Draft", status: "in_progress", activeForm: "Drafting" });
  });

  it("returns null when status is outside the picklist", () => {
    const parsed = parseTodoWriteInput({
      todos: [{ content: "x", status: "done", activeForm: "x" }],
    });
    expect(parsed).toBeNull();
  });

  it("returns null on shallow shape (no todos key, §4 #16)", () => {
    expect(parseTodoWriteInput({})).toBeNull();
    expect(parseTodoWriteInput({ todos: "not-an-array" })).toBeNull();
    expect(parseTodoWriteInput(null)).toBeNull();
  });
});
