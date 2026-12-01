import { describe, expect, test } from "bun:test";
import type { PgPool } from "@/db/pool.ts";
import type { BriefMessageWire } from "@/shared/types/brief-plan.ts";
import {
  findAcceptedAgentMessageReplay,
  findAgentMessageRetryAttempt,
  loadAgentMessageRetrySource,
  resolveCursorOperationalRetryFallback,
  resolveRetryRequestedIdentity,
} from "../agent-message-retry.ts";

const TASK_ID = "00000000-0000-4000-8000-000000000101";
const SESSION_ID = "00000000-0000-4000-8000-000000000102";
const MESSAGE_ID = "00000000-0000-4000-8000-000000000103";
const SKILL_ID = "00000000-0000-4000-8000-000000000104";
const FILE_ID = "00000000-0000-4000-8000-000000000105";
const MASK_ID = "00000000-0000-4000-8000-000000000106";

function poolReturning(row: Record<string, unknown> | null): PgPool {
  return {
    query: async () => ({ rows: row ? [row] : [] }),
  } as unknown as PgPool;
}

function retryRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: MESSAGE_ID,
    session_id: SESSION_ID,
    task_id: TASK_ID,
    session_status: "idle",
    provider: "codex",
    requested_model: "gpt-5.5",
    seq: "1",
    role: "user",
    message_type: "message",
    content: {
      type: "message",
      role: "user",
      text: "Build the selected shot",
      skills: [{ id: SKILL_ID, slug: "motion", name: "Motion", insertAt: 6 }],
      attachments: [
        {
          type: "image",
          fileId: FILE_ID,
          name: "frame.png",
          mimeType: "image/png",
          workspacePath: "references/frame.png",
          insertAt: 9,
          mask: {
            fileId: MASK_ID,
            name: "mask.png",
            mimeType: "image/png",
            workspacePath: "references/mask.png",
          },
        },
      ],
      videoContext: {
        videoProjectId: "video-project-1",
        graphRevision: 7,
        nodeId: "shot-1",
        nodeType: "video_generation",
        assetId: "take-2",
      },
      artifactContext: {
        bundleRoot: "decks/launch",
        activeFile: "decks/launch/slides/slide-02/index.html",
      },
      executionContext: {
        provider: "codex",
        model: "gpt-5.5",
        imageModel: "openai/gpt-5-image",
        videoModel: "kwaivgi/kling-v3.0-pro",
        reasoningEffort: "xhigh",
      },
    },
    ...overrides,
  };
}

