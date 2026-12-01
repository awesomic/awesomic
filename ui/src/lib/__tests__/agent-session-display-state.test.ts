import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload, AgentSessionStatus } from "../../api/agent-session";
import {
  deriveQuestionResumeState,
  findOpenQuestionEnvelope,
  resolveAgentSessionDisplayState,
} from "../agent-session-display-state";
import { shouldShowPendingAssistant } from "../instant-read-boot";

describe("resolveAgentSessionDisplayState", () => {
  test("lets a stale-confirmed terminal fallback settle a stuck busy SSE status", () => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: "error",
        sessionStatus: "running",
        initialStatus: "queued",
      }),
    ).toMatchObject({
      status: "error",
      label: "Failed",
      isBusy: false,
      isSettled: true,
    });
  });

  test("otherwise prefers the terminal fallback, then live SSE, then the REST seed", () => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: "error",
        sessionStatus: "idle",
        initialStatus: "queued",
      }).status,
    ).toBe("error");
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: null,
        initialStatus: "queued",
      }).status,
    ).toBe("queued");
  });

  test.each([
    ["queued", "Waiting to start", true, false, false],
    ["running", "Working", true, false, false],
    ["compacting", "Compacting context", true, false, true],
    ["awaiting_user", "Needs your input", false, true, true],
    ["idle", "Finished", false, true, false],
    ["interrupted", "Paused", false, true, false],
    ["error", "Failed", false, true, false],
    ["archived", "Archived", false, true, false],
  ] satisfies Array<
    [AgentSessionStatus, string, boolean, boolean, boolean]
  >)("projects %s into a friendly, consistent UI state", (status, label, isBusy, isSettled, isComposerDisabled) => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: status,
        initialStatus: null,
      }),
    ).toEqual({
      status,
      label,
      isBusy,
      isAgentTurnBusy: status === "queued" || status === "running",
      isSettled,
      isRunning: status === "running",
      needsUserInput: status === "awaiting_user",
      isComposerDisabled,
    });
  });

  test("a local manual request overrides a stale idle projection everywhere", () => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "idle",
        initialStatus: "idle",
        localCompacting: true,
      }),
    ).toMatchObject({
      status: "compacting",
      label: "Compacting context",
      isBusy: true,
      isAgentTurnBusy: false,
      isSettled: false,
      isComposerDisabled: true,
    });
  });

  test("stops the busy spinner when the event stream terminated for good", () => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "running",
        initialStatus: "running",
        streamTerminated: true,
      }),
    ).toEqual({
      status: "running",
      label: "Disconnected",
      isBusy: false,
      isAgentTurnBusy: false,
      isSettled: true,
      isRunning: false,
      needsUserInput: false,
      isComposerDisabled: true,
    });
  });

  test("lets an unanswered question win over a queued lifecycle", () => {
    const envelopes: AgentEventEnvelope[] = [
      envelope(1, { type: "lifecycle", status: "queued" }),
      envelope(2, {
        type: "agent_question",
        questionId: "question-1",
        header: "Choose",
        question: "Which one?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
    ];
    const question = deriveQuestionResumeState(envelopes);

    expect(question).toEqual({ hasPendingQuestion: true, answerSavedAwaitingResume: false });
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "queued",
        initialStatus: null,
        ...question,
      }),
    ).toMatchObject({
      status: "awaiting_user",
      label: "Needs your input",
      isBusy: false,
      needsUserInput: true,
    });
  });

  test.each([
    "interrupted",
    "error",
  ] as const)("does not let a stale %s question mask a newer user message", (terminalStatus) => {
    const envelopes: AgentEventEnvelope[] = [
      envelope(1, { type: "message", role: "user", text: "Build it" }),
      envelope(2, { type: "lifecycle", status: "running" }),
      envelope(3, {
        type: "agent_question",
        questionId: "question-1",
        header: "Choose",
        question: "Which one?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      envelope(4, { type: "lifecycle", status: terminalStatus }),
      envelope(5, { type: "message", role: "user", text: "Actually, do this instead" }),
    ];

    const question = deriveQuestionResumeState(envelopes);
    expect(question).toEqual({ hasPendingQuestion: false, answerSavedAwaitingResume: false });
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "running",
        initialStatus: null,
        ...question,
      }),
    ).toMatchObject({ label: "Working", isComposerDisabled: false });
  });

  test("keeps permanent stream loss above an unanswered question", () => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "queued",
        initialStatus: null,
        hasPendingQuestion: true,
        streamTerminated: true,
      }),
    ).toMatchObject({
      status: "awaiting_user",
      label: "Disconnected",
      isBusy: false,
      needsUserInput: false,
      isComposerDisabled: true,
    });
  });

  test.each([
    "interrupted",
    "error",
    "idle",
    "archived",
    "compacting",
  ] satisfies AgentSessionStatus[])("does not mask terminal %s with a pending question", (status) => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: status,
        initialStatus: null,
        hasPendingQuestion: true,
      }).status,
    ).toBe(status);
  });

  test("labels a saved answer as waiting to resume until a newer running lifecycle", () => {
    const answered: AgentEventEnvelope[] = [
      envelope(1, {
        type: "agent_question",
        questionId: "question-1",
        header: "Choose",
        question: "Which one?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      }),
      envelope(2, {
        type: "agent_answer",
        questionId: "question-1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "Continue",
      }),
      envelope(3, { type: "lifecycle", status: "queued" }),
    ];
    const saved = deriveQuestionResumeState(answered);
    expect(saved).toEqual({ hasPendingQuestion: false, answerSavedAwaitingResume: true });
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: "queued",
        initialStatus: null,
        ...saved,
      }).label,
    ).toBe("Waiting to resume");

    expect(deriveQuestionResumeState([...answered, envelope(4, { type: "lifecycle", status: "running" })])).toEqual({
      hasPendingQuestion: false,
      answerSavedAwaitingResume: false,
    });
  });

  test("restores the real busy projection once the stream is no longer terminated", () => {
    const live = {
      fallbackStatus: null,
      sessionStatus: "running",
      initialStatus: "running",
    } as const;

    expect(resolveAgentSessionDisplayState({ ...live, streamTerminated: true }).isBusy).toBe(false);
    expect(resolveAgentSessionDisplayState({ ...live, streamTerminated: false })).toMatchObject({
      label: "Working",
      isBusy: true,
      isComposerDisabled: false,
    });
  });

  test("keeps an unknown status loading and unsettled", () => {
    expect(
      resolveAgentSessionDisplayState({
        fallbackStatus: null,
        sessionStatus: null,
        initialStatus: null,
      }),
    ).toEqual({
      status: null,
      label: "Loading",
      isBusy: false,
      isAgentTurnBusy: false,
      isSettled: false,
      isRunning: false,
      needsUserInput: false,
      isComposerDisabled: false,
    });
  });
  // Issue #2007 companion to the AgentChatView component regression test. The
  // `components` area is excluded from the CI test lane, so this pure pair is
  // what actually guards the transcript against re-forking off a second status
  // producer: the row the transcript shows must be a function of the SAME
  // resolved status the header badge renders.
  test("a settled resolved status stops the transcript pending row, whatever the wire still says", () => {
    const envelopes: AgentEventEnvelope[] = [
      envelope(1, { type: "message", role: "user", text: "Build it" }),
      envelope(2, { type: "lifecycle", status: "running" }),
    ];
    const staleWireStatus: AgentSessionStatus = "running";

    // What the old chat-session-store slice fed the transcript: the last
    // lifecycle envelope on the wire — the transcript kept spinning.
    expect(shouldShowPendingAssistant(envelopes, staleWireStatus)).toBe(true);

    // What the one owner resolves once the terminal probe lands.
    const resolved = resolveAgentSessionDisplayState({
      fallbackStatus: "idle",
      sessionStatus: staleWireStatus,
      initialStatus: null,
    });
    expect(resolved.status).toBe("idle");
    expect(resolved.isBusy).toBe(false);
    expect(shouldShowPendingAssistant(envelopes, resolved.status)).toBe(false);
  });
});

