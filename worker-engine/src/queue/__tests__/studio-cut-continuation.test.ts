import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentInterruptReason, MessageAuthorPayload } from "../../shared/types/events.ts";
import type { AgentTurnJobPayload } from "../agent-turn-contract.ts";
import {
  enqueueStudioCutContinuation,
  STUDIO_CUT_CONTINUATION_MESSAGES,
  type StudioCutContinuationInput,
  studioCutContinuationPayload,
  studioCutContinuationRefusal,
} from "../studio-cut-continuation.ts";

const AUTHOR = { id: "user-1", email: "riley@example.test", name: "Riley Smith", avatarUrl: null };
const ANSWERER = { id: "user-2", email: "sam@example.test", name: "Sam Lee", avatarUrl: null };
const CUT_TURN: AgentTurnJobPayload = {
  sessionId: "session-1",
  taskId: "task-1",
  messageId: "message-1",
  actorUserId: "user-1",
  acceptedAtStopGeneration: 2,
  model: "claude-sonnet-4-6",
  imageModel: "image-model",
  videoModel: "video-model",
  reasoningEffort: "high",
};

function input(overrides: Partial<StudioCutContinuationInput> = {}): StudioCutContinuationInput {
  return {
    payload: CUT_TURN,
    interruptReason: "worker_restart",
    userStopped: false,
    budgetStopped: false,
    pickupStopGeneration: 7,
    ...overrides,
  };
}

/** A cut the refusal admitted: the payload reads its cut from the input. */
function cutInput(
  overrides: Partial<StudioCutContinuationInput> & { interruptReason?: AgentInterruptReason } = {},
): StudioCutContinuationInput & { interruptReason: AgentInterruptReason } {
  return { ...input(overrides), interruptReason: overrides.interruptReason ?? "worker_restart" };
}

function row(
  id: string,
  seq: number,
  content: AgentEventEnvelope["content"],
  messageType: AgentEventEnvelope["message_type"] = "message",
): AgentEventEnvelope {
  return {
    id,
    session_id: "session-1",
    seq,
    role: "user",
    message_type: messageType,
    content,
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  };
}

const typed = (id: string, seq: number, author?: MessageAuthorPayload) =>
  row(id, seq, { type: "message", role: "user", text: "build it", ...(author ? { author } : {}) });
const answer = (id: string, seq: number, author?: MessageAuthorPayload) =>
  row(
    id,
    seq,
    {
      type: "agent_answer",
      questionId: "question-1",
      selectedOptionIds: [],
      selectedOptions: [],
      text: "blue",
      ...(author ? { author } : {}),
    },
    "agent_answer",
  );

function harness(messages: AgentEventEnvelope[], quotaAllowed = true) {
  const enqueued: AgentTurnJobPayload[] = [];
  const refusals: unknown[] = [];
  const quotaCalls: Array<[string, string | null]> = [];
  const deps = {
    store: {
      loadMessage: async (_sessionId: string, messageId: string) =>
        messages.find((message) => message.id === messageId) ?? null,
      loadMessages: async () => messages,
    },
    checkQuota: async (userId: string, teamId: string | null) => {
      quotaCalls.push([userId, teamId]);
      return { allowed: quotaAllowed };
    },
    enqueue: async (payload: AgentTurnJobPayload) => {
      enqueued.push(payload);
    },
    log: {
      info: (_msg: string, fields?: Record<string, unknown>) => {
        if (fields?.reason) refusals.push(fields.reason);
      },
      warn: (_msg: string, _fields?: Record<string, unknown>): void => undefined,
    },
  };
  const run = (overrides: Partial<StudioCutContinuationInput> = {}) =>
    enqueueStudioCutContinuation(deps, { ...input(overrides), quotaActorUserId: "user-1", teamId: "team-1" });
  return { deps, run, enqueued, refusals, quotaCalls };
}

describe("studioCutContinuationRefusal", () => {
  test("allows only a Studio cut that nobody chose to stop", () => {
    expect(studioCutContinuationRefusal(input())).toBeNull();
    expect(studioCutContinuationRefusal(input({ interruptReason: "project_vm_session_limit" }))).toBeNull();
    expect(studioCutContinuationRefusal(input({ interruptReason: undefined }))).toBe("not_a_studio_cut");
    expect(studioCutContinuationRefusal(input({ userStopped: true }))).toBe("user_stop");
    expect(studioCutContinuationRefusal(input({ budgetStopped: true }))).toBe("budget_pause");
  });

  test("never continues a scheduled run or a continuation", () => {
    expect(studioCutContinuationRefusal(input({ payload: { ...CUT_TURN, scheduledRunExecutionId: "run-1" } }))).toBe(
      "scheduled_run",
    );
    expect(studioCutContinuationRefusal(input({ payload: { ...CUT_TURN, continuation: "worker_restart" } }))).toBe(
      "already_a_continuation",
    );
    // One hop across cuts: a continuation is never continued, whichever cut started it or cuts it.
    for (const [cut, continuation] of [
      ["project_vm_session_limit", "worker_restart"],
      ["worker_restart", "project_vm_session_limit"],
      ["project_vm_session_limit", "project_vm_session_limit"],
    ] as const) {
      expect(
        studioCutContinuationRefusal(input({ interruptReason: cut, payload: { ...CUT_TURN, continuation } })),
      ).toBe("already_a_continuation");
    }
  });
});

