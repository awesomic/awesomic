import { describe, expect, test } from "bun:test";
import type { AgentEventEnvelope, AgentEventPayload, PendingAgentQuestion } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { findOpenQuestion } from "../open-question";

describe("findOpenQuestion", () => {
  test("finds a question asked before the page opened, from history alone", () => {
    const items = [userItem(1), questionItem(2, "pending"), assistantItem(3)];

    expect(findOpenQuestion(items, [], "session-1")).toEqual({
      id: "item-2",
      sessionId: "session-1",
      question: {
        type: "agent_question",
        questionId: "question-1",
        header: "Approval",
        question: "Approve the plan?",
        options: [{ id: "approve", label: "Approve", description: "Start the build" }],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
        selectedOptionIds: [],
        freeText: null,
      },
    });
  });

  test("prefers the live stream's open question", () => {
    const items = [questionItem(2, "pending")];
    const live = [envelope(5, questionPayload("question-2", "pending"))];

    expect(findOpenQuestion(items, live, "session-1")?.id).toBe("env-5");
  });

  test.each([
    ["an answered history row", [questionItem(2, "answered")], []],
    [
      "a history answer row",
      [
        questionItem(2, "pending"),
        {
          id: "a",
          epochIndex: 1,
          seq: 3,
          createdAt: "",
          type: "answer" as const,
          questionId: "question-1",
          selectedOptionIds: [],
          selectedOptions: [],
          freeText: "ok",
          text: "ok",
        },
      ],
      [],
    ],
    ["a newer history user message", [questionItem(2, "pending"), userItem(3)], []],
    [
      "a live answer",
      [questionItem(2, "pending")],
      [envelope(4, { type: "agent_answer", questionId: "question-1", selectedOptionIds: [] })],
    ],
    [
      "a live user message",
      [questionItem(2, "pending")],
      [envelope(4, { type: "message", role: "user", text: "Do this" })],
    ],
  ] satisfies Array<
    [string, TaskConversationItem[], AgentEventEnvelope[]]
  >)("returns null once %s settles it", (_label, items, live) => {
    expect(findOpenQuestion(items, live, "session-1")).toBeNull();
  });

  test("lets an answer to an older question settle a newer one too, like the server", () => {
    const newer = { ...questionItem(3, "pending"), questionId: "question-2" } as TaskConversationItem;
    const answerToOlder: TaskConversationItem = {
      id: "a",
      epochIndex: 1,
      seq: 4,
      createdAt: "",
      type: "answer",
      questionId: "question-1",
      selectedOptionIds: [],
      selectedOptions: [],
      freeText: "ok",
      text: "ok",
    };

    expect(findOpenQuestion([questionItem(2, "pending"), newer, answerToOlder], [], "session-1")).toBeNull();
  });

  test("ignores an archived session's question", () => {
    expect(findOpenQuestion([questionItem(2, "pending")], [], "session-2")).toBeNull();
  });
});

describe("findOpenQuestion server fallback", () => {
  const serverQuestion: PendingAgentQuestion = {
    id: "question-9",
    sessionId: "session-1",
    header: "Approval",
    question: "Approve the plan?",
    options: [{ id: "approve", label: "Approve", description: "Start the build" }],
    multiSelect: false,
    allowFreeText: true,
    status: "pending",
    askedMessageId: "message-9",
    createdAt: "2026-10-25T19:55:22.000Z",
  };

  test("pins the server's question when history has not loaded the page that holds it", () => {
    expect(findOpenQuestion([assistantItem(9000)], [], "session-1", [serverQuestion])).toMatchObject({
      id: "message-9",
      sessionId: "session-1",
      question: { questionId: "question-9", status: "pending", header: "Approval" },
    });
  });

  test("defers to history that already drew the question", () => {
    const drawn = { ...questionItem(2, "answered"), questionId: "question-9" } as TaskConversationItem;
    expect(findOpenQuestion([drawn], [], "session-1", [serverQuestion])).toBeNull();
  });

  test("drops it once a live answer or newer user message arrives", () => {
    const later = "2026-10-25T20:00:00.000Z";
    const reply = { ...envelope(9100, { type: "message", role: "user", text: "Approve" }), createdAt: later };
    expect(findOpenQuestion([], [reply], "session-1", [serverQuestion])).toBeNull();
  });

  test("never falls back to an older pending row when history already drew the newest", () => {
    const older = { ...serverQuestion, id: "question-8", askedMessageId: "message-8" };
    const drawnNewest = { ...questionItem(2, "answered"), questionId: "question-9" } as TaskConversationItem;
    expect(findOpenQuestion([drawnNewest], [], "session-1", [older, serverQuestion])).toBeNull();
  });

  test("drops it once loaded history holds a newer user turn", () => {
    const reply = { ...userItem(9000), createdAt: "2026-10-25T20:00:00.000Z" };
    expect(findOpenQuestion([reply], [], "session-1", [serverQuestion])).toBeNull();
  });

  test("draws nothing when the server cannot say which message asked it", () => {
    expect(findOpenQuestion([], [], "session-1", [{ ...serverQuestion, askedMessageId: null }])).toBeNull();
  });

  test("ignores another session's pending question", () => {
    expect(findOpenQuestion([], [], "session-2", [serverQuestion])).toBeNull();
  });
});

function questionPayload(questionId: string, status: "pending" | "answered"): AgentEventPayload {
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

function questionItem(seq: number, status: "pending" | "answered"): TaskConversationItem {
  return {
    id: `item-${seq}`,
    epochIndex: 1,
    seq,
    createdAt: "",
    type: "question",
    sourceSessionId: "session-1",
    questionId: "question-1",
    header: "Approval",
    question: "Approve the plan?",
    options: [{ id: "approve", label: "Approve", description: "Start the build" }],
    multiSelect: false,
    allowFreeText: true,
    status,
    selectedOptionIds: [],
    freeText: null,
  };
}

function userItem(seq: number): TaskConversationItem {
  return messageItem(seq, "user");
}

function assistantItem(seq: number): TaskConversationItem {
  return messageItem(seq, "assistant");
}

function messageItem(seq: number, role: "user" | "assistant"): TaskConversationItem {
  return {
    id: `item-${seq}`,
    epochIndex: 1,
    seq,
    createdAt: "",
    type: "message",
    sourceSessionId: "session-1",
    role,
    text: "hi",
    model: null,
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
    createdAt: "",
  };
}
