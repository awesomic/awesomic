import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  createAgentQuestionMcpServer,
  QUESTION_NEXT_TURN_TOOL_RESULT,
  SOMIC_QUESTION_TOOL_NAME,
} from "@/agent/capabilities/question-tool.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentExternalEventRegistry } from "@/agent/event-registry.ts";
import { AGENT_MESSAGE_PAYER_TEAM_FIELD } from "@/agent/message-execution-context.ts";
import {
  answer,
  createAgentQuestionAnswerRegistry,
  createQuestion,
  fitQuestionHeader,
  formatAnswerTurnPrompt,
  listPending,
  type PendingAgentQuestion,
  QUESTION_HEADER_MAX,
} from "@/agent/questions.ts";
import type { AgentSessionStore } from "@/agent/session.ts";
import type { PgPool } from "@/db/pool.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";

function registerTestExternalEvents(
  registry: ReturnType<typeof createAgentExternalEventRegistry>,
  sessionId: string,
  onEmit: () => void = () => undefined,
) {
  const makeEnvelope = (input: Parameters<typeof registry.emit>[1]) => ({
    id: input.id ?? randomUUID(),
    session_id: sessionId,
    seq: 3,
    role: input.role,
    message_type: input.type,
    content: input.content,
    parent_id: null,
    subagent_id: null,
    created_at: new Date(),
  });
  registry.register(
    sessionId,
    (input) => {
      onEmit();
      return makeEnvelope(input);
    },
    makeEnvelope,
    () => undefined,
  );
}

describe("a question header over its limit is cut to fit, not refused", () => {
  test("a header within the limit is kept as written", () => {
    expect(QUESTION_HEADER_MAX).toBe(24);
    expect(fitQuestionHeader("Text size")).toBe("Text size");
    expect(fitQuestionHeader("x".repeat(24))).toBe("x".repeat(24));
  });

  test("a longer header ends in an ellipsis at a word break and stays within the limit", () => {
    const fitted = fitQuestionHeader("Choose the hero image style");
    expect(fitted).toBe("Choose the hero image…");
    expect(Array.from(fitted).length).toBeLessThanOrEqual(QUESTION_HEADER_MAX);
  });

  test("a header with no word break in its second half is cut mid-word", () => {
    expect(fitQuestionHeader("Internationalizationsettings")).toBe("Internationalizationset…");
  });

  test("an emoji at the cut is never split into half a character", () => {
    const fitted = fitQuestionHeader(`${"a".repeat(22)}🎨🎨🎨`);
    expect(fitted).toBe(`${"a".repeat(22)}🎨…`);
    expect(fitted.isWellFormed()).toBe(true);
    // A family emoji is several code points joined into one character: it stays whole.
    const family = "👨‍👩‍👧";
    expect(fitQuestionHeader(`${"a".repeat(22)}${family}${family}${family}`)).toBe(`${"a".repeat(22)}${family}…`);
  });

  test("the word break is found in characters, not in UTF-16 units", () => {
    // Six emoji are 12 UTF-16 units but 6 characters: the break after them is in the first half, so no word cut.
    expect(fitQuestionHeader("🎨🎨🎨🎨🎨🎨 abcdefghijklmnopqrstuvwxyz")).toBe("🎨🎨🎨🎨🎨🎨 abcdefghijklmnop…");
  });

  test("ask_user_question with a 25-character header shows the card instead of failing input validation", async () => {
    // Production 03.11: "header is 25 characters, over the limit of 24 characters",
    // and the agent had to send the whole question again.
    const fixture = makeFixture();
    const server = createAgentQuestionMcpServer(
      fixture.runtime,
      { id: fixture.sessionId, task_id: fixture.taskId } as never,
      new AbortController().signal,
      "next_turn",
    ).instance as McpServer;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "question-header-test", version: "1.0.0" });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      const header = "Choose the hero image sty";
      expect(header).toHaveLength(25);
      const result = await client.callTool({
        name: SOMIC_QUESTION_TOOL_NAME,
        arguments: {
          header,
          question: "Which hero image style fits the landing page?",
          options: [
            { label: "Photo", description: "A real photo" },
            { label: "Illustration", description: "A drawn scene" },
          ],
        },
      });

      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([{ type: "text", text: QUESTION_NEXT_TURN_TOOL_RESULT }]);
      expect(fixture.pool.questions[0]?.header).toBe("Choose the hero image…");
      expect(fixture.store.messages[0]?.content).toMatchObject({
        type: "agent_question",
        header: "Choose the hero image…",
      });
    } finally {
      await client.close();
      await server.close();
    }
  });
});