describe("studioCutContinuationPayload", () => {
  test("continues as the cut turn's own author and payer, at the pickup Stop count", () => {
    const next = studioCutContinuationPayload(cutInput(), AUTHOR);
    expect(next).toEqual({
      sessionId: "session-1",
      taskId: "task-1",
      messageId: expect.any(String),
      actorUserId: "user-1",
      queuedUserMessage: STUDIO_CUT_CONTINUATION_MESSAGES.worker_restart,
      queuedUserAuthor: AUTHOR,
      continuation: "worker_restart",
      continuesMessageId: "message-1",
      acceptedAtStopGeneration: 7,
      model: "claude-sonnet-4-6",
      imageModel: "image-model",
      videoModel: "video-model",
      reasoningEffort: "high",
    });
    expect(next.messageId).not.toBe(CUT_TURN.messageId);
  });

  test("a session-limit cut continues under its own name and tells the agent its computer restarted", () => {
    const next = studioCutContinuationPayload(cutInput({ interruptReason: "project_vm_session_limit" }), AUTHOR);
    expect(next).toMatchObject({
      continuation: "project_vm_session_limit",
      queuedUserMessage: STUDIO_CUT_CONTINUATION_MESSAGES.project_vm_session_limit,
      continuesMessageId: "message-1",
      acceptedAtStopGeneration: 7,
    });
    expect(next.queuedUserMessage).toContain("the project computer had to restart");
    expect(next.messageId).not.toBe(CUT_TURN.messageId);
  });

  test("every cut names its own words for the agent", () => {
    expect(Object.keys(STUDIO_CUT_CONTINUATION_MESSAGES).sort()).toEqual(
      ["project_vm_session_limit", "worker_restart"].sort(),
    );
    expect(STUDIO_CUT_CONTINUATION_MESSAGES.project_vm_session_limit).not.toBe(
      STUDIO_CUT_CONTINUATION_MESSAGES.worker_restart,
    );
  });

  test("keeps the cross-chat delivery depth so a continued delivery cannot deliver again", () => {
    const next = studioCutContinuationPayload(
      cutInput({ payload: { ...CUT_TURN, projectChatDeliveryDepth: 1 } }),
      AUTHOR,
    );
    expect(next.projectChatDeliveryDepth).toBe(1);
  });

  test("keeps a forced Studio funding source and the turn's chosen capabilities, not its attachments", () => {
    const skills = [{ id: "skill-1" }] as unknown as NonNullable<AgentTurnJobPayload["queuedUserSkills"]>;
    const bindings = [{ id: "binding-1" }] as unknown as NonNullable<AgentTurnJobPayload["queuedUserSkillBindings"]>;
    const apps = [{ id: "app-1" }] as unknown as NonNullable<AgentTurnJobPayload["queuedUserApps"]>;
    const attachments = [{ id: "file-1" }] as unknown as NonNullable<AgentTurnJobPayload["queuedUserAttachments"]>;
    const next = studioCutContinuationPayload(
      cutInput({
        payload: {
          ...CUT_TURN,
          authSourceOverride: "studio",
          queuedUserSkills: skills,
          queuedUserSkillBindings: bindings,
          queuedUserApps: apps,
          queuedUserAttachments: attachments,
        },
      }),
      AUTHOR,
    );
    expect(next.authSourceOverride).toBe("studio");
    expect(next.queuedUserSkills).toEqual(skills);
    expect(next.queuedUserSkillBindings).toEqual(bindings);
    expect(next.queuedUserApps).toEqual(apps);
    expect(next.queuedUserAttachments).toBeUndefined();
  });

  test("carries the route receipt all together, or not at all", () => {
    expect(studioCutContinuationPayload(cutInput(), AUTHOR)).not.toHaveProperty("requestedProvider");
    const routed = studioCutContinuationPayload(
      cutInput({
        payload: {
          ...CUT_TURN,
          requestedProvider: "claude",
          requestedModel: "claude-sonnet-4-6",
          routingReason: "explicit_binding",
        },
      }),
      AUTHOR,
    );
    expect(routed).toMatchObject({
      requestedProvider: "claude",
      requestedModel: "claude-sonnet-4-6",
      routingReason: "explicit_binding",
    });
    expect(Object.keys(routed)).toEqual(
      expect.arrayContaining(["requestedProvider", "requestedModel", "routingReason", "routeDecision"]),
    );
  });
});