describe("findOpenQuestionEnvelope", () => {
  test("returns the open question even after the agent kept writing below it", () => {
    const envelopes: AgentEventEnvelope[] = [
      envelope(1, { type: "message", role: "user", text: "Plan it" }),
      envelope(2, question("question-1", "pending")),
      envelope(3, { type: "lifecycle", status: "awaiting_user" }),
      envelope(4, { type: "message", role: "assistant", text: "Pick an option on the approval question." }),
    ];

    expect(findOpenQuestionEnvelope(envelopes)?.id).toBe("env-2");
  });

  test("returns the newest of several open questions", () => {
    const envelopes = [envelope(1, question("question-1", "pending")), envelope(2, question("question-2", "pending"))];

    expect(findOpenQuestionEnvelope(envelopes)?.id).toBe("env-2");
  });

  test.each([
    ["an answer", envelope(3, { type: "agent_answer", questionId: "question-1", selectedOptionIds: ["a"] })],
    ["a newer user message", envelope(3, { type: "message", role: "user", text: "Do this instead" })],
    ["an answered status update", envelope(3, question("question-1", "answered"))],
  ])("returns null once %s settles the question", (_label, settling) => {
    expect(findOpenQuestionEnvelope([envelope(2, question("question-1", "pending")), settling])).toBeNull();
  });
});

function question(questionId: string, status: "pending" | "answered"): AgentEventPayload {
  return {
    type: "agent_question",
    questionId,
    header: "Approval",
    question: "Approve the plan?",
    options: [],
    multiSelect: false,
    allowFreeText: true,
    status,
  };
}

function envelope(seq: number, content: AgentEventPayload): AgentEventEnvelope {
  return {
    id: `env-${seq}`,
    sessionId: "session-1",
    seq,
    role: "system",
    messageType: content.type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: `2026-08-19T10:00:${String(seq).padStart(2, "0")}.000Z`,
  };
}
