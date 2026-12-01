import { describe, expect, test } from "bun:test";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import {
  AGENT_MODELS_BY_PROVIDER,
  appendAndPublishUserMessage,
  assertSelectableModel,
  assertSupportedModel,
  buildQueuedLifecycleEnvelope,
  deriveAgentMessageId,
  deriveAgentRetryMessageId,
  publishQueuedLifecycle,
} from "../turn-start.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TASK_ID = "00000000-0000-4000-8000-0000000000bb";

function fakeStore(latest: number) {
  const appended: AgentEventEnvelope[] = [];
  const store = {
    latestSeq: async () => latest,
    appendMessage: async (env: AgentEventEnvelope) => {
      appended.push(env);
    },
  } as unknown as AgentSessionStore;
  return { store, appended };
}

function fakeBus() {
  const published: AgentEventEnvelope[] = [];
  const bus = { publish: (env: AgentEventEnvelope) => published.push(env) } as unknown as ChatEventBus;
  return { bus, published };
}

describe("assertSupportedModel", () => {
  test("passes for undefined (use default) and a supported model", () => {
    expect(() => assertSupportedModel(undefined, "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-fable-5", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-fable-5-2", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-fable-5-1", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-opus-5", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-opus-5-5", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-opus-4-8[1m]", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-sonnet-5", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-sonnet-5-5", "claude")).not.toThrow();
    expect(() => assertSupportedModel("claude-haiku-5-5", "claude")).not.toThrow();
    expect(() => assertSupportedModel("gpt-6.1-sol", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-6.1-terra", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-6-luna", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-5.3-codex", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-5.5", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-5.6-sol", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-5.6-terra", "codex")).not.toThrow();
    expect(() => assertSupportedModel("gpt-5.6-luna", "codex")).not.toThrow();
    expect(() => assertSupportedModel("z-ai/glm-5.2", "opencode")).not.toThrow();
    expect(() => assertSupportedModel("z-ai/glm-5.3", "opencode")).not.toThrow();
    expect(() => assertSupportedModel("moonshotai/kimi-k3", "opencode")).not.toThrow();
    expect(() => assertSupportedModel("cursor/gemini-3.7-flash-high", "cursor")).not.toThrow();
    expect(() => assertSupportedModel("cursor/gemini-3.8-flash-high", "cursor")).not.toThrow();
    expect(() => assertSupportedModel("cursor/cursor-grok-4.6-high", "cursor")).not.toThrow();
    expect(() => assertSupportedModel("cursor/grok-4.7-high", "cursor")).not.toThrow();
  });
  test("throws for an unsupported model / wrong provider", () => {
    expect(() => assertSupportedModel("gpt-5.5", "claude")).toThrow();
    expect(() => assertSupportedModel("z-ai/glm-5.2", "codex")).toThrow();
    expect(() => assertSupportedModel("z-ai/glm-5.2", "claude")).toThrow();
    expect(() => assertSupportedModel("moonshotai/kimi-k3", "codex")).toThrow();
    expect(() => assertSupportedModel("cursor/gemini-3.6-flash-high", "cursor")).toThrow();
    expect(() => assertSupportedModel("cursor/cursor-grok-4.5-high", "cursor")).toThrow();
    expect(() => assertSupportedModel("not-a-model", "claude")).toThrow();
  });

  test("accepts exactly this set of models, and the catalog is what decides", () => {
    // The accepted set is projected from the capability catalog rather than
    // retyped here, so the risk this pins is the one the projection creates: a
    // catalog edit silently widening or narrowing what the provider boundary
    // will take. Nothing else in the repo states the whole set as a literal.
    expect({
      claude: [...AGENT_MODELS_BY_PROVIDER.claude].toSorted(),
      codex: [...AGENT_MODELS_BY_PROVIDER.codex].toSorted(),
      opencode: [...AGENT_MODELS_BY_PROVIDER.opencode].toSorted(),
      cursor: [...AGENT_MODELS_BY_PROVIDER.cursor].toSorted(),
    }).toEqual({
      claude: [
        "claude-fable-5",
        "claude-fable-5-1",
        "claude-fable-5-2",
        "claude-haiku-4-5",
        "claude-haiku-5-5",
        "claude-opus-4-8[1m]",
        "claude-opus-5",
        "claude-opus-5-5",
        "claude-sonnet-4-6",
        "claude-sonnet-5",
        "claude-sonnet-5-5",
      ],
      codex: [
        "gpt-5.3-codex",
        "gpt-5.5",
        "gpt-5.6-luna",
        "gpt-5.6-sol",
        "gpt-5.6-terra",
        "gpt-6-astra",
        "gpt-6-luna",
        "gpt-6.1-sol",
        "gpt-6.1-terra",
      ],
      opencode: ["moonshotai/kimi-k3", "z-ai/glm-5.2", "z-ai/glm-5.3"],
      cursor: [
        "cursor/claude-fable-5-high",
        "cursor/claude-opus-4-8-high",
        "cursor/claude-opus-5-high",
        "cursor/claude-sonnet-5-high",
        "cursor/composer-2.5",
        "cursor/cursor-grok-4.6-high",
        "cursor/gemini-3.1-pro",
        "cursor/gemini-3.7-flash-high",
        "cursor/gemini-3.8-flash-high",
        "cursor/glm-5.2-high",
        "cursor/glm-5.2-max",
        "cursor/gpt-5.3-codex",
        "cursor/gpt-5.5-high",
        "cursor/gpt-5.6-luna-high",
        "cursor/gpt-5.6-sol-high",
        "cursor/gpt-5.6-terra-high",
        "cursor/grok-4.7-high",
        "cursor/kimi-k3-high",
      ],
    });
  });
});

describe("assertSelectableModel", () => {
  test("accepts current picker models and rejects replay-only catalog rows", () => {
    expect(() => assertSelectableModel(undefined, "claude")).not.toThrow();
    expect(() => assertSelectableModel("claude-fable-5-2", "claude")).not.toThrow();
    expect(() => assertSelectableModel("claude-opus-5-5", "claude")).not.toThrow();
    expect(() => assertSelectableModel("gpt-6.1-terra", "codex")).not.toThrow();

    expect(() => assertSelectableModel("claude-fable-5-1", "claude")).toThrow("model is not selectable for new turns");
    expect(() => assertSelectableModel("gpt-5.6-terra", "codex")).toThrow("model is not selectable for new turns");
    expect(() => assertSelectableModel("gpt-5.3-codex", "codex")).toThrow("model is not selectable for new turns");

    expect(() => assertSelectableModel("claude-fable-5", "claude")).toThrow("model is not selectable for new turns");
    expect(() => assertSelectableModel("claude-opus-5", "claude")).toThrow("model is not selectable for new turns");
    expect(() => assertSelectableModel("claude-opus-4-8[1m]", "claude")).toThrow(
      "model is not selectable for new turns",
    );
  });
});

describe("deriveAgentMessageId", () => {
  test("is deterministic: the same task and Idempotency-Key always map to the same id", () => {
    const key = "retry-key-same-send";
    expect(deriveAgentMessageId(TASK_ID, key)).toBe(deriveAgentMessageId(TASK_ID, key));
  });

  test("distinct keys and tasks map to distinct ids", () => {
    expect(deriveAgentMessageId(TASK_ID, "key-a")).not.toBe(deriveAgentMessageId(TASK_ID, "key-b"));
    expect(deriveAgentMessageId(TASK_ID, "key-a")).not.toBe(
      deriveAgentMessageId("00000000-0000-4000-8000-0000000000cc", "key-a"),
    );
  });

  test("returns a valid lowercase UUID (usable as agent_messages.id)", () => {
    const id = deriveAgentMessageId(TASK_ID, "some-idempotency-key");
    expect(id).toMatch(UUID_RE);
  });

  // Characterization: pin one mapping so an accidental algorithm change can't
  // silently break cross-deploy idempotency (a retry after deploy must still
  // resolve to the same row id). Wire-visible value — AGENTS.md § Non-negotiable implementation rules.
  test("pins a known key→id mapping", () => {
    expect(deriveAgentMessageId(TASK_ID, "retry-me")).toBe("2912cb32-2a02-55a5-a13a-cb4ca75dca66");
  });
});

describe("deriveAgentRetryMessageId", () => {
  const sourceMessageId = "00000000-0000-4000-8000-0000000000dd";

  test("is deterministic for one source request and changes for a different source", () => {
    expect(deriveAgentRetryMessageId(TASK_ID, "retry-me", sourceMessageId)).toBe(
      deriveAgentRetryMessageId(TASK_ID, "retry-me", sourceMessageId),
    );
    expect(deriveAgentRetryMessageId(TASK_ID, "retry-me", sourceMessageId)).not.toBe(
      deriveAgentRetryMessageId(TASK_ID, "retry-me", "00000000-0000-4000-8000-0000000000ee"),
    );
  });

  test("cannot collide with the original message id derived from the retained key", () => {
    expect(deriveAgentRetryMessageId(TASK_ID, "retry-me", sourceMessageId)).not.toBe(
      deriveAgentMessageId(TASK_ID, "retry-me"),
    );
  });

  test("returns a valid lowercase UUID usable as a global agent_messages primary key", () => {
    expect(deriveAgentRetryMessageId(TASK_ID, "retry-me", sourceMessageId)).toMatch(UUID_RE);
  });
});

describe("appendAndPublishUserMessage", () => {
  test("builds a user message at latestSeq+1 and both persists and broadcasts it", async () => {
    const { store, appended } = fakeStore(7);
    const { bus, published } = fakeBus();
    const env = await appendAndPublishUserMessage({
      store,
      bus,
      sessionId: "s1",
      content: "digest yesterday",
      author: { id: "user-1", email: "ada@example.test", name: "Ada", avatarUrl: "/api/users/user-1/avatar" },
      skills: [],
      attachments: [],
      messageId: "m1",
    });
    expect(env.id).toBe("m1");
    expect(env.seq).toBe(8);
    expect(env.role).toBe("user");
    expect(env.content).toMatchObject({
      type: "message",
      role: "user",
      text: "digest yesterday",
      author: { id: "user-1", name: "Ada" },
    });
    expect(appended).toHaveLength(1);
    expect(published).toHaveLength(1);
    expect(published[0]!.id).toBe("m1");
    // No selection → the persisted content must not grow context keys.
    expect("videoContext" in env.content).toBe(false);
    expect("artifactContext" in env.content).toBe(false);
  });

  test("persists the Video Studio selection context inside the message content", async () => {
    const { store, appended } = fakeStore(0);
    const { bus } = fakeBus();
    const videoContext = {
      videoProjectId: "00000000-0000-4000-8000-000000000001",
      nodeId: "00000000-0000-4000-8000-0000000000a2",
      nodeType: "video_generation" as const,
    };
    const env = await appendAndPublishUserMessage({
      store,
      bus,
      sessionId: "s1",
      content: "make the intro shot longer",
      author: { id: "user-1", email: "ada@example.test", name: "Ada", avatarUrl: null },
      skills: [],
      attachments: [],
      videoContext,
      messageId: "m2",
    });
    expect(env.content).toMatchObject({ type: "message", role: "user", videoContext });
    expect(appended[0]?.content).toMatchObject({ videoContext });
  });

  test("persists artifact context inside the user message content", async () => {
    const { store, appended } = fakeStore(0);
    const { bus } = fakeBus();
    const artifactContext = {
      bundleRoot: "decks/sales",
      activeFile: "decks/sales/slides/slide-01/index.html",
    };
    const env = await appendAndPublishUserMessage({
      store,
      bus,
      sessionId: "s1",
      content: "update this slide",
      author: { id: "user-1", email: "ada@example.test", name: "Ada", avatarUrl: null },
      skills: [],
      attachments: [],
      artifactContext,
      messageId: "m-artifact",
    });

    expect(env.content).toMatchObject({ type: "message", role: "user", artifactContext });
    expect(appended[0]?.content).toMatchObject({ artifactContext });
  });
});

describe("publishQueuedLifecycle", () => {
  test("builds the same queued lifecycle shape for every durable admission path", () => {
    const createdAt = new Date("2026-10-11T00:00:00.000Z");
    expect(buildQueuedLifecycleEnvelope({ sessionId: "s1", seq: 9, id: "lifecycle-1", createdAt })).toEqual({
      id: "lifecycle-1",
      session_id: "s1",
      seq: 9,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "queued" },
      parent_id: null,
      subagent_id: null,
      created_at: createdAt,
    });
  });

  test("emits a queued lifecycle envelope at afterSeq+1", async () => {
    const { store, appended } = fakeStore(0);
    const { bus, published } = fakeBus();
    const env = await publishQueuedLifecycle({ store, bus, sessionId: "s1", afterSeq: 8 });
    expect(env.seq).toBe(9);
    expect(env.message_type).toBe("lifecycle");
    expect(env.content).toMatchObject({ type: "lifecycle", status: "queued" });
    expect(appended).toHaveLength(1);
    expect(published).toHaveLength(1);
  });
});
