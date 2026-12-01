import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { filterActiveOverlayEnvelopes } from "../../components/chat/active-overlay-envelopes";
import type { TaskConversationTaskState } from "../../stores/task-conversation-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const {
  canDiscoverTaskSession,
  canUseTaskConversationExecution,
  projectTaskConversationPresentation,
  resetTaskConversationScrollAuthority,
  taskConversationAccessForAuth,
} = await import("../use-task-conversation");

describe("taskConversationAccessForAuth", () => {
  it("keys cache ownership by user/team and the monotonic access generation", () => {
    expect(taskConversationAccessForAuth({ id: "user-1", teamId: "team-1" }, 4)).toEqual({
      principalKey: "user-1:team-1",
      generation: 4,
    });
    expect(taskConversationAccessForAuth({ id: "user-1", teamId: null }, 5)).toEqual({
      principalKey: "user-1:no-team",
      generation: 5,
    });
  });

  it("does not create an access scope before authentication resolves", () => {
    expect(taskConversationAccessForAuth(null, 9)).toBeNull();
  });

  it("permits execution only for an authorized, server-loaded task generation, discovery from its first request", () => {
    const access = { principalKey: "user-1:team-1", generation: 4 };
    const task = {
      principalKey: access.principalKey,
      accessGeneration: access.generation,
      items: [],
      nextCursor: null,
      hasMore: false,
      loadState: "ready" as const,
      error: null,
      pageLoading: false,
      pageError: null,
      accessDenied: false,
      stateGeneration: 1,
      latestRequestGeneration: 1,
      pageRequestGeneration: 0,
      recoveryRequestGeneration: 0,
      adoptionGeneration: 0,
      activeSessionId: null,
      activeEpochIndex: null,
      scrollTop: 0,
      followsTail: true,
    };

    expect(canUseTaskConversationExecution("task-a", access, task)).toBe(true);
    expect(canUseTaskConversationExecution("task-a", access, { ...task, principalKey: "user-b:team-a" })).toBe(false);
    expect(canUseTaskConversationExecution("task-a", access, { ...task, accessDenied: true })).toBe(false);
    expect(canUseTaskConversationExecution("task-a", { ...access, generation: 5 }, task)).toBe(false);
    expect(canUseTaskConversationExecution("task-a", access, { ...task, loadState: "initial_loading" })).toBe(false);
    // Session discovery may start with the first page, never before history is asked for.
    expect(canDiscoverTaskSession("task-a", access, { ...task, loadState: "initial_loading" })).toBe(true);
    expect(canDiscoverTaskSession("task-a", access, task)).toBe(true);
    expect(canDiscoverTaskSession("task-a", access, { ...task, loadState: "idle" })).toBe(false);
    expect(canDiscoverTaskSession("task-a", access, { ...task, accessDenied: true })).toBe(false);
    expect(canDiscoverTaskSession("task-a", access, { ...task, principalKey: "user-b:team-a" })).toBe(false);
    expect(canDiscoverTaskSession("task-a", { ...access, generation: 5 }, task)).toBe(false);
  });
});

describe("resetTaskConversationScrollAuthority", () => {
  it("drops every page-local reading-position authority after access loss", () => {
    const authority = {
      explicitCheckpointSelectionRef: { current: "message-1" },
      followChatTailRef: { current: false },
      autoScrolledTaskRef: { current: "task-a" },
      scrollerRef: { current: { scrollTop: 640 } },
    };

    resetTaskConversationScrollAuthority(authority);

    expect(authority).toEqual({
      explicitCheckpointSelectionRef: { current: null },
      followChatTailRef: { current: true },
      autoScrolledTaskRef: { current: null },
      scrollerRef: { current: { scrollTop: 0 } },
    });
  });
});

