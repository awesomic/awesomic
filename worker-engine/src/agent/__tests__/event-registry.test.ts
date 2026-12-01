import { describe, expect, test } from "bun:test";
import { createAgentExternalEventRegistry } from "@/agent/event-registry.ts";

describe("agent external event registry", () => {
  test("reserves durable envelopes without publishing them until their transaction commits", () => {
    const registry = createAgentExternalEventRegistry();
    const pushed: string[] = [];
    let seq = 1;
    const makeEnvelope = (input: Parameters<typeof registry.emit>[1]) => ({
      id: input.id ?? `generated-${seq}`,
      session_id: "session-1",
      seq: ++seq,
      role: input.role,
      message_type: input.type,
      content: input.content,
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    registry.register(
      "session-1",
      (input) => {
        const envelope = makeEnvelope(input);
        pushed.push(envelope.id);
        return envelope;
      },
      makeEnvelope,
      (envelopes) => pushed.push(...envelopes.map((envelope) => envelope.id)),
    );

    const question = registry.reserve("session-1", {
      id: "question-message",
      role: "assistant",
      type: "agent_question",
      content: {
        type: "agent_question",
        questionId: "question-1",
        header: "Direction",
        question: "Which direction?",
        options: [],
        multiSelect: false,
        allowFreeText: true,
        status: "pending",
      },
    });
    const waiting = registry.reserve("session-1", {
      id: "waiting-message",
      role: "system",
      type: "lifecycle",
      content: { type: "lifecycle", status: "awaiting_user" },
    });

    expect([question?.seq, waiting?.seq]).toEqual([2, 3]);
    expect(pushed).toEqual([]);
    expect(registry.publishReserved("session-1", [question!, waiting!])).toBe(true);
    expect(pushed).toEqual(["question-message", "waiting-message"]);
  });

  test("pushes a durable id once, reuses its envelope, and rejects mismatched content", () => {
    const registry = createAgentExternalEventRegistry();
    let pushes = 0;
    const makeEnvelope = (input: Parameters<typeof registry.emit>[1]) => ({
      id: input.id ?? "generated",
      session_id: "session-1",
      seq: 2,
      role: input.role,
      message_type: input.type,
      content: input.content,
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const unregister = registry.register(
      "session-1",
      (input) => {
        pushes += 1;
        return makeEnvelope(input);
      },
      makeEnvelope,
      () => undefined,
    );
    const input = {
      id: "answer-1",
      role: "user" as const,
      type: "agent_answer" as const,
      content: {
        type: "agent_answer" as const,
        questionId: "question-1",
        selectedOptionIds: ["yes"],
        selectedOptions: [{ id: "yes", label: "Yes", description: "Continue" }],
        freeText: null,
        text: "Yes",
      },
    };

    const first = registry.emit("session-1", input);
    expect(registry.emit("session-1", input)).toBe(first);
    expect(pushes).toBe(1);
    expect(() =>
      registry.emit("session-1", {
        ...input,
        content: { ...input.content, selectedOptionIds: ["no"] },
      }),
    ).toThrow("External agent event id was reused with different content");
    unregister();
    expect(registry.emit("session-1", input)).toBeNull();
  });
});