describe("enqueueStudioCutContinuation", () => {
  test("queues one continuation authored by the cut turn's own message author", async () => {
    const h = harness([typed("message-1", 1, AUTHOR)]);
    await h.run();
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({ queuedUserAuthor: AUTHOR, continuesMessageId: "message-1" });
    expect(h.quotaCalls).toEqual([["user-1", "team-1"]]);
    // It pays with the team that admitted the cut turn, the one its quota was checked against.
    expect(h.enqueued[0]?.payerTeamId).toBe("team-1");
  });

  test("queues exactly one continuation for a session-limit cut, marked with that cut", async () => {
    const h = harness([typed("message-1", 1, AUTHOR)]);
    await h.run({ interruptReason: "project_vm_session_limit" });
    expect(h.enqueued).toHaveLength(1);
    expect(h.enqueued[0]).toMatchObject({
      continuation: "project_vm_session_limit",
      queuedUserMessage: STUDIO_CUT_CONTINUATION_MESSAGES.project_vm_session_limit,
      queuedUserAuthor: AUTHOR,
      continuesMessageId: "message-1",
      payerTeamId: "team-1",
    });
  });

  test("a turn keyed by an answer row continues as the person who answered", async () => {
    // The answer route makes the answerer both author and payer of that turn.
    const h = harness([typed("ask", 1, AUTHOR), answer("message-1", 2, ANSWERER)]);
    await h.run({ payload: { ...CUT_TURN, actorUserId: ANSWERER.id } });
    expect(h.enqueued[0]?.queuedUserAuthor).toEqual(ANSWERER);
  });

  test("an answer row without an author falls back to the latest typed message's author", async () => {
    const h = harness([typed("ask", 1, AUTHOR), answer("message-1", 2)]);
    await h.run();
    expect(h.enqueued[0]?.queuedUserAuthor).toEqual(AUTHOR);
  });

  test("a cut turn whose own author is not its payer is not continued", async () => {
    const h = harness([typed("message-1", 1, ANSWERER)]);
    await h.run();
    expect(h.enqueued).toHaveLength(0);
    expect(h.refusals).toEqual(["no_author"]);
  });

  test("the fallback author must be the turn's payer, or nothing is queued", async () => {
    const h = harness([typed("ask", 1, ANSWERER), answer("message-1", 2)]);
    await h.run();
    expect(h.enqueued).toHaveLength(0);
    expect(h.refusals).toEqual(["no_author"]);
  });

  test("refuses, without queuing, a turn with no author, an exhausted payer, or a refused cut", async () => {
    const noAuthor = harness([typed("message-1", 1)]);
    await noAuthor.run();
    const broke = harness([typed("message-1", 1, AUTHOR)], false);
    await broke.run();
    const stopped = harness([typed("message-1", 1, AUTHOR)]);
    await stopped.run({ userStopped: true });
    await stopped.run({ budgetStopped: true });
    await stopped.run({ payload: { ...CUT_TURN, scheduledRunExecutionId: "run-1" } });
    await stopped.run({ payload: { ...CUT_TURN, continuation: "worker_restart" } });
    await stopped.run({ interruptReason: undefined });

    expect(noAuthor.refusals).toEqual(["no_author"]);
    expect(broke.refusals).toEqual(["quota_exceeded"]);
    // An ordinary interruption is not a refusal worth a log line.
    expect(stopped.refusals).toEqual(["user_stop", "budget_pause", "scheduled_run", "already_a_continuation"]);
    expect([...noAuthor.enqueued, ...broke.enqueued, ...stopped.enqueued]).toHaveLength(0);
    expect(stopped.quotaCalls).toHaveLength(0);
  });

  test("an enqueue failure is logged, not thrown, so the chat stays paused", async () => {
    const h = harness([typed("message-1", 1, AUTHOR)]);
    const warnings: unknown[] = [];
    h.deps.enqueue = async () => {
      throw new Error("redis down");
    };
    h.deps.log.warn = (_msg: string, fields?: Record<string, unknown>) => {
      warnings.push(fields?.error);
    };
    await h.run();
    expect(warnings).toEqual(["Error: redis down"]);
  });
});