describe("agent/questions", () => {
  test("creates a pending question, emits a card envelope, and marks session awaiting_user", async () => {
    const fixture = makeFixture();
    const created = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Choice",
      question: "Which direction?",
      options: [
        { label: "A", description: "Use A" },
        { label: "B", description: "Use B" },
      ],
    });

    expect(created.status).toBe("pending");
    expect(created.options.map((option) => option.id)).toEqual(["option_1", "option_2"]);
    expect(fixture.store.status).toBe("awaiting_user");
    expect(fixture.store.messages).toHaveLength(2);
    expect(fixture.store.messages[0]?.message_type).toBe("agent_question");
    expect(fixture.store.messages[1]?.content).toEqual({ type: "lifecycle", status: "awaiting_user" });
    expect(fixture.bus.events[0]?.id).toBe(fixture.store.messages[0]?.id);
    expect(fixture.bus.events[1]?.id).toBe(fixture.store.messages[1]?.id);
    expect(fixture.pool.questions[0]?.askedMessageId).toBe(fixture.store.messages[0]?.id);
  });

  test("answers once, resolves the live waiter, and ignores duplicate answers", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [
        { id: "react", label: "React", description: "React app" },
        { id: "html", label: "HTML", description: "Static HTML" },
      ],
    });
    const waiting = fixture.registry.waitForAnswer(fixture.sessionId, question.id);

    const first = await answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
      freeText: "Use Vite.",
    });

    expect(first.alreadyAnswered).toBe(false);
    expect(first.liveResolved).toBe(true);
    await expect(waiting).resolves.toMatchObject({ questionId: question.id, selectedOptionIds: ["react"] });
    expect(fixture.store.messages.at(-1)?.message_type).toBe("agent_answer");

    const duplicate = await answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["html"],
    });

    expect(duplicate.alreadyAnswered).toBe(true);
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toHaveLength(1);
    expect(duplicate.answer.selectedOptionIds).toEqual(["react"]);
  });

  test("does not resolve a live provider waiter before the exact answer envelope is durable", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Durability",
      question: "Continue?",
      options: [{ id: "yes", label: "Yes", description: "Continue" }],
    });
    const appendGate = deferred<void>();
    fixture.store.appendGate = appendGate.promise;
    const externalRegistry = createAgentExternalEventRegistry();
    fixture.runtime.eventRegistry = externalRegistry;
    registerTestExternalEvents(externalRegistry, fixture.sessionId);
    const waiting = fixture.registry.waitForAnswer(fixture.sessionId, question.id);
    let waiterResolved = false;
    void waiting.then(() => {
      waiterResolved = true;
    });
    const answering = answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["yes"],
      studioMediaPolicy: { kind: "standard" },
      provider: "claude",
    });

    await Promise.resolve();
    expect(waiterResolved).toBe(false);
    appendGate.resolve();
    await answering;
    await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    expect(fixture.store.messages.at(-1)?.content).toMatchObject({
      executionContext: { provider: "claude", studioMediaPolicy: { kind: "standard" } },
    });
  });

  for (const persistence of ["inserted", "exact_existing", "conflict"] as const) {
    test(`live answer handles ${persistence} durable-envelope result without inventing ownership`, async () => {
      const fixture = makeFixture();
      const question = await createQuestion(fixture.runtime, {
        sessionId: fixture.sessionId,
        taskId: fixture.taskId,
        header: "Live",
        question: "Continue?",
        options: [{ id: "yes", label: "Yes", description: "Continue" }],
      });
      fixture.store.forcedPersistence = persistence;
      const externalRegistry = createAgentExternalEventRegistry();
      fixture.runtime.eventRegistry = externalRegistry;
      registerTestExternalEvents(externalRegistry, fixture.sessionId);
      const waiting = fixture.registry.waitForAnswer(fixture.sessionId, question.id);
      let resolved = false;
      void waiting.then(() => {
        resolved = true;
      });

      const result = await answer(fixture.runtime, {
        sessionId: fixture.sessionId,
        questionId: question.id,
        selectedOptionIds: ["yes"],
        studioMediaPolicy: { kind: "standard" },
        provider: "claude",
      });
      await Promise.resolve();

      expect(result.effectOwner).toBe(persistence !== "conflict");
      expect(resolved).toBe(persistence !== "conflict");
      if (persistence !== "conflict") {
        expect(fixture.store.messages.at(-1)?.content).toMatchObject({
          executionContext: { provider: "claude", studioMediaPolicy: { kind: "standard" } },
        });
      }
    });
  }

  test("concurrent answers elect one durable answer envelope", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    const answers = await Promise.all([
      answer(fixture.runtime, {
        sessionId: fixture.sessionId,
        questionId: question.id,
        selectedOptionIds: ["react"],
      }),
      answer(fixture.runtime, {
        sessionId: fixture.sessionId,
        questionId: question.id,
        selectedOptionIds: ["react"],
      }),
    ]);

    expect(answers.filter((result) => result.effectOwner)).toHaveLength(1);
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toEqual([
      expect.objectContaining({ id: expect.any(String) }),
    ]);
  });

  test("concurrent live answers push the canonical envelope once", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    const externalRegistry = createAgentExternalEventRegistry();
    fixture.runtime.eventRegistry = externalRegistry;
    let pushes = 0;
    const pushed = deferred<void>();
    registerTestExternalEvents(externalRegistry, fixture.sessionId, () => {
      pushes += 1;
      pushed.resolve();
    });
    const releaseAppend = deferred<void>();
    fixture.store.appendGate = releaseAppend.promise;

    const first = answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
    });
    await pushed.promise;
    const observer = answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
    });
    expect(pushes).toBe(1);
    releaseAppend.resolve();
    const results = await Promise.all([first, observer]);
    expect(pushes).toBe(1);
    expect(results.filter((result) => result.effectOwner)).toHaveLength(1);
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toHaveLength(1);
  });

  test("repairs the canonical answer after its first envelope append fails", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    fixture.store.failNextAppend = true;

    await expect(
      answer(fixture.runtime, { sessionId: fixture.sessionId, questionId: question.id, selectedOptionIds: ["react"] }),
    ).rejects.toThrow("injected append failure");
    expect(fixture.pool.questions[0]).toMatchObject({ status: "answered", answeredMessageId: null });

    const retry = await answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
    });

    expect(retry.envelope?.id).toBeString();
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toHaveLength(1);
  });

  test("a CAS loser repairs the winning answer after its concurrent envelope append releases", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    const releaseAppend = deferred<void>();
    const loserReached = deferred<void>();
    const releaseLoser = deferred<void>();
    fixture.store.appendGate = releaseAppend.promise;
    fixture.store.failNextAppend = true;
    fixture.pool.onAnswerClaimMiss = async () => {
      loserReached.resolve();
      await releaseLoser.promise;
    };
    const waiting = fixture.registry.waitForAnswer(fixture.sessionId, question.id);

    const first = answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
    });
    const loser = answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
    });
    await loserReached.promise;
    releaseAppend.resolve();
    await expect(first).rejects.toThrow("injected append failure");
    releaseLoser.resolve();

    const repaired = await loser;
    await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    expect(repaired.alreadyAnswered).toBe(true);
    expect(repaired.liveResolved).toBe(true);
    expect(repaired.envelope?.id).toBeString();
    expect(fixture.pool.questions[0]).toMatchObject({ status: "answered", answeredMessageId: repaired.envelope?.id });
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toHaveLength(1);
  });

  test("a retry resolves the live waiter after the consumer durably wins an interrupted answer append", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    const externalRegistry = createAgentExternalEventRegistry();
    fixture.runtime.eventRegistry = externalRegistry;
    registerTestExternalEvents(externalRegistry, fixture.sessionId);
    const appendIfAbsent = fixture.store.appendMessageIfAbsent.bind(fixture.store);
    let interruptWinner = true;
    fixture.store.appendMessageIfAbsent = async (envelope) => {
      if (interruptWinner && envelope.message_type === "agent_answer") {
        interruptWinner = false;
        fixture.store.messages.push(envelope);
        throw new Error("injected explicit append interruption");
      }
      return appendIfAbsent(envelope);
    };
    const waiting = fixture.registry.waitForAnswer(fixture.sessionId, question.id);
    const input = {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
      studioMediaPolicy: { kind: "standard" as const },
      provider: "claude" as const,
    };

    await expect(answer(fixture.runtime, input)).rejects.toThrow("injected explicit append interruption");
    const retry = await answer(fixture.runtime, input);

    await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    expect(retry).toMatchObject({ alreadyAnswered: true, liveResolved: true, effectOwner: true });
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toHaveLength(1);
  });

  test("a live retry persists the cached canonical answer after the first append fails", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    const externalRegistry = createAgentExternalEventRegistry();
    fixture.runtime.eventRegistry = externalRegistry;
    let pushes = 0;
    registerTestExternalEvents(externalRegistry, fixture.sessionId, () => {
      pushes += 1;
    });
    fixture.store.failNextAppend = true;
    const waiting = fixture.registry.waitForAnswer(fixture.sessionId, question.id);
    const input = {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
      studioMediaPolicy: { kind: "standard" as const },
      provider: "claude" as const,
    };

    await expect(answer(fixture.runtime, input)).rejects.toThrow("injected append failure");
    const retried = await answer(fixture.runtime, input);

    expect(pushes).toBe(1);
    expect(retried.effectOwner).toBe(true);
    expect(retried.liveResolved).toBe(true);
    await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    expect(fixture.store.messages.filter((event) => event.message_type === "agent_answer")).toHaveLength(1);
  });

  test("an answer records the team its resume was admitted against, and a retry replays that answer", async () => {
    const fixture = makeFixture();
    const question = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Stack",
      question: "Which stack?",
      options: [{ id: "react", label: "React", description: "React app" }],
    });
    const input = {
      sessionId: fixture.sessionId,
      questionId: question.id,
      selectedOptionIds: ["react"],
      studioMediaPolicy: { kind: "standard" as const },
      provider: "claude" as const,
      payerTeamId: "00000000-0000-4000-8000-0000000000a1",
    };
    await answer(fixture.runtime, input);
    const retried = await answer(fixture.runtime, input);

    expect(retried.alreadyAnswered).toBe(true);
    const answers = fixture.store.messages.filter((event) => event.message_type === "agent_answer");
    expect(answers).toHaveLength(1);
    expect(answers[0]?.content).toMatchObject({
      executionContext: {
        provider: "claude",
        studioMediaPolicy: { kind: "standard" },
        [AGENT_MESSAGE_PAYER_TEAM_FIELD]: input.payerTeamId,
      },
    });
  });

  test("listPending excludes answered rows and validates single-select answers", async () => {
    const fixture = makeFixture();
    const one = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "One",
      question: "Pick one?",
      options: [
        { id: "a", label: "A", description: "A" },
        { id: "b", label: "B", description: "B" },
      ],
    });
    const two = await createQuestion(fixture.runtime, {
      sessionId: fixture.sessionId,
      taskId: fixture.taskId,
      header: "Two",
      question: "Pick many?",
      multiSelect: true,
      options: [
        { id: "a", label: "A", description: "A" },
        { id: "b", label: "B", description: "B" },
      ],
    });

    await expect(
      answer(fixture.runtime, {
        sessionId: fixture.sessionId,
        questionId: one.id,
        selectedOptionIds: ["a", "b"],
      }),
    ).rejects.toThrow(/only one/);

    await answer(fixture.runtime, {
      sessionId: fixture.sessionId,
      questionId: two.id,
      selectedOptionIds: ["a", "b"],
    });

    expect((await listPending(fixture.pool as unknown as PgPool, fixture.sessionId)).map((q) => q.id)).toEqual([
      one.id,
    ]);
  });
});