describe("projectTaskConversationPresentation", () => {
  it("leaves the open question to the live chat tail instead of drawing it in history", () => {
    const base = { epochIndex: 1, sourceSessionId: "session-1" };
    const task = {
      principalKey: "user-1:team-1",
      accessGeneration: 4,
      items: [
        {
          ...base,
          id: "ask",
          seq: 2,
          createdAt: "2026-10-25T12:00:00.000Z",
          type: "question" as const,
          questionId: "question-1",
          header: "Approval",
          question: "Approve the plan?",
          options: [],
          multiSelect: false,
          allowFreeText: true,
          status: "pending" as const,
          selectedOptionIds: [],
          freeText: null,
        },
        {
          ...base,
          id: "after",
          seq: 3,
          createdAt: "2026-10-25T12:01:00.000Z",
          type: "message" as const,
          role: "assistant" as const,
          text: "Pick an option on the approval question.",
        },
      ],
      nextCursor: null,
      hasMore: false,
      loadState: "ready",
      error: null,
      pageLoading: false,
      pageError: null,
      accessDenied: false,
      stateGeneration: 1,
      latestRequestGeneration: 1,
      pageRequestGeneration: 0,
      recoveryRequestGeneration: 0,
      adoptionGeneration: 1,
      activeSessionId: "session-1",
      activeEpochIndex: 1,
      scrollTop: 0,
      followsTail: true,
    } satisfies TaskConversationTaskState;
    const openQuestion: AgentEventEnvelope = {
      id: "ask",
      sessionId: "session-1",
      seq: 2,
      role: "assistant",
      messageType: "agent_question",
      content: {
        type: "agent_question",
        questionId: "question-1",
        header: "Approval",
        question: "Approve the plan?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      },
      parentId: null,
      subagentId: null,
      createdAt: "2026-10-25T12:00:00.000Z",
    };

    // History alone (the page streams only what arrives after it) and the live replay both pin it.
    for (const live of [[], [openQuestion]]) {
      const presentation = projectTaskConversationPresentation(task, live, "awaiting_user");
      expect(presentation.openQuestion?.id).toBe("ask");
      expect(presentation.conversationItems.map((item) => item.id)).toEqual(["after"]);
    }
    const answeredByMessage = projectTaskConversationPresentation(
      task,
      [
        {
          ...openQuestion,
          id: "reply",
          seq: 4,
          role: "user",
          messageType: "message",
          content: { type: "message", role: "user", text: "Approve" },
        },
      ],
      "running",
    );
    // The same question under a different stream id still draws only once.
    const liveUnderOtherId = projectTaskConversationPresentation(
      task,
      [{ ...openQuestion, id: "live-ask" }],
      "awaiting_user",
    );
    expect(liveUnderOtherId.openQuestion?.id).toBe("live-ask");
    expect(liveUnderOtherId.conversationItems.map((item) => item.id)).toEqual(["after"]);
    expect(answeredByMessage.openQuestion).toBeNull();
    expect(answeredByMessage.conversationItems.map((item) => item.id)).toEqual(["ask", "after"]);
  });

  it("keeps completed Cursor history visible when an idle Terra session initializes", () => {
    const task: TaskConversationTaskState = {
      principalKey: "user-1:team-1",
      accessGeneration: 4,
      items: [
        {
          id: "cursor-turn",
          epochIndex: 1,
          seq: 1,
          createdAt: "2026-07-27T12:00:00.000Z",
          type: "message",
          sourceSessionId: "session-cursor",
          role: "assistant",
          text: "Cursor's completed turn",
          model: "gemini-2.5-pro",
        },
        {
          id: "terra-turn",
          epochIndex: 2,
          seq: 1,
          createdAt: "2026-07-27T12:01:00.000Z",
          type: "message",
          sourceSessionId: "session-terra",
          role: "assistant",
          text: "Terra's current turn",
          model: "gpt-5.6-terra",
        },
      ],
      nextCursor: null,
      hasMore: false,
      loadState: "ready",
      error: null,
      pageLoading: false,
      pageError: null,
      accessDenied: false,
      stateGeneration: 1,
      latestRequestGeneration: 1,
      pageRequestGeneration: 0,
      recoveryRequestGeneration: 0,
      adoptionGeneration: 1,
      activeSessionId: "session-terra",
      activeEpochIndex: 2,
      scrollTop: 0,
      followsTail: true,
    };

    const presentation = projectTaskConversationPresentation(task, [], "idle");

    expect(presentation.hasActiveWorkPreview).toBe(false);
    expect(presentation.conversationItems.map((item) => item.id)).toEqual(["cursor-turn", "terra-turn"]);
    expect(presentation.visibleTaskConversation?.items).toBe(task.items);
  });

  it("keeps Cursor history visible when a live Terra replay has a provisional colliding epoch", () => {
    const task: TaskConversationTaskState = {
      principalKey: "user-1:team-1",
      accessGeneration: 4,
      items: [
        {
          id: "cursor-turn",
          epochIndex: 1,
          seq: 1,
          createdAt: "2026-07-27T12:00:00.000Z",
          type: "message",
          sourceSessionId: "session-cursor",
          role: "assistant",
          text: "Cursor's completed turn",
          model: "gemini-2.5-pro",
        },
        {
          id: "terra-live",
          epochIndex: 1,
          seq: 2,
          createdAt: "2026-07-27T12:01:00.000Z",
          type: "message",
          sourceSessionId: "session-terra",
          role: "assistant",
          text: "Terra's live replay",
          model: "gpt-5.6-terra",
        },
      ],
      nextCursor: null,
      hasMore: false,
      loadState: "ready",
      error: null,
      pageLoading: false,
      pageError: null,
      accessDenied: false,
      stateGeneration: 1,
      latestRequestGeneration: 1,
      pageRequestGeneration: 0,
      recoveryRequestGeneration: 0,
      adoptionGeneration: 1,
      activeSessionId: "session-terra",
      activeEpochIndex: 1,
      scrollTop: 0,
      followsTail: true,
    };
    const terraReplay: readonly AgentEventEnvelope[] = [
      {
        id: "terra-user",
        sessionId: "session-terra",
        seq: 1,
        role: "user",
        messageType: "message",
        content: { type: "message", role: "user", text: "Continue with Terra" },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T12:00:30.000Z",
      },
      {
        id: "terra-running",
        sessionId: "session-terra",
        seq: 2,
        role: "system",
        messageType: "lifecycle",
        content: { type: "lifecycle", status: "running" },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T12:00:45.000Z",
      },
      {
        id: "terra-live",
        sessionId: "session-terra",
        seq: 3,
        role: "assistant",
        messageType: "message",
        content: { type: "message", role: "assistant", text: "Terra's live replay" },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T12:01:00.000Z",
      },
    ];

    const presentation = projectTaskConversationPresentation(task, terraReplay, "running");

    expect(presentation.hasActiveWorkPreview).toBe(true);
    expect(presentation.conversationItems.map((item) => item.id)).toEqual(["cursor-turn"]);
    expect(presentation.durableConversationEnvelopeIds).toEqual(new Set(["cursor-turn"]));
  });

  it("lets the live replay own the active user prompt while preserving its durable receipt as metadata", () => {
    const task: TaskConversationTaskState = {
      principalKey: "user-1:team-1",
      accessGeneration: 4,
      items: [
        {
          id: "active-user",
          epochIndex: 1,
          seq: 1,
          createdAt: "2026-07-27T12:00:00.000Z",
          type: "message",
          sourceSessionId: "session-cursor",
          role: "user",
          text: "Create an image",
          model: null,
          receipt: {
            requestedProvider: "codex",
            requestedModel: "gpt-5.6-terra",
            effectiveProvider: "cursor",
            effectiveModel: "cursor/gpt-5.6-terra-high",
            reasoningEffort: "high",
            reason: "cursor",
            studioMediaFunding: "studio",
            hostObservedImageGen: { model: "openai/gpt-5-image", funding: "studio" },
          },
        },
      ],
      nextCursor: null,
      hasMore: false,
      loadState: "ready",
      error: null,
      pageLoading: false,
      pageError: null,
      accessDenied: false,
      stateGeneration: 1,
      latestRequestGeneration: 1,
      pageRequestGeneration: 0,
      recoveryRequestGeneration: 0,
      adoptionGeneration: 1,
      activeSessionId: "session-cursor",
      activeEpochIndex: 1,
      scrollTop: 0,
      followsTail: true,
    };
    const replay: AgentEventEnvelope[] = [
      {
        id: "active-user",
        sessionId: "session-cursor",
        seq: 1,
        role: "user",
        messageType: "message",
        content: { type: "message", role: "user", text: "Create an image" },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T12:00:00.000Z",
      },
      {
        id: "active-tool",
        sessionId: "session-cursor",
        seq: 2,
        role: "assistant",
        messageType: "tool_use",
        content: { type: "tool_use", toolName: "imagegen", toolUseId: "tool-1", input: {} },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T12:00:01.000Z",
      },
    ];

    const presentation = projectTaskConversationPresentation(task, replay, "running");

    expect(presentation.hasActiveWorkPreview).toBe(true);
    expect(presentation.conversationItems).toEqual([]);
    expect(presentation.durableConversationEnvelopeIds).toEqual(new Set());
    expect(task.items[0]).toHaveProperty("receipt");
  });
});

/**
 * Regression guard for the way this notice first went invisible in the real
 * product: the durable reply a recovered turn produced is exactly the message
 * the active replay covers, so `conversationItems` has already dropped it. A
 * notice map built from that filtered list is empty precisely when a notice
 * exists, and the feature renders in every test while showing nothing on the
 * one screen the affected designer opens.
 */
describe("projectTaskConversationPresentation settlement notices", () => {
  const settlement = {
    state: "settled",
    supportId: null,
    primary: null,
    secondary: null,
  } as const;

  function taskWithRecoveredReply(): TaskConversationTaskState {
    return {
      principalKey: "user-1:team-1",
      accessGeneration: 4,
      items: [
        {
          id: "recovered-prompt",
          epochIndex: 1,
          seq: 1,
          createdAt: "2026-07-27T12:00:00.000Z",
          type: "message",
          sourceSessionId: "session-cursor",
          role: "user",
          text: "Test",
          model: null,
        },
        {
          id: "recovered-reply",
          epochIndex: 1,
          seq: 2,
          createdAt: "2026-07-27T12:01:00.000Z",
          type: "message",
          sourceSessionId: "session-cursor",
          role: "assistant",
          text: "Here is the layout.",
          model: "gemini-3.7-flash",
          settlement,
        },
      ],
      nextCursor: null,
      hasMore: false,
      loadState: "ready",
      error: null,
      pageLoading: false,
      pageError: null,
      accessDenied: false,
      stateGeneration: 1,
      latestRequestGeneration: 1,
      pageRequestGeneration: 0,
      recoveryRequestGeneration: 0,
      adoptionGeneration: 1,
      activeSessionId: "session-cursor",
      activeEpochIndex: 1,
      scrollTop: 0,
      followsTail: true,
    };
  }

  const replay: AgentEventEnvelope[] = [
    {
      id: "recovered-prompt",
      sessionId: "session-cursor",
      seq: 1,
      role: "user",
      messageType: "message",
      content: { type: "message", role: "user", text: "Test" },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:00:00.000Z",
    },
    {
      id: "recovered-reply",
      sessionId: "session-cursor",
      seq: 2,
      role: "assistant",
      messageType: "message",
      content: { type: "message", role: "assistant", text: "Here is the layout." },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:01:00.000Z",
    },
  ];

  it("keeps the notice reachable when the replay hides the durable reply", () => {
    const presentation = projectTaskConversationPresentation(taskWithRecoveredReply(), replay, "running");

    // The reply itself IS suppressed — that part is unchanged behaviour.
    expect(presentation.conversationItems.map((item) => item.id)).toEqual([]);
    // The notice is still reachable by the id the replay is drawing.
    expect(presentation.settlementNotices.get("recovered-reply")).toEqual(settlement);
  });

  it("carries the notice when no replay is covering the reply", () => {
    const presentation = projectTaskConversationPresentation(taskWithRecoveredReply(), [], "idle");
    expect(presentation.settlementNotices.get("recovered-reply")).toEqual(settlement);
  });

  it("has nothing to carry for an ordinary conversation", () => {
    const task = taskWithRecoveredReply();
    const plain = { ...task, items: task.items.map((item) => ({ ...item, settlement: undefined })) };
    expect(projectTaskConversationPresentation(plain, [], "idle").settlementNotices.size).toBe(0);
    expect(projectTaskConversationPresentation(null, [], null).settlementNotices.size).toBe(0);
  });
});

describe("projectTaskConversationPresentation live window", () => {
  const sessionId = "session-live";
  const row = (seq: number, content: AgentEventEnvelope["content"]): AgentEventEnvelope =>
    ({
      id: `row-${seq}`,
      sessionId,
      seq,
      role: content.type === "message" ? content.role : "system",
      messageType: content.type,
      content,
      parentId: null,
      subagentId: null,
      createdAt: "2026-10-23T12:00:00.000Z",
    }) as AgentEventEnvelope;
  // Loaded first page: one finished turn whose tool rows arrive grouped.
  const loaded: TaskConversationTaskState = {
    principalKey: "user-1:team-1",
    accessGeneration: 4,
    items: [
      {
        id: "row-1",
        epochIndex: 1,
        seq: 1,
        createdAt: "2026-10-23T12:00:00.000Z",
        type: "message",
        sourceSessionId: sessionId,
        role: "user",
        text: "Build a page",
        model: null,
      },
      {
        id: "group-2",
        epochIndex: 1,
        seq: 2,
        createdAt: "2026-10-23T12:00:00.000Z",
        type: "tool_group",
        sessionId,
        fromSeq: 2,
        toSeq: 5,
        toolNames: ["Read"],
        callCount: 3,
        thinkingCount: 1,
        subagentCount: 0,
        previews: [],
        contentTruncated: true,
      },
      {
        id: "row-6",
        epochIndex: 1,
        seq: 6,
        createdAt: "2026-10-23T12:00:00.000Z",
        type: "message",
        sourceSessionId: sessionId,
        role: "assistant",
        text: "Done",
        model: null,
      },
    ],
    nextCursor: null,
    hasMore: false,
    loadState: "ready",
    error: null,
    pageLoading: false,
    pageError: null,
    accessDenied: false,
    stateGeneration: 1,
    latestRequestGeneration: 1,
    pageRequestGeneration: 0,
    recoveryRequestGeneration: 0,
    adoptionGeneration: 1,
    activeSessionId: sessionId,
    activeEpochIndex: 1,
    scrollTop: 0,
    followsTail: true,
  };
  const live6 = { liveFromSeq: 6, streamFailed: false, replayPending: false };
  const item = (
    overrides: Partial<TaskConversationTaskState["items"][number]>,
    base: TaskConversationTaskState["items"][number] | undefined = loaded.items[2],
  ) => ({ ...base, ...overrides }) as TaskConversationTaskState["items"][number];
  // A follow-up turn the page also holds after an app-return refetch: root 7, tool group 8-9, reply 10.
  const followUp = [
    item({ id: "row-7", seq: 7, role: "user", text: "Make it blue" }),
    item({ id: "group-8", seq: 8, fromSeq: 8, toSeq: 9 }, loaded.items[1]),
    item({ id: "row-10", seq: 10, text: "Blue now" }),
  ];
  const turnEnvelopes = [
    row(7, { type: "message", role: "user", text: "Make it blue" }),
    row(8, { type: "tool_use", toolUseId: "tool-8", toolName: "Edit", input: {} }),
    row(9, { type: "tool_result", toolUseId: "tool-8", output: "ok" }),
    row(10, { type: "message", role: "assistant", text: "Blue now" }),
  ];
  const drawnSeqs = (
    presentation: ReturnType<typeof projectTaskConversationPresentation>,
    live: AgentEventEnvelope[],
  ) =>
    [
      ...presentation.conversationItems.flatMap((entry) =>
        entry.type === "tool_group"
          ? Array.from({ length: entry.toSeq - entry.fromSeq + 1 }, (_, index) => entry.fromSeq + index)
          : [entry.seq],
      ),
      ...live.filter((envelope) => !presentation.durableConversationEnvelopeIds.has(envelope.id)).map((e) => e.seq),
    ].sort((a, b) => a - b);

  it("hides history rows the live view owns before their live copies arrive, but keeps the prompt until its copy lands", () => {
    const page = { ...loaded, items: [...loaded.items, ...followUp] };
    // Only the prompt and the first tool row arrived so far.
    const arrived = turnEnvelopes.slice(0, 2);

    const presentation = projectTaskConversationPresentation(page, arrived, "running", [], live6);
    expect(presentation.hasActiveWorkPreview).toBe(true);
    // The refetched group and reply wait for the live view; the prompt is drawn live once.
    expect(presentation.conversationItems.map((entry) => entry.id)).toEqual(["row-1", "group-2", "row-6"]);

    const promptNotYetLive = projectTaskConversationPresentation(
      page,
      [arrived[1] as AgentEventEnvelope],
      "running",
      [],
      live6,
    );
    expect(promptNotYetLive.conversationItems.map((entry) => entry.id)).toContain("row-7");
  });

  it("an app-return refetch that brings rows the stream also replays draws each row once", () => {
    const page = { ...loaded, items: [...loaded.items, ...followUp] };

    const presentation = projectTaskConversationPresentation(page, turnEnvelopes, "idle", [], live6);

    expect(drawnSeqs(presentation, turnEnvelopes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("gives the hidden rows back to history once the stream has failed", () => {
    const page = { ...loaded, items: [...loaded.items, ...followUp] };
    const arrived = turnEnvelopes.slice(0, 2);

    const failed = projectTaskConversationPresentation(page, arrived, "running", [], { ...live6, streamFailed: true });

    // Only rows whose live copy actually arrived stay with the live view.
    expect(failed.conversationItems.map((entry) => entry.id)).toEqual(["row-1", "group-2", "row-6", "row-10"]);
    expect(failed.conversationItems.map((entry) => entry.id)).not.toContain("row-7");
  });

  it("withholds the running turn's history rows while its replay is pending, keeping its prompt", () => {
    const page = { ...loaded, items: [...loaded.items, ...followUp] };

    // Nothing is on the stream yet: the replay is parked until it completes.
    const pending = projectTaskConversationPresentation(page, [], "running", [], { ...live6, replayPending: true });

    expect(pending.hasActiveWorkPreview).toBe(false);
    expect(pending.conversationItems.map((entry) => entry.id)).toEqual(["row-1", "group-2", "row-6", "row-7"]);
    // The replay lands: the live view draws the turn, prompt included, exactly once.
    const replayed = projectTaskConversationPresentation(page, turnEnvelopes, "running", [], live6);
    expect(replayed.conversationItems.map((entry) => entry.id)).toEqual(["row-1", "group-2", "row-6"]);
    expect(drawnSeqs(replayed, turnEnvelopes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("draws the running turn's history rows when no replay is pending or the stream failed", () => {
    const page = { ...loaded, items: [...loaded.items, ...followUp] };
    const all = ["row-1", "group-2", "row-6", "row-7", "group-8", "row-10"];

    const idle = projectTaskConversationPresentation(page, [], "running", [], live6);
    const failed = projectTaskConversationPresentation(page, [], "running", [], {
      ...live6,
      replayPending: true,
      streamFailed: true,
    });

    expect(idle.conversationItems.map((entry) => entry.id)).toEqual(all);
    expect(failed.conversationItems.map((entry) => entry.id)).toEqual(all);
  });

  it("a pending replay withholds nothing from a settled or unseeded chat", () => {
    const page = { ...loaded, items: [...loaded.items, ...followUp] };

    for (const liveFromSeq of [10, 0, Number.POSITIVE_INFINITY]) {
      const presentation = projectTaskConversationPresentation(page, [], "idle", [], {
        liveFromSeq,
        streamFailed: false,
        replayPending: true,
      });
      expect(presentation.visibleTaskConversation?.items).toBe(page.items);
    }
  });

  it("without a Work Preview, a refetch after return draws each row once and keeps the reply", () => {
    // The turn's prompt is older than the seed, so the stream builds no Work
    // Preview and the live view draws only its overlay rows (tools, not messages).
    const page = { ...loaded, items: [...loaded.items, ...followUp.slice(1)] };
    const live = turnEnvelopes.slice(1);
    const drawnInOverlayMode = (presentation: ReturnType<typeof projectTaskConversationPresentation>) =>
      [
        ...presentation.conversationItems.flatMap((entry) =>
          entry.type === "tool_group"
            ? Array.from({ length: entry.toSeq - entry.fromSeq + 1 }, (_, index) => entry.fromSeq + index)
            : [entry.seq],
        ),
        ...filterActiveOverlayEnvelopes(
          live.filter((envelope) => !presentation.durableConversationEnvelopeIds.has(envelope.id)),
          presentation.durableConversationEnvelopeIds,
        ).map((envelope) => envelope.seq),
      ].sort((a, b) => a - b);

    const open = projectTaskConversationPresentation(page, live, "running", [], live6);
    const failed = projectTaskConversationPresentation(page, live, "running", [], { ...live6, streamFailed: true });

    expect(open.hasActiveWorkPreview).toBe(false);
    expect(drawnInOverlayMode(open)).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10]);
    // A failed stream leaves its rows on screen, so history still yields only those.
    expect(drawnInOverlayMode(failed)).toEqual([1, 2, 3, 4, 5, 6, 8, 9, 10]);
    // Before the live copies arrive, history keeps drawing the turn.
    const notYetLive = projectTaskConversationPresentation(page, [], "running", [], live6);
    expect(notYetLive.visibleTaskConversation?.items).toBe(page.items);
  });

  it("builds the Work Preview when the running turn's root prompt is outside the loaded page", () => {
    // The page holds only the turn's tail; the stream replays from the root `/session` named (seq 7).
    const page = { ...loaded, items: followUp.slice(1) };
    const presentation = projectTaskConversationPresentation(page, turnEnvelopes, "running", [], {
      liveFromSeq: 6,
      streamFailed: false,
      replayPending: false,
    });

    expect(presentation.hasActiveWorkPreview).toBe(true);
    expect(drawnSeqs(presentation, turnEnvelopes)).toEqual([7, 8, 9, 10]);
  });

  it("while the seed is pending, cached live rows draw nothing and the page landing removes no row", () => {
    const cached = [...turnEnvelopes];
    const page = { ...loaded, items: [...loaded.items, ...followUp] };

    const pending = projectTaskConversationPresentation(page, cached, "idle", [], {
      liveFromSeq: Number.POSITIVE_INFINITY,
      streamFailed: false,
      replayPending: false,
    });
    expect(pending.workPreviews).toEqual([]);
    expect(pending.visibleTaskConversation?.items).toBe(page.items);
    for (const envelope of cached) expect(pending.durableConversationEnvelopeIds.has(envelope.id)).toBe(true);

    // The seed lands: settled chat, liveFromSeq = the loaded head (10).
    const seeded = projectTaskConversationPresentation(page, cached, "idle", [], {
      liveFromSeq: 10,
      streamFailed: false,
      replayPending: false,
    });
    expect(seeded.conversationItems.map((entry) => entry.id)).toEqual(
      pending.conversationItems.map((entry) => entry.id),
    );
  });

  it("pins an awaiting question once when it is both in the loaded page and in the replay", () => {
    const question = {
      id: "ask-7",
      epochIndex: 1,
      sourceSessionId: sessionId,
      seq: 7,
      createdAt: "2026-10-23T12:00:00.000Z",
      type: "question" as const,
      questionId: "question-7",
      header: "Approval",
      question: "Approve?",
      options: [],
      multiSelect: false,
      allowFreeText: true,
      status: "pending" as const,
      selectedOptionIds: [],
      freeText: null,
    };
    const page = { ...loaded, items: [...loaded.items, question] };
    const replayed = {
      ...row(7, {
        type: "agent_question",
        questionId: "question-7",
        header: "Approval",
        question: "Approve?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      id: "ask-7",
    } as AgentEventEnvelope;

    for (const live of [[], [replayed]]) {
      const presentation = projectTaskConversationPresentation(page, live, "awaiting_user", [], live6);
      expect(presentation.openQuestion?.question.questionId).toBe("question-7");
      expect(presentation.conversationItems.map((entry) => entry.id)).not.toContain("ask-7");
    }
    // The page lacks it and nothing replays it: the server's pending question still pins.
    const fallback = projectTaskConversationPresentation(
      loaded,
      [],
      "awaiting_user",
      [
        {
          id: "question-7",
          sessionId,
          header: "Approval",
          question: "Approve?",
          options: [],
          multiSelect: false,
          allowFreeText: true,
          status: "pending",
          askedMessageId: "ask-7",
          createdAt: "2026-10-23T12:00:00.000Z",
        },
      ],
      live6,
    );
    expect(fallback.openQuestion?.question.questionId).toBe("question-7");
  });

  it("keeps the loaded tool group rendered when the stream only carries rows newer than the head", () => {
    const live = [
      row(7, { type: "message", role: "user", text: "Make it blue" }),
      row(8, { type: "tool_use", toolUseId: "tool-8", toolName: "Edit", input: {} }),
    ];

    const presentation = projectTaskConversationPresentation(loaded, live, "running", [], live6);

    expect(presentation.hasActiveWorkPreview).toBe(true);
    expect(presentation.conversationItems.map((item) => item.id)).toEqual(["row-1", "group-2", "row-6"]);
  });

  it("shows each row once when the settled replay overlaps the loaded page after the seed", () => {
    const secondTurn: TaskConversationTaskState["items"] = [
      { ...loaded.items[0], id: "row-7", seq: 7, text: "Make it blue" } as TaskConversationTaskState["items"][number],
      { ...loaded.items[1], id: "group-8", seq: 8, fromSeq: 8, toSeq: 9 } as TaskConversationTaskState["items"][number],
      { ...loaded.items[2], id: "row-10", seq: 10 } as TaskConversationTaskState["items"][number],
    ];
    const page = { ...loaded, items: [...loaded.items, ...secondTurn] };
    // Seed = newest root user − 1 = 6: the stream replays rows 7..10, which the page also holds.
    const replayed = [
      row(7, { type: "message", role: "user", text: "Make it blue" }),
      row(8, { type: "tool_use", toolUseId: "tool-8", toolName: "Edit", input: {} }),
      row(9, { type: "tool_result", toolUseId: "tool-8", output: "ok" }),
      row(10, { type: "message", role: "assistant", text: "Done" }),
    ];

    const presentation = projectTaskConversationPresentation(page, replayed, "idle", [], live6);
    const durableSeqs = presentation.conversationItems.flatMap((item) =>
      item.type === "tool_group"
        ? Array.from({ length: item.toSeq - item.fromSeq + 1 }, (_, index) => item.fromSeq + index)
        : [item.seq],
    );
    const shownSeqs = [...durableSeqs, ...replayed.map((envelope) => envelope.seq)].sort((a, b) => a - b);

    expect(presentation.conversationItems.map((item) => item.id)).toEqual(["row-1", "group-2", "row-6"]);
    expect(shownSeqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("a settled chat's replay window up to the loaded head draws nothing live and duplicates no tool group", () => {
    // Settled seed = head − 300 cut into the last turn: rows 3..6 replay without their root (row 1).
    const rootless = [
      row(3, { type: "tool_use", toolUseId: "tool-3", toolName: "Read", input: {} }),
      row(4, { type: "tool_result", toolUseId: "tool-3", output: "ok" }),
      row(5, { type: "tool_use", toolUseId: "tool-5", toolName: "Edit", input: {} }),
      row(6, { type: "message", role: "assistant", text: "Done" }),
    ];
    const newer = row(7, { type: "error", message: "Provider limit reached.", recoverable: false });

    // liveFromSeq = the loaded head (6) for a settled chat.
    const presentation = projectTaskConversationPresentation(loaded, [...rootless, newer], "idle", [], live6);

    expect(presentation.workPreviews).toEqual([]);
    expect(presentation.hasActiveWorkPreview).toBe(false);
    expect(presentation.visibleTaskConversation?.items).toBe(loaded.items);
    // The live chat view is told the history draws rows 3..6; the newer row stays live.
    for (const envelope of rootless) expect(presentation.durableConversationEnvelopeIds.has(envelope.id)).toBe(true);
    expect(presentation.durableConversationEnvelopeIds.has(newer.id)).toBe(false);
  });

  it("ignores cached rows from before the resume point so they cannot replace the loaded history", () => {
    const cachedFromEarlierVisit = [
      row(1, { type: "message", role: "user", text: "Build a page" }),
      row(2, { type: "tool_use", toolUseId: "tool-2", toolName: "Read", input: {} }),
    ];

    const seeded = projectTaskConversationPresentation(loaded, cachedFromEarlierVisit, "idle", [], live6);

    expect(seeded.hasActiveWorkPreview).toBe(false);
    expect(seeded.visibleTaskConversation?.items).toBe(loaded.items);
    // Without the resume point the cached turn rebuilds a preview and swallows the group.
    const unseeded = projectTaskConversationPresentation(loaded, cachedFromEarlierVisit, "idle");
    expect(unseeded.conversationItems.map((item) => item.id)).not.toContain("group-2");
  });
});