describe("agent message retry source", () => {
  test("uses the original native selection only after a typed Cursor suppression", () => {
    const source = {
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      provider: "cursor" as const,
      model: "cursor/claude-opus-5-high",
      content: "Build the selected shot",
      skillIds: [],
      skillPlacements: [],
      attachments: [],
      executionContext: {
        provider: "cursor" as const,
        model: "cursor/claude-opus-5-high",
        requestedProvider: "claude" as const,
        requestedModel: "claude-opus-5",
      },
    };
    expect(resolveCursorOperationalRetryFallback(source, false)).toBeNull();
    expect(resolveCursorOperationalRetryFallback(source, true)).toEqual({
      provider: "claude",
      model: "claude-opus-5",
    });
  });
  test("inherits the ask the source turn recorded, never the route it ran on", () => {
    const base = {
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      content: "Build the selected shot",
      skillIds: [],
      skillPlacements: [],
      attachments: [],
    };

    // Routed away from the native ask: the ask survives, the route does not.
    expect(
      resolveRetryRequestedIdentity({
        ...base,
        provider: "cursor",
        model: "cursor/claude-opus-5-high",
        executionContext: {
          provider: "cursor",
          model: "cursor/claude-opus-5-high",
          requestedProvider: "claude",
          requestedModel: "claude-opus-5",
        },
      }),
    ).toEqual({ provider: "claude", model: "claude-opus-5" });

    // A recorded provider with no recorded model asked for that provider's
    // default; borrowing the effective model would invent a request.
    expect(
      resolveRetryRequestedIdentity({
        ...base,
        provider: "cursor",
        model: "cursor/claude-opus-5-high",
        executionContext: { provider: "cursor", model: "cursor/claude-opus-5-high", requestedProvider: "claude" },
      }),
    ).toEqual({ provider: "claude" });

    // Pre-provenance rows carry no recorded ask, so the effective pair is the
    // only ask on record and passes through unchanged.
    expect(resolveRetryRequestedIdentity({ ...base, provider: "codex", model: "gpt-5.5" })).toEqual({
      provider: "codex",
      model: "gpt-5.5",
    });
    expect(
      resolveRetryRequestedIdentity({
        ...base,
        provider: "codex",
        model: "gpt-5.5",
        executionContext: { provider: "codex", model: "gpt-5.5" },
      }),
    ).toEqual({ provider: "codex", model: "gpt-5.5" });
  });

  test("keeps an inherited Fable 5.1 retry identity on Fable 5.1", () => {
    const base = {
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      provider: "claude" as const,
      model: "claude-fable-5-1",
      content: "Retry the failed turn",
      skillIds: [],
      skillPlacements: [],
      attachments: [],
    };

    expect(resolveRetryRequestedIdentity(base)).toEqual({ provider: "claude", model: "claude-fable-5-1" });
    expect(
      resolveRetryRequestedIdentity({
        ...base,
        executionContext: {
          provider: "claude",
          model: "claude-fable-5-1",
          requestedProvider: "claude",
          requestedModel: "claude-fable-5-1",
        },
      }),
    ).toEqual({ provider: "claude", model: "claude-fable-5-1" });
  });

  test("reconstructs persisted skills, attachments, Video Studio context, and artifact context", async () => {
    const source = await loadAgentMessageRetrySource(poolReturning(retryRow()), {
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
    });

    expect(source).toEqual({
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      provider: "codex",
      model: "gpt-5.5",
      content: "Build the selected shot",
      skillIds: [SKILL_ID],
      skillPlacements: [{ skillId: SKILL_ID, insertAt: 6 }],
      attachments: [{ type: "image", fileId: FILE_ID, mask: { fileId: MASK_ID }, insertAt: 9 }],
      executionContext: {
        provider: "codex",
        model: "gpt-5.5",
        imageModel: "openai/gpt-5-image",
        videoModel: "kwaivgi/kling-v3.0-pro",
        reasoningEffort: "xhigh",
      },
      videoContext: {
        videoProjectId: "video-project-1",
        graphRevision: 7,
        nodeId: "shot-1",
        nodeType: "video_generation",
        assetId: "take-2",
      },
      artifactContext: {
        bundleRoot: "decks/launch",
        activeFile: "decks/launch/slides/slide-02/index.html",
      },
    });
  });

  test("rejects a user message outside the requested task without leaking its existence", async () => {
    const source = loadAgentMessageRetrySource(
      poolReturning(retryRow({ task_id: "00000000-0000-4000-8000-000000000999" })),
      { taskId: TASK_ID, messageId: MESSAGE_ID },
    );

    await expect(source).rejects.toThrow("must reference a user message for this task");
  });

  test("rejects malformed nested persisted context instead of silently dropping it", async () => {
    const malformed = retryRow();
    malformed.content = {
      ...(malformed.content as Record<string, unknown>),
      videoContext: { videoProjectId: "video-project-1", graphRevision: -1 },
    };

    await expect(
      loadAgentMessageRetrySource(poolReturning(malformed), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).rejects.toThrow("must reference a user message for this task");
  });

  test("keeps the planned brief the source message carried, and refuses a malformed one", async () => {
    const brief: BriefMessageWire = {
      deliverable: "landing_page",
      summary: null,
      outcome: "skip",
      rounds: [
        {
          questions: [
            {
              id: "mainGoal",
              topic: "goal",
              header: "Goal",
              text: "What should it do?",
              kind: "text",
              options: [],
              allowOther: false,
            },
          ],
          answers: [{ question_id: "mainGoal", text: "Sell tickets" }],
        },
      ],
    };
    const planned = retryRow();
    planned.content = { ...(planned.content as Record<string, unknown>), brief };
    const source = await loadAgentMessageRetrySource(poolReturning(planned), {
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
    });
    expect(source.brief).toEqual(brief);

    const malformed = retryRow();
    malformed.content = { ...(malformed.content as Record<string, unknown>), brief: { ...brief, rounds: "none" } };
    await expect(
      loadAgentMessageRetrySource(poolReturning(malformed), { taskId: TASK_ID, messageId: MESSAGE_ID }),
    ).rejects.toThrow("must reference a user message for this task");
  });

  test("uses durable session provider/model and no client overrides for legacy rows", async () => {
    const legacy = retryRow({ provider: "opencode", requested_model: "z-ai/glm-5.2" });
    const content = legacy.content as Record<string, unknown>;
    delete content.executionContext;

    const source = await loadAgentMessageRetrySource(poolReturning(legacy), {
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
    });

    expect(source.provider).toBe("opencode");
    expect(source.model).toBe("z-ai/glm-5.2");
    expect(source.executionContext).toBeUndefined();
  });

  test("does not fall back to a mutable session model for modern persisted context", async () => {
    const modern = retryRow({ requested_model: "gpt-5.6-luna" });
    modern.content = {
      ...(modern.content as Record<string, unknown>),
      executionContext: {
        provider: "codex",
        imageModel: "openai/gpt-5-image",
      },
    };

    const source = await loadAgentMessageRetrySource(poolReturning(modern), {
      taskId: TASK_ID,
      messageId: MESSAGE_ID,
    });

    expect(source.model).toBeUndefined();
    expect(source.executionContext).toEqual({
      provider: "codex",
      imageModel: "openai/gpt-5-image",
    });
  });

  test("finds a stable retry attempt and returns null when it does not exist", async () => {
    await expect(
      findAgentMessageRetryAttempt(poolReturning(retryRow()), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toEqual({
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      sessionStatus: "idle",
    });
    await expect(
      findAgentMessageRetryAttempt(poolReturning(null), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toBeNull();
  });

  test("finds only same-task server-owned user messages for normal-send replay", async () => {
    const replayRow = (acceptedResponseQueued: boolean | undefined, seq: string) => {
      const row = retryRow({ seq });
      row.content = {
        ...(row.content as Record<string, unknown>),
        executionContext: {
          ...((row.content as Record<string, unknown>).executionContext as Record<string, unknown>),
          ...(acceptedResponseQueued === undefined ? {} : { acceptedResponseQueued }),
        },
      };
      return row;
    };
    await expect(
      findAcceptedAgentMessageReplay(poolReturning(replayRow(false, "2")), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toEqual({
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      queued: false,
    });
    await expect(
      findAcceptedAgentMessageReplay(poolReturning(replayRow(true, "1")), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toEqual({
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      queued: true,
    });
    await expect(
      findAcceptedAgentMessageReplay(poolReturning(replayRow(undefined, "2")), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toEqual({
      messageId: MESSAGE_ID,
      sessionId: SESSION_ID,
      queued: false,
    });
    await expect(
      findAcceptedAgentMessageReplay(poolReturning(retryRow({ task_id: "00000000-0000-4000-8000-000000000999" })), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toBeNull();
    await expect(
      findAcceptedAgentMessageReplay(poolReturning(retryRow({ role: "assistant" })), {
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).resolves.toBeNull();
  });
});