const ZERO_ROWS = Symbol("the handoff statement matched no session row");

describe("a question that cannot be stored", () => {
  async function failedCreate(failure: unknown, { liveTurnInThisProcess = false } = {}) {
    const fixture = makeFixture();
    const zeroRows = failure === ZERO_ROWS;
    if (liveTurnInThisProcess) {
      const externalRegistry = createAgentExternalEventRegistry();
      fixture.runtime.eventRegistry = externalRegistry;
      registerTestExternalEvents(externalRegistry, fixture.sessionId);
    }
    const pool = {
      query: async () => {
        if (zeroRows) return { rows: [] };
        throw failure;
      },
    } as unknown as PgPool;
    const lines: string[] = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string) => {
      lines.push(chunk.trim());
      return true;
    }) as typeof process.stderr.write;
    let thrown: unknown;
    try {
      await createQuestion(
        { ...fixture.runtime, pool },
        {
          sessionId: fixture.sessionId,
          taskId: fixture.taskId,
          header: "Plan",
          question: "Private plan text?",
          options: [{ label: "Yes", description: "Go ahead" }],
        },
      );
    } catch (error) {
      thrown = error;
    } finally {
      process.stderr.write = origStderrWrite;
    }
    const entries = lines.map((line) => JSON.parse(line)).filter((entry) => entry.component === "agent-questions");
    return { fixture, thrown, entries };
  }

  test("logs the Postgres code and constraint the agent never sees", async () => {
    const { fixture, thrown, entries } = await failedCreate(
      Object.assign(new Error('duplicate key value violates unique constraint "agent_messages_seq_per_session"'), {
        code: "23505",
        constraint: "agent_messages_seq_per_session",
      }),
    );

    expect((thrown as Error).message).toBe(
      `Database error: Failed to create agent question for session ${fixture.sessionId}`,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: "error",
      msg: "Agent question failed before reaching the user",
      session_id: fixture.sessionId,
      task_id: fixture.taskId,
      reserved_by_live_turn: false,
      attempted_question_seq: null,
      attempted_waiting_seq: null,
      pg_code: "23505",
      pg_constraint: "agent_messages_seq_per_session",
    });
    expect(JSON.stringify(entries[0])).not.toContain("Private plan text");
  });

  test("says when this process held the live turn's seq reservation", async () => {
    const { entries } = await failedCreate(Object.assign(new Error("duplicate key"), { code: "23505" }), {
      liveTurnInThisProcess: true,
    });

    expect(entries[0]).toMatchObject({
      reserved_by_live_turn: true,
      attempted_question_seq: 3,
      attempted_waiting_seq: 3,
      pg_code: "23505",
    });
  });

  test("a handoff that matched no session row is named by its own error, with no Postgres code", async () => {
    // The real path: the handoff statement returns no row and `commitQuestionHandoff` throws.
    const { fixture, entries } = await failedCreate(ZERO_ROWS);

    expect(entries[0]).toMatchObject({
      err_name: "DatabaseError",
      pg_code: null,
      pg_constraint: null,
      err: `Database error: Question handoff did not own session ${fixture.sessionId}`,
    });
  });
});

describe("formatAnswerTurnPrompt", () => {
  test("delivers a typed reply when no option is selected", () => {
    expect(formatAnswerTurnPrompt({ question: "Which list?", selectedLabels: [], freeText: " trends " })).toBe(
      [
        "The user answered your pending question.",
        "",
        "Question: Which list?",
        "User reply: trends",
        "",
        "Continue from the point where you asked this question.",
      ].join("\n"),
    );
  });

  test("delivers selected options together with the typed notes", () => {
    const prompt = formatAnswerTurnPrompt({
      question: "Which list?",
      selectedLabels: ["Files", "Projects"],
      freeText: "grid view too",
    });
    expect(prompt).toContain("Selected: Files, Projects");
    expect(prompt).toContain("User notes: grid view too");
  });

  test("states an empty answer explicitly", () => {
    expect(formatAnswerTurnPrompt({ question: "Which list?", selectedLabels: [], freeText: "  " })).toContain(
      "Selected: None",
    );
  });
});

function makeFixture() {
  const sessionId = randomUUID();
  const taskId = randomUUID();
  const pool = new FakeQuestionPool(sessionId, taskId);
  const store = new FakeStore(pool);
  const bus = new FakeBus();
  const registry = createAgentQuestionAnswerRegistry();
  return {
    sessionId,
    taskId,
    pool,
    store,
    bus,
    registry,
    runtime: {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: bus as unknown as ChatEventBus,
      answerRegistry: registry,
      eventRegistry: undefined as ReturnType<typeof createAgentExternalEventRegistry> | undefined,
      publicAppUrl: "https://studio.test",
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

class FakeStore implements Partial<AgentSessionStore> {
  messages: AgentEventEnvelope[] = [];
  status = "idle";
  failNextAppend = false;
  forcedPersistence: "inserted" | "exact_existing" | "conflict" | null = null;
  appendGate: Promise<void> | null = null;

  constructor(pool?: FakeQuestionPool) {
    if (pool) pool.handoffStore = this;
  }

  async setStatus(_id: string, status: string): Promise<void> {
    this.status = status;
  }

  async appendMessage(envelope: AgentEventEnvelope): Promise<void> {
    await this.appendGate;
    if (this.failNextAppend) {
      this.failNextAppend = false;
      throw new Error("injected append failure");
    }
    this.messages.push(envelope);
  }
  async appendMessageIfAbsent(envelope: AgentEventEnvelope): Promise<"inserted" | "exact_existing" | "conflict"> {
    if (this.forcedPersistence) {
      const forced = this.forcedPersistence;
      this.forcedPersistence = null;
      if (forced !== "conflict" && !this.messages.some((message) => message.id === envelope.id)) {
        await this.appendMessage(envelope);
      }
      return forced;
    }
    const existing = this.messages.find((message) => message.id === envelope.id || message.seq === envelope.seq);
    if (existing) return existing.id === envelope.id ? "exact_existing" : "conflict";
    await this.appendMessage(envelope);
    return "inserted";
  }

  async latestSeq(): Promise<number> {
    return this.messages.reduce((max, event) => Math.max(max, event.seq), 0);
  }
  async loadMessages(): Promise<AgentEventEnvelope[]> {
    return [...this.messages];
  }
}

class FakeBus implements Partial<ChatEventBus> {
  events: AgentEventEnvelope[] = [];
  publish(envelope: AgentEventEnvelope): void {
    this.events.push(envelope);
  }
}

class FakeQuestionPool {
  questions: PendingAgentQuestion[] = [];
  handoffStore: FakeStore | null = null;
  onAnswerClaimMiss: (() => Promise<void>) | null = null;

  constructor(
    private readonly sessionId: string,
    private readonly taskId: string,
  ) {}

  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("WITH locked_task AS MATERIALIZED")) {
      if (sql.includes("queued_session AS")) {
        if (this.handoffStore?.status === "awaiting_user") this.handoffStore.status = "queued";
        return rows([{ session_exists: true, task_projected: true }] as T[]);
      }
      const questionSeq = (this.handoffStore?.messages.at(-1)?.seq ?? 0) + 1;
      const waitingSeq = questionSeq + 1;
      const row: PendingAgentQuestion = {
        id: params[0] as string,
        sessionId: params[1] as string,
        taskId: params[2] as string,
        toolUseId: (params[3] as string | null) ?? null,
        header: params[4] as string,
        question: params[5] as string,
        options: JSON.parse(params[6] as string),
        multiSelect: params[7] as boolean,
        allowFreeText: params[8] as boolean,
        status: "pending",
        selectedOptionIds: [],
        freeText: null,
        askedMessageId: params[9] as string,
        answeredMessageId: null,
        resumeEnqueuedAt: null,
        createdAt: new Date(),
        answeredAt: null,
      };
      this.questions.push(row);
      if (this.handoffStore) {
        this.handoffStore.messages.push(
          {
            id: params[9] as string,
            session_id: row.sessionId,
            seq: questionSeq,
            role: "assistant",
            message_type: "agent_question",
            content: JSON.parse(params[11] as string),
            parent_id: null,
            subagent_id: null,
            created_at: params[12] as Date,
          },
          {
            id: params[13] as string,
            session_id: row.sessionId,
            seq: waitingSeq,
            role: "system",
            message_type: "lifecycle",
            content: JSON.parse(params[15] as string),
            parent_id: null,
            subagent_id: null,
            created_at: params[16] as Date,
          },
        );
        this.handoffStore.status = "awaiting_user";
      }
      return rows([{ ...toDbRow(row), question_seq: questionSeq, waiting_seq: waitingSeq }] as T[]);
    }
    if (sql.includes("INSERT INTO pending_agent_questions")) {
      const row: PendingAgentQuestion = {
        id: params[0] as string,
        sessionId: params[1] as string,
        taskId: params[2] as string,
        toolUseId: (params[3] as string | null) ?? null,
        header: params[4] as string,
        question: params[5] as string,
        options: JSON.parse(params[6] as string),
        multiSelect: params[7] as boolean,
        allowFreeText: params[8] as boolean,
        status: "pending",
        selectedOptionIds: [],
        freeText: null,
        askedMessageId: null,
        answeredMessageId: null,
        resumeEnqueuedAt: null,
        createdAt: new Date(1_700_000_000_000 + this.questions.length),
        answeredAt: null,
      };
      this.questions.push(row);
      return rows([toDbRow(row)] as T[]);
    }
    if (sql.includes("SET asked_message_id")) {
      const q = this.questions.find((item) => item.id === params[0]);
      if (q) q.askedMessageId = params[1] as string;
      return rows([]);
    }
    if (sql.includes("status = 'answered' AND answered_message_id IS NULL")) {
      const q = this.questions.find(
        (item) =>
          item.id === params[0] &&
          item.sessionId === params[1] &&
          item.status === "answered" &&
          !item.answeredMessageId,
      );
      if (!q) return rows([]);
      q.answeredMessageId = params[2] as string;
      return rows([{ id: q.id }] as T[]);
    }
    if (sql.includes("SET answered_message_id")) {
      const q = this.questions.find((item) => item.id === params[0]);
      if (q) q.answeredMessageId = params[1] as string;
      return rows([]);
    }
    if (sql.includes("SET resume_enqueued_at")) {
      const q = this.questions.find((item) => item.id === params[0]);
      if (!q || q.resumeEnqueuedAt) return rows([]);
      q.resumeEnqueuedAt = new Date();
      return rows([{ id: q.id }] as T[]);
    }
    if (sql.includes("SET status = 'answered'")) {
      const q = this.questions.find(
        (item) => item.id === params[0] && item.sessionId === params[1] && item.status === "pending",
      );
      if (!q) {
        await this.onAnswerClaimMiss?.();
        return rows([]);
      }
      q.status = "answered";
      q.selectedOptionIds = params[2] as string[];
      q.freeText = (params[3] as string | null) ?? null;
      q.answeredMessageId = null;
      q.answeredAt = new Date();
      return rows([toDbRow(q)] as T[]);
    }
    if (sql.includes("FROM pending_agent_questions") && sql.includes("status = 'pending'")) {
      return rows(
        this.questions.filter((item) => item.sessionId === params[0] && item.status === "pending").map(toDbRow) as T[],
      );
    }
    if (sql.includes("FROM pending_agent_questions")) {
      return rows(
        this.questions.filter((item) => item.id === params[0] && item.sessionId === params[1]).map(toDbRow) as T[],
      );
    }
    if (sql.includes("FROM agent_sessions")) {
      return rows([{ id: this.sessionId, task_id: this.taskId }] as T[]);
    }
    return rows([]);
  }
}

function toDbRow(q: PendingAgentQuestion) {
  return {
    id: q.id,
    session_id: q.sessionId,
    task_id: q.taskId,
    tool_use_id: q.toolUseId,
    header: q.header,
    question: q.question,
    options: q.options,
    multi_select: q.multiSelect,
    allow_free_text: q.allowFreeText,
    status: q.status,
    selected_option_ids: q.selectedOptionIds,
    free_text: q.freeText,
    asked_message_id: q.askedMessageId,
    answered_message_id: q.answeredMessageId,
    resume_enqueued_at: q.resumeEnqueuedAt,
    created_at: q.createdAt,
    answered_at: q.answeredAt,
  };
}

function rows<T>(rowsValue: T[]): { rows: T[]; rowCount: number } {
  return { rows: rowsValue, rowCount: rowsValue.length };
}
