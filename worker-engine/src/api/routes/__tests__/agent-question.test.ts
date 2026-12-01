import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  buildBudgetDecisionQuestion,
  SESSION_BUDGET_CONTINUE_OPTION_ID,
  SESSION_BUDGET_WRAP_UP_OPTION_ID,
} from "@/agent/budget-question.ts";
import type { ChatEventBus } from "@/agent/chat-event-bus.ts";
import { createAgentExternalEventRegistry } from "@/agent/event-registry.ts";
import { assertRequestedEffortSupported } from "@/agent/model-capabilities/admission.ts";
import {
  BUILD_PREFLIGHT_CONFIRM_OPTION_ID,
  BUILD_PREFLIGHT_DECLINE_OPTION_ID,
  BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX,
  BUILD_PREFLIGHT_SESSION_BUDGET_USD,
  buildPreflightResumePayload,
} from "@/agent/preflight-question.ts";
import type { AgentReasoningEffort } from "@/agent/providers/provider.ts";
import { createAgentQuestionAnswerRegistry, createQuestion, type PendingAgentQuestion } from "@/agent/questions.ts";
import type { AgentSession, AgentSessionStore } from "@/agent/session.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import type { AgentMessageQueue } from "@/api/routes/agent-message.ts";
import type { PgPool } from "@/db/pool.ts";
import type { DurableSessionBudgetGuard } from "@/queue/session-cost-guard.ts";
import { ValidationError } from "@/shared/index.ts";
import type { AgentEventEnvelope } from "@/shared/types/events.ts";
import { createAgentQuestionHandler } from "../agent-question.ts";

/** Team ids are uuids: the answer records the paying team, and its parser accepts only a uuid. */
const TEAM_ID = "00000000-0000-4000-8000-0000000000e1";

describe("agent question route", () => {
  test("refuses an answer after a newer user turn has started", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    store.messages.push({
      id: randomUUID(),
      session_id: session.id,
      seq: (store.messages.at(-1)?.seq ?? 0) + 1,
      role: "user",
      message_type: "message",
      content: { type: "message", role: "user", text: "A newer request" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    pool.staleQuestionIds.add(question.id);
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      new FakeQueue(),
      undefined,
      allowedBillingService(),
    );

    await expect(
      handler.answer(
        new Request("http://test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selectedOptionIds: ["a"] }),
        }),
        session.id,
        question.id,
        authCtx(),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT", statusCode: 409 });
  });

  test("answers a pending question and enqueues a resumed turn when no live waiter exists", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    // The chat stands on an explicit tier. This job used to be pinned as
    // `{ sessionId, taskId, messageId }` and nothing else, which recorded the
    // defect rather than the contract: the queue payload is the only place the
    // worker reads a tier from, so a resume without one runs Sonnet with
    // extended thinking switched off at a tier the user never picked.
    pool.standingExecutionContext = {
      provider: "claude",
      model: "claude-sonnet-5",
      requestedProvider: "claude",
      requestedModel: "claude-sonnet-5",
      reasoningEffort: "xhigh",
    };
    const store = new FakeStore(session, pool);
    const bus = new FakeBus();
    const registry = createAgentQuestionAnswerRegistry();
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: bus as unknown as ChatEventBus,
      answerRegistry: registry,
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    const queue = new FakeQueue();
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      allowedBillingService(),
    );

    const res = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"], freeText: "Go." }),
      }),
      session.id,
      question.id,
      authCtx(),
    );
    const json = (await res.json()) as { status: string; resumeQueued: boolean; liveResolved: boolean };

    expect(json).toMatchObject({ status: "answered", resumeQueued: true, liveResolved: false });
    const answerMessageId = store.messages.findLast((message) => message.message_type === "agent_answer")?.id;
    expect(answerMessageId).toBeString();
    expect(queue.jobs).toEqual([
      {
        sessionId: session.id,
        taskId: session.task_id,
        messageId: answerMessageId as string,
        actorUserId: "user-1",
        reasoningEffort: "xhigh",
      },
    ]);
    expect(store.messages.findLast((message) => message.message_type === "agent_answer")?.content).toMatchObject({
      executionContext: { provider: "claude", studioMediaPolicy: { kind: "standard" } },
      // The queued answer is its own turn: routing and billing need who answered.
      author: { id: "user-1", email: "user@example.test", name: "User", avatarUrl: null },
    });
    expect(store.status).toBe("queued");
    expect(pool.questions[0]?.resumeEnqueuedAt).toBeInstanceOf(Date);
    expect(
      bus.published.filter((event) => event.content.type === "lifecycle" && event.content.status === "queued"),
    ).toHaveLength(1);
  });

  test("answers after Stop, marks the resume durable, and queues exactly one turn", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    store.status = "interrupted";
    const queue = new FakeQueue();
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      allowedBillingService(),
    );

    const response = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"] }),
      }),
      session.id,
      question.id,
      authCtx(),
    );

    expect(response.status).toBe(200);
    expect(store.status).toBe("queued");
    expect(pool.questions[0]?.resumeEnqueuedAt).toBeInstanceOf(Date);
    expect(queue.jobs).toHaveLength(1);
  });

  test("fallback answer persists quota-backed Studio media authority without copying it into the queue", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    const queue = new FakeQueue();
    const quotaCalls: unknown[] = [];
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      {
        checkQuota: async (...args) => {
          quotaCalls.push(args);
          return {
            allowed: true,
            used: 0,
            limit: 10,
            effectiveLimit: 10,
            creditBalance: 10,
            plan: "team",
            teamUsed: 0,
            userCap: null,
            unlimitedBudget: false,
            remainingUsd: 10,
          };
        },
      },
    );

    await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"] }),
      }),
      session.id,
      question.id,
      authCtx(),
    );

    expect(quotaCalls).toEqual([["user-1", TEAM_ID, undefined, { admitsTurn: { taskId: session.task_id } }]]);
    const answerEnvelope = store.messages.findLast((message) => message.message_type === "agent_answer");
    expect(answerEnvelope?.content).toMatchObject({
      type: "agent_answer",
      // The resumed turn is billed to the team its quota was checked against.
      executionContext: { provider: "claude", studioMediaPolicy: { kind: "standard" }, payerTeamId: TEAM_ID },
    });
    const answerMessageId = answerEnvelope?.id;
    expect(answerMessageId).toBeString();
    // This chat never chose a tier, so the resume must not acquire one: a
    // default invented here is the same substitution as a choice dropped.
    expect(queue.jobs).toEqual([
      { sessionId: session.id, taskId: session.task_id, messageId: answerMessageId as string, actorUserId: "user-1" },
    ]);
  });

  test("concurrent live ordinary answers continue once without queue replay", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const eventRegistry = createAgentExternalEventRegistry();
    const liveEvents: AgentEventEnvelope[] = [];
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
      eventRegistry,
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    let nextSeq = await store.latestSeq();
    const emitLive = (input: Parameters<typeof eventRegistry.emit>[1]) => {
      const envelope: AgentEventEnvelope = {
        id: input.id ?? randomUUID(),
        session_id: session.id,
        seq: ++nextSeq,
        role: input.role,
        message_type: input.type,
        content: input.content,
        parent_id: input.parentId ?? null,
        subagent_id: input.subagentId ?? null,
        created_at: new Date(),
      };
      liveEvents.push(envelope);
      return envelope;
    };
    eventRegistry.register(session.id, emitLive, emitLive, () => undefined);
    const waiting = runtime.answerRegistry.waitForAnswer(session.id, question.id);
    const queue = new FakeQueue();
    let quotaCalls = 0;
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return allowedQuota();
        },
      },
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"] }),
      });

    const responses = await Promise.all([
      handler.answer(request(), session.id, question.id, authCtx()),
      handler.answer(request(), session.id, question.id, authCtx()),
    ]);

    await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    expect(responses).toHaveLength(2);
    expect(quotaCalls).toBe(2);
    expect(store.messages.filter((message) => message.content.type === "agent_answer")).toHaveLength(1);
    expect(
      liveEvents.map((message) => [
        message.message_type,
        message.content.type,
        message.content.type === "lifecycle" ? message.content.status : undefined,
      ]),
    ).toEqual([
      ["agent_answer", "agent_answer", undefined],
      ["lifecycle", "lifecycle", "running"],
    ]);
    // The live turn persists the running row with its own sequence; the route writing the same
    // row too would race that identical insert.
    expect(
      store.messages.filter((message) => message.content.type === "lifecycle" && message.content.status === "running"),
    ).toHaveLength(0);
    expect(queue.jobs).toEqual([]);
    expect(store.status).toBe("running");
  });

  test("retry wakes the live provider only after a consumer durably stores the exact authorized answer", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const eventRegistry = createAgentExternalEventRegistry();
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
      eventRegistry,
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    const makeEnvelope = (input: Parameters<typeof eventRegistry.emit>[1]) => ({
      id: input.id ?? randomUUID(),
      session_id: session.id,
      seq: 2,
      role: input.role,
      message_type: input.type,
      content: input.content,
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    eventRegistry.register(session.id, makeEnvelope, makeEnvelope, () => undefined);
    const appendIfAbsent = store.appendMessageIfAbsent.bind(store);
    let interruptWinner = true;
    store.appendMessageIfAbsent = async (envelope) => {
      if (interruptWinner && envelope.message_type === "agent_answer") {
        interruptWinner = false;
        store.messages.push(envelope);
        throw new Error("injected explicit append interruption");
      }
      return appendIfAbsent(envelope);
    };
    const waiting = runtime.answerRegistry.waitForAnswer(session.id, question.id);
    let quotaCalls = 0;
    const queue = new FakeQueue();
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return allowedQuota();
        },
      },
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"] }),
      });

    await expect(handler.answer(request(), session.id, question.id, authCtx())).rejects.toThrow(
      "injected explicit append interruption",
    );
    const retry = await handler.answer(request(), session.id, question.id, authCtx());

    await expect(waiting).resolves.toMatchObject({ questionId: question.id });
    expect(retry.status).toBe(200);
    expect(quotaCalls).toBe(1);
    expect(queue.jobs).toEqual([]);
    expect(store.messages.filter((message) => message.message_type === "agent_answer")).toHaveLength(1);
    expect(store.status).toBe("running");
    expect(pool.questions[0]?.resumeEnqueuedAt).toBeInstanceOf(Date);
  });

  test("does not replay a resumed turn after queue delivery has an indeterminate outcome", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    const jobs: Parameters<AgentMessageQueue["enqueueAgentTurn"]>[0][] = [];
    let failEnqueue = true;
    const queue: AgentMessageQueue = {
      enqueueAgentTurn: async (input) => {
        if (failEnqueue) {
          failEnqueue = false;
          throw new Error("injected queue failure");
        }
        jobs.push(input);
      },
    };
    let quotaCalls = 0;
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return {
            allowed: true,
            used: 0,
            limit: 10,
            effectiveLimit: 10,
            creditBalance: 10,
            plan: "team",
            teamUsed: 0,
            userCap: null,
            unlimitedBudget: false,
            remainingUsd: 10,
          };
        },
      },
    );
    const answerRequest = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"] }),
      });

    await expect(handler.answer(answerRequest(), session.id, question.id, authCtx())).rejects.toThrow(
      "injected queue failure",
    );
    const response = await handler.answer(answerRequest(), session.id, question.id, authCtx());

    expect(response.status).toBe(200);
    expect(quotaCalls).toBe(1);
    expect(jobs).toHaveLength(0);
    expect(store.messages.filter((message) => message.content.type === "agent_answer")).toHaveLength(1);
  });

  test("without billing an answer resumes the turn without Studio media funding, and a retry stays answered", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    const enqueued: unknown[] = [];
    const queue: AgentMessageQueue = {
      enqueueAgentTurn: async (job: unknown) => {
        enqueued.push(job);
      },
    };
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
    );
    const answerRequest = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: ["a"] }),
      });

    const response = await handler.answer(answerRequest(), session.id, question.id, authCtx());
    const retry = await handler.answer(answerRequest(), session.id, question.id, authCtx());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "answered", resumeQueued: true });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ status: "answered", alreadyAnswered: true });
    expect(pool.questions[0]?.status).toBe("answered");
    expect(enqueued).toHaveLength(1);
    expect(JSON.stringify(enqueued[0])).not.toContain("studioMediaPolicy");
    const answers = store.messages.filter((message) => message.content.type === "agent_answer");
    expect(answers).toHaveLength(1);
    expect(answers[0]?.content).not.toHaveProperty("executionContext");
  });

  test("denied answer quota persists no answer and enqueues no resumed turn", async () => {
    const session = makeSession();
    const pool = new FakeRouteQuestionPool();
    const store = new FakeStore(session, pool);
    const runtime = {
      pool: pool as unknown as PgPool,
      store: store as unknown as AgentSessionStore,
      bus: new FakeBus() as unknown as ChatEventBus,
      answerRegistry: createAgentQuestionAnswerRegistry(),
      publicAppUrl: "https://studio.test",
    };
    const question = await createQuestion(runtime, {
      sessionId: session.id,
      taskId: session.task_id,
      header: "Choice",
      question: "Choose?",
      options: [{ id: "a", label: "A", description: "A" }],
    });
    const before = store.messages.length;
    const queue = new FakeQueue();
    const handler = createAgentQuestionHandler(
      pool as unknown as PgPool,
      store as unknown as AgentSessionStore,
      runtime,
      queue,
      undefined,
      {
        checkQuota: async () => ({
          allowed: false,
          used: 10,
          limit: 10,
          effectiveLimit: 10,
          creditBalance: 0,
          plan: "team",
          teamUsed: 10,
          userCap: null,
          blockReason: "team_budget_exhausted",
          unlimitedBudget: false,
          remainingUsd: 0,
        }),
      },
    );

    await expect(
      handler.answer(
        new Request("http://test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selectedOptionIds: ["a"] }),
        }),
        session.id,
        question.id,
        authCtx(),
      ),
    ).rejects.toMatchObject({ code: "BILLING_QUOTA_EXCEEDED" });
    expect(store.messages).toHaveLength(before);
    expect(queue.jobs).toEqual([]);
  });

  test("bumps the durable allowance before resuming a budget check-in", async () => {
    const fixture = await budgetQuestionFixture();
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    const res = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );
    const json = (await res.json()) as { resumeQueued: boolean };
    const duplicate = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(fixture.queue.jobs).toHaveLength(1);
    expect(fixture.store.status).toBe("queued");
    expect(json.resumeQueued).toBe(true);
    expect(duplicate.status).toBe(200);
  });

  test("continuing past a budget check-in keeps the tier the chat was paused at", async () => {
    // The reported defect, end to end: pick xhigh on Sonnet 5, hit "Paused to
    // check in", press Continue — and every turn after that ran with extended
    // thinking off, because `payload.reasoningEffort` is the only tier the
    // worker ever sees and this resume sent none.
    const fixture = await budgetQuestionFixture();
    fixture.pool.standingExecutionContext = {
      provider: "claude",
      model: "claude-sonnet-5",
      requestedProvider: "claude",
      requestedModel: "claude-sonnet-5",
      reasoningEffort: "xhigh",
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(fixture.queue.jobs).toHaveLength(1);
    expect(fixture.queue.jobs[0]?.reasoningEffort).toBe("xhigh");
  });

  test("a Cursor-routed chat resumes on the tier it was admitted with", async () => {
    // Cursor-first routing keeps the user's native ask on the message while the
    // session runs `cursor/claude-opus-5-high`. The tier belongs to the native
    // pair; reading it off the routed side would lose it a second way.
    const fixture = await budgetQuestionFixture();
    fixture.pool.standingExecutionContext = {
      provider: "cursor",
      model: "cursor/claude-opus-5-high",
      requestedProvider: "claude",
      requestedModel: "claude-opus-5",
      reasoningEffort: "xhigh",
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(fixture.queue.jobs[0]?.reasoningEffort).toBe("xhigh");
  });

  test("a standing tier the model cannot express refuses before anything is answered", async () => {
    // Effort used to be validated as a bare value, so transcripts exist that
    // pair a tier with a model Studio exposes none for. Carrying that pair
    // forward silently is the defect again; the honest answer is a refusal, and
    // it has to land before the answer CAS, the allowance bump, or the queue.
    const fixture = await budgetQuestionFixture();
    fixture.pool.standingExecutionContext = {
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      requestedProvider: "opencode",
      requestedModel: "moonshotai/kimi-k3",
      reasoningEffort: "high",
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    let refusal: unknown;
    try {
      await handler.answer(
        new Request("http://test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
        }),
        fixture.session.id,
        fixture.question.id,
        authCtx(),
      );
    } catch (error) {
      refusal = error;
    }

    expect(refusal).toBeInstanceOf(ValidationError);
    expect((refusal as ValidationError).message).toContain("reasoning_effort");
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.bumpedSessions).toEqual([]);
    expect(fixture.pool.questions[0]?.status).toBe("pending");
    expect(fixture.store.status).toBe("awaiting_user");
  });

  test.each([
    ["z-ai/glm-5.2", "low", "admitted"],
    ["z-ai/glm-5.2", "medium", "GLM 5.3 supports low, high, xhigh"],
    ["z-ai/glm-5.3", "medium", "GLM 5.3 supports low, high, xhigh"],
  ] as const)("a standing %s tier at %s is judged by the model that runs it, as at the comment door (#2988)", async (model, effort, expected) => {
    // GLM 5.2 runs as GLM 5.3, which runs Low but not Medium. A tier the
    // running model lacks is refused for a new pick; it is never moved.
    const fixture = await budgetQuestionFixture();
    fixture.pool.standingExecutionContext = {
      provider: "opencode",
      model,
      requestedProvider: "opencode",
      requestedModel: model,
      reasoningEffort: effort,
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );
    const outcome = await handler
      .answer(
        new Request("http://test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
        }),
        fixture.session.id,
        fixture.question.id,
        authCtx(),
      )
      .then(
        () => "admitted",
        (error: unknown) => (error instanceof ValidationError ? error.fields.reasoning_effort : error),
      );

    expect(outcome).toBe(expected);
    if (expected === "admitted") expect(fixture.queue.jobs[0]?.reasoningEffort).toBe(effort);
    else expect(fixture.queue.jobs).toEqual([]);
  });

  describe("a pending question on a chat standing at a tier its model no longer runs (#2988)", () => {
    /**
     * The answer resumes a turn that was already admitted, so it authors no
     * route of its own (`turn-entry-route-admission.test.ts`): a tier it carried
     * would run without the team allowlist, the route decision, or the free
     * trial ever seeing it. A standing Medium on GLM 5.3 is refused, the refusal
     * names the tiers the model runs, and the new tier is picked in the composer
     * after Stop, where the chat door admits it like any other turn.
     */
    async function answer(
      fixture: Awaited<ReturnType<typeof budgetQuestionFixture>>,
      reasoningEffort?: string,
    ): Promise<"admitted" | Record<string, unknown>> {
      const handler = createAgentQuestionHandler(
        fixture.pool as unknown as PgPool,
        fixture.store as unknown as AgentSessionStore,
        fixture.runtime,
        fixture.queue,
        fixture.guard,
        allowedBillingService(),
      );
      return handler
        .answer(
          new Request("http://test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID],
              ...(reasoningEffort ? { reasoningEffort, reasoning_effort: reasoningEffort } : {}),
            }),
          }),
          fixture.session.id,
          fixture.question.id,
          authCtx(),
        )
        .then(
          () => "admitted" as const,
          (error: unknown) => {
            if (!(error instanceof ValidationError)) throw error;
            return error.toJSON();
          },
        );
    }

    async function standingAtGlmMedium(onTrial = false) {
      const fixture = await budgetQuestionFixture();
      fixture.pool.onTrial = onTrial;
      fixture.pool.standingExecutionContext = {
        provider: "opencode",
        model: "z-ai/glm-5.3",
        requestedProvider: "opencode",
        requestedModel: "z-ai/glm-5.3",
        reasoningEffort: "medium",
      };
      return fixture;
    }

    test("the refusal names the tiers the model runs and changes nothing", async () => {
      const fixture = await standingAtGlmMedium();

      expect(await answer(fixture)).toMatchObject({ reasoning_effort_choices: ["low", "high", "xhigh"] });
      expect(fixture.queue.jobs).toEqual([]);
      expect(fixture.pool.questions[0]?.status).toBe("pending");
    });

    test.each([
      "low",
      "high",
    ])("a %s tier carried on the answer is never applied: the answer authors no route", async (tier) => {
      const fixture = await standingAtGlmMedium();

      expect(await answer(fixture, tier)).toMatchObject({ reasoning_effort_choices: ["low", "high", "xhigh"] });
      expect(fixture.queue.jobs).toEqual([]);
      expect(fixture.pool.questions[0]?.status).toBe("pending");
    });

    test("on a free trial the choices stop at the ceiling", async () => {
      const fixture = await standingAtGlmMedium(true);
      expect(await answer(fixture)).toMatchObject({ reasoning_effort_choices: ["low"] });
      expect(fixture.queue.jobs).toEqual([]);
    });

    test("every tier the refusal names is one the chat door's admission accepts for that model", async () => {
      const fixture = await standingAtGlmMedium();
      const refused = await answer(fixture);
      const choices = (refused as { reasoning_effort_choices: AgentReasoningEffort[] }).reasoning_effort_choices;

      for (const tier of choices) {
        expect(() => assertRequestedEffortSupported("z-ai/glm-5.3", "opencode", tier)).not.toThrow();
      }
      expect(() => assertRequestedEffortSupported("z-ai/glm-5.3", "opencode", "medium")).toThrow(ValidationError);
    });
  });

  test("wrapping up is never refused over a tier it will not run", async () => {
    // Wrap-up starts no turn, so a stale tier is none of its business. Checking
    // it unconditionally would turn the one exit from a paused session into a
    // 400 the user cannot clear.
    const fixture = await budgetQuestionFixture();
    fixture.pool.standingExecutionContext = {
      provider: "opencode",
      model: "moonshotai/kimi-k3",
      requestedProvider: "opencode",
      requestedModel: "moonshotai/kimi-k3",
      reasoningEffort: "high",
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    const res = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_WRAP_UP_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(res.status).toBe(200);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.status).toBe("interrupted");
  });

  test("an exact attachment-CAS observer can safely win the one budget resume", async () => {
    const fixture = await budgetQuestionFixture();
    fixture.pool.forceAttachExactExisting = true;
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    const response = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(response.status).toBe(200);
    expect(fixture.queue.jobs).toHaveLength(1);
    expect(fixture.bumpedSessions).toHaveLength(1);
    expect(fixture.store.messages.filter((message) => message.message_type === "agent_answer")).toHaveLength(1);
  });

  test("authorizes competing budget resumes but admits one durable answer, allowance bump, and turn", async () => {
    const fixture = await budgetQuestionFixture();
    let quotaCalls = 0;
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return {
            allowed: true,
            used: 0,
            limit: 10,
            effectiveLimit: 10,
            creditBalance: 10,
            plan: "team",
            teamUsed: 0,
            userCap: null,
            unlimitedBudget: false,
            remainingUsd: 10,
          };
        },
      },
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "resume-budget-once" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      });

    const outcomes = await Promise.allSettled([
      handler.answer(request(), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(2);
    expect(quotaCalls).toBe(2);
    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(fixture.queue.jobs).toHaveLength(1);
    expect(fixture.store.messages.filter((message) => message.content.type === "agent_answer")).toHaveLength(1);
    expect(fixture.pool.questions[0]?.resumeEnqueuedAt).toBeInstanceOf(Date);
  });

  test("keeps concurrent live budget answers on the one in-process continuation", async () => {
    const fixture = await budgetQuestionFixture();
    const order: string[] = [];
    const waiting = fixture.runtime.answerRegistry.waitForAnswer(fixture.session.id, fixture.question.id);
    const releaseSecondRead = deferred<void>();
    let reads = 0;
    fixture.pool.onLoadQuestion = async () => {
      reads += 1;
      if (reads === 4) await releaseSecondRead.promise;
    };
    void waiting.then(() => {
      order.push("live_resolved");
      releaseSecondRead.resolve();
    });
    const bumpForQuestionResume = fixture.guard.bumpForQuestionResume;
    fixture.guard.bumpForQuestionResume = async (sessionId, questionId) => {
      const outcome = await bumpForQuestionResume?.(sessionId, questionId);
      order.push("allowance_committed");
      return outcome ?? "already_resumed";
    };
    let quotaCalls = 0;
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return allowedQuota();
        },
      },
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "live-budget-resume" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      });

    const outcomes = await Promise.allSettled([
      handler.answer(request(), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    await expect(waiting).resolves.toMatchObject({ questionId: fixture.question.id });
    expect(outcomes.filter((outcome) => outcome.status === "fulfilled")).toHaveLength(2);
    expect(quotaCalls).toBe(2);
    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(order.slice(0, 2)).toEqual(["allowance_committed", "live_resolved"]);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.status).toBe("running");
  });

  test("never lets a Wrap-up loser inherit a winning Continue resume", async () => {
    const fixture = await budgetQuestionFixture();
    const continueClaimed = deferred<void>();
    fixture.pool.onBeforeAnswerClaim = async (selectedOptionIds) => {
      if (selectedOptionIds[0] === SESSION_BUDGET_CONTINUE_OPTION_ID) {
        continueClaimed.resolve();
      } else {
        await continueClaimed.promise;
      }
    };
    let quotaCalls = 0;
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return allowedQuota();
        },
      },
    );
    const request = (optionId: string) =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": `budget-${optionId}` },
        body: JSON.stringify({ selectedOptionIds: [optionId] }),
      });

    const [continueResponse, wrapResponse] = await Promise.all([
      handler.answer(request(SESSION_BUDGET_CONTINUE_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(SESSION_BUDGET_WRAP_UP_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    expect([continueResponse.status, wrapResponse.status]).toEqual([200, 200]);
    expect(quotaCalls).toBe(1);
    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(fixture.queue.jobs).toHaveLength(1);
    expect(fixture.pool.questions[0]?.selectedOptionIds).toEqual([SESSION_BUDGET_CONTINUE_OPTION_ID]);
  });

  test("a losing Continue cannot resume a durable Wrap-up decision", async () => {
    const fixture = await budgetQuestionFixture();
    const wrapClaimed = deferred<void>();
    fixture.pool.onBeforeAnswerClaim = async (selectedOptionIds) => {
      if (selectedOptionIds[0] === SESSION_BUDGET_WRAP_UP_OPTION_ID) {
        wrapClaimed.resolve();
      } else {
        await wrapClaimed.promise;
      }
    };
    let quotaCalls = 0;
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      {
        checkQuota: async () => {
          quotaCalls += 1;
          return allowedQuota();
        },
      },
    );
    const request = (optionId: string) =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": `budget-${optionId}` },
        body: JSON.stringify({ selectedOptionIds: [optionId] }),
      });

    await Promise.all([
      handler.answer(request(SESSION_BUDGET_WRAP_UP_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(SESSION_BUDGET_CONTINUE_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    expect(quotaCalls).toBe(1);
    expect(fixture.bumpedSessions).toEqual([]);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.pool.questions[0]?.selectedOptionIds).toEqual([SESSION_BUDGET_WRAP_UP_OPTION_ID]);
  });

  test("retries an exact durable budget answer after an allowance bump fails before mutation", async () => {
    const fixture = await budgetQuestionFixture();
    const waiterAbort = new AbortController();
    const waiting = fixture.runtime.answerRegistry
      .waitForAnswer(fixture.session.id, fixture.question.id, waiterAbort.signal)
      .catch(() => null);
    let liveResolved = false;
    void waiting.then(() => {
      liveResolved = true;
    });
    let failBump = true;
    fixture.guard.bumpForQuestionResume = async (sessionId, questionId) => {
      if (failBump) throw new Error("injected atomic bump failure");
      const question = fixture.pool.questions.find((candidate) => candidate.id === questionId);
      if (!question) throw new Error("question missing");
      if (question.resumeEnqueuedAt) return "already_resumed";
      fixture.bumpedSessions.push(sessionId);
      question.resumeEnqueuedAt = new Date();
      return "bumped";
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      });

    await expect(handler.answer(request(), fixture.session.id, fixture.question.id, authCtx())).rejects.toThrow(
      "injected atomic bump failure",
    );
    await Promise.resolve();
    expect(liveResolved).toBe(false);
    expect(fixture.pool.questions[0]?.resumeEnqueuedAt).toBeNull();
    expect(fixture.bumpedSessions).toEqual([]);
    expect(fixture.queue.jobs).toEqual([]);
    failBump = false;
    const retry = await handler.answer(request(), fixture.session.id, fixture.question.id, authCtx());
    await waiting;
    expect(retry.status).toBe(200);
    expect(liveResolved).toBe(true);
    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(fixture.queue.jobs).toHaveLength(0);
    waiterAbort.abort();
  });

  test("never synthesizes a second queue delivery after an ambiguous atomic allowance claim", async () => {
    const fixture = await budgetQuestionFixture();
    let ambiguous = true;
    fixture.guard.bumpForQuestionResume = async (sessionId, questionId) => {
      const question = fixture.pool.questions.find((candidate) => candidate.id === questionId);
      if (!question) throw new Error("question missing");
      if (question.resumeEnqueuedAt) return "already_resumed";
      fixture.bumpedSessions.push(sessionId);
      question.resumeEnqueuedAt = new Date();
      if (ambiguous) {
        ambiguous = false;
        throw new Error("injected ambiguous atomic result");
      }
      return "bumped";
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "ambiguous-budget-resume" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      });

    await expect(handler.answer(request(), fixture.session.id, fixture.question.id, authCtx())).rejects.toThrow(
      "injected ambiguous atomic result",
    );
    expect(fixture.pool.questions[0]?.resumeEnqueuedAt).toBeInstanceOf(Date);
    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(fixture.queue.jobs).toEqual([]);

    const retry = await handler.answer(request(), fixture.session.id, fixture.question.id, authCtx());
    expect(retry.status).toBe(200);
    expect(fixture.bumpedSessions).toEqual([fixture.session.id]);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.status).toBe("awaiting_user");
  });

  test("repairs an answered provider-resume row only after quota and persists the durable media fact", async () => {
    const fixture = await budgetQuestionFixture();
    const stored = fixture.pool.questions[0];
    if (!stored) throw new Error("question fixture missing");
    stored.status = "answered";
    stored.selectedOptionIds = [SESSION_BUDGET_CONTINUE_OPTION_ID];
    stored.answeredMessageId = null;
    stored.answeredAt = new Date();
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    const response = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(response.status).toBe(200);
    expect(fixture.queue.jobs).toHaveLength(1);
    expect(
      fixture.store.messages.findLast((message) => message.message_type === "agent_answer")?.content,
    ).toMatchObject({
      type: "agent_answer",
      executionContext: { provider: "claude", studioMediaPolicy: { kind: "standard" } },
    });
  });

  test("denied quota leaves answered provider-resume repair without envelope or enqueue", async () => {
    const fixture = await budgetQuestionFixture();
    const stored = fixture.pool.questions[0];
    if (!stored) throw new Error("question fixture missing");
    stored.status = "answered";
    stored.selectedOptionIds = [SESSION_BUDGET_CONTINUE_OPTION_ID];
    stored.answeredMessageId = null;
    stored.answeredAt = new Date();
    const before = fixture.store.messages.length;
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      deniedBillingService(),
    );

    await expect(
      handler.answer(
        new Request("http://test", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
        }),
        fixture.session.id,
        fixture.question.id,
        authCtx(),
      ),
    ).rejects.toMatchObject({ code: "BILLING_QUOTA_EXCEEDED" });
    expect(fixture.store.messages).toHaveLength(before);
    expect(fixture.queue.jobs).toEqual([]);
  });

  for (const authorityCase of [
    "missing",
    "malformed",
    "provider_mismatch",
    "foreign_message",
    "answer_mismatch",
  ] as const) {
    test(`rejects ${authorityCase} durable answer authority without resume side effects`, async () => {
      const fixture = await budgetQuestionFixture();
      const stored = fixture.pool.questions[0];
      if (!stored) throw new Error("question fixture missing");
      const messageId = randomUUID();
      stored.status = "answered";
      stored.selectedOptionIds = [SESSION_BUDGET_CONTINUE_OPTION_ID];
      stored.answeredMessageId = messageId;
      stored.answeredAt = new Date();
      const validExecutionContext = { provider: "claude", studioMediaPolicy: { kind: "standard" } };
      const executionContext =
        authorityCase === "missing"
          ? undefined
          : authorityCase === "malformed"
            ? { provider: "claude", studioMediaPolicy: { kind: "unsupported" } }
            : authorityCase === "provider_mismatch"
              ? { provider: "cursor", studioMediaPolicy: { kind: "standard" } }
              : validExecutionContext;
      fixture.store.messages.push({
        id: messageId,
        session_id: fixture.session.id,
        seq: 2,
        role: "user",
        message_type: authorityCase === "foreign_message" ? "message" : "agent_answer",
        content:
          authorityCase === "foreign_message"
            ? { type: "message", role: "user", text: "foreign", executionContext: validExecutionContext }
            : {
                type: "agent_answer",
                questionId: fixture.question.id,
                selectedOptionIds: [
                  authorityCase === "answer_mismatch"
                    ? SESSION_BUDGET_WRAP_UP_OPTION_ID
                    : SESSION_BUDGET_CONTINUE_OPTION_ID,
                ],
                selectedOptions: [],
                freeText: null,
                text: "Continue",
                ...(executionContext ? { executionContext } : {}),
              },
        parent_id: null,
        subagent_id: null,
        created_at: new Date(),
      } as unknown as AgentEventEnvelope);
      let quotaCalls = 0;
      const handler = createAgentQuestionHandler(
        fixture.pool as unknown as PgPool,
        fixture.store as unknown as AgentSessionStore,
        fixture.runtime,
        fixture.queue,
        fixture.guard,
        {
          checkQuota: async () => {
            quotaCalls += 1;
            return allowedQuota();
          },
        },
      );

      await expect(
        handler.answer(
          new Request("http://test", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_CONTINUE_OPTION_ID] }),
          }),
          fixture.session.id,
          fixture.question.id,
          authCtx(),
        ),
      ).rejects.toThrow("missing durable Studio media authority");
      expect(quotaCalls).toBe(0);
      expect(fixture.queue.jobs).toEqual([]);
      expect(fixture.bumpedSessions).toEqual([]);
      expect(fixture.store.status).toBe("awaiting_user");
      expect(stored.resumeEnqueuedAt).toBeNull();
      expect(fixture.store.loadMessageCalls).toBe(1);
    });
  }

  test("wraps up from durable transcript facts without bumping or starting a model turn", async () => {
    const fixture = await budgetQuestionFixture();
    fixture.store.messages.unshift({
      id: randomUUID(),
      session_id: fixture.session.id,
      seq: 0,
      role: "assistant",
      message_type: "file_write",
      content: { type: "file_write", path: "index.html", size: 42, mimeType: "text/html" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      deniedBillingService(),
    );

    const res = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_WRAP_UP_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );
    const json = (await res.json()) as { resumeQueued: boolean };
    const handoff = fixture.store.messages.find(
      (message) => message.content.type === "message" && message.content.text.startsWith("Wrapped up"),
    );

    expect(json.resumeQueued).toBe(false);
    expect(fixture.bumpedSessions).toEqual([]);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.status).toBe("interrupted");
    expect(
      fixture.store.messages.find((message) => message.content.type === "agent_answer")?.content,
    ).not.toHaveProperty("executionContext");
    expect(handoff?.content).toMatchObject({
      type: "message",
      role: "assistant",
      text: expect.stringContaining("Files:\n- index.html"),
    });
    expect(JSON.stringify(handoff)).not.toMatch(/\$|usd|budget/i);
  });

  test("concurrent Wrap-up answers append one handoff and perform no provider resume", async () => {
    const fixture = await budgetQuestionFixture();
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      deniedBillingService(),
    );
    const request = () =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [SESSION_BUDGET_WRAP_UP_OPTION_ID] }),
      });

    await Promise.all([
      handler.answer(request(), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    expect(
      fixture.store.messages.filter(
        (message) => message.content.type === "message" && message.content.text.startsWith("Wrapped up"),
      ),
    ).toHaveLength(1);
    expect(fixture.bumpedSessions).toEqual([]);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.status).toBe("interrupted");
  });

  test("answers a legacy preflight card and resumes the original turn with its runtime selections", async () => {
    const fixture = await preflightQuestionFixture();
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    const res = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [BUILD_PREFLIGHT_CONFIRM_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );
    const json = (await res.json()) as { resumeQueued: boolean };

    expect(json.resumeQueued).toBe(true);
    expect(fixture.setBudgets).toEqual([BUILD_PREFLIGHT_SESSION_BUDGET_USD]);
    expect(fixture.queue.jobs).toEqual([
      {
        sessionId: fixture.session.id,
        taskId: fixture.session.task_id,
        messageId: fixture.originalPayload.messageId,
        actorUserId: "user-1",
        model: fixture.originalPayload.model,
        imageModel: fixture.originalPayload.imageModel,
        videoModel: fixture.originalPayload.videoModel,
        reasoningEffort: fixture.originalPayload.reasoningEffort,
      },
    ]);
    expect(fixture.store.status).toBe("queued");
  });

  test("a build preflight resume keeps its frozen tier instead of the chat's standing one", async () => {
    // The preflight payload IS the interrupted turn's admitted selection, tier
    // included. Letting the chat's standing tier win here would replace a
    // frozen choice with a later one — the substitution running the other way.
    const fixture = await preflightQuestionFixture();
    fixture.pool.standingExecutionContext = {
      provider: "claude",
      model: "claude-fable-5",
      requestedProvider: "claude",
      requestedModel: "claude-fable-5",
      reasoningEffort: "low",
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );

    await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [BUILD_PREFLIGHT_CONFIRM_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(fixture.originalPayload.reasoningEffort).toBe("high");
    expect(fixture.queue.jobs[0]?.reasoningEffort).toBe("high");
  });

  test("declining a build preflight does not set a budget or start a provider turn", async () => {
    const fixture = await preflightQuestionFixture();
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      deniedBillingService(),
    );

    const res = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [BUILD_PREFLIGHT_DECLINE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );
    const json = (await res.json()) as { resumeQueued: boolean };

    expect(json.resumeQueued).toBe(false);
    expect(fixture.setBudgets).toEqual([]);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.status).toBe("interrupted");
    expect(
      fixture.store.messages.find((message) => message.content.type === "agent_answer")?.content,
    ).not.toHaveProperty("executionContext");
  });

  test("a losing preflight Confirm cannot inherit a durable Decline", async () => {
    const fixture = await preflightQuestionFixture();
    const declineClaimed = deferred<void>();
    fixture.pool.onBeforeAnswerClaim = async (selectedOptionIds) => {
      if (selectedOptionIds[0] === BUILD_PREFLIGHT_DECLINE_OPTION_ID) {
        declineClaimed.resolve();
      } else {
        await declineClaimed.promise;
      }
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );
    const request = (optionId: string) =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [optionId] }),
      });

    await Promise.all([
      handler.answer(request(BUILD_PREFLIGHT_DECLINE_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(BUILD_PREFLIGHT_CONFIRM_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    expect(fixture.setBudgets).toEqual([]);
    expect(fixture.queue.jobs).toEqual([]);
  });

  test("a losing preflight Decline cannot inherit a durable Confirm", async () => {
    const fixture = await preflightQuestionFixture();
    const confirmClaimed = deferred<void>();
    fixture.pool.onBeforeAnswerClaim = async (selectedOptionIds) => {
      if (selectedOptionIds[0] === BUILD_PREFLIGHT_CONFIRM_OPTION_ID) {
        confirmClaimed.resolve();
      } else {
        await confirmClaimed.promise;
      }
    };
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      allowedBillingService(),
    );
    const request = (optionId: string) =>
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [optionId] }),
      });

    await Promise.all([
      handler.answer(request(BUILD_PREFLIGHT_CONFIRM_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
      handler.answer(request(BUILD_PREFLIGHT_DECLINE_OPTION_ID), fixture.session.id, fixture.question.id, authCtx()),
    ]);

    expect(fixture.setBudgets).toEqual([BUILD_PREFLIGHT_SESSION_BUDGET_USD]);
    expect(fixture.queue.jobs).toHaveLength(1);
  });

  test("repairs an answered no-provider decline without quota authority or enqueue", async () => {
    const fixture = await preflightQuestionFixture();
    const stored = fixture.pool.questions[0];
    if (!stored) throw new Error("question fixture missing");
    stored.status = "answered";
    stored.selectedOptionIds = [BUILD_PREFLIGHT_DECLINE_OPTION_ID];
    stored.answeredMessageId = null;
    stored.answeredAt = new Date();
    const handler = createAgentQuestionHandler(
      fixture.pool as unknown as PgPool,
      fixture.store as unknown as AgentSessionStore,
      fixture.runtime,
      fixture.queue,
      fixture.guard,
      deniedBillingService(),
    );

    const response = await handler.answer(
      new Request("http://test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ selectedOptionIds: [BUILD_PREFLIGHT_DECLINE_OPTION_ID] }),
      }),
      fixture.session.id,
      fixture.question.id,
      authCtx(),
    );

    expect(response.status).toBe(200);
    expect(fixture.queue.jobs).toEqual([]);
    expect(fixture.store.messages.at(-1)?.content).toMatchObject({ type: "agent_answer" });
    expect(fixture.store.messages.at(-1)?.content).not.toHaveProperty("executionContext");
  });
});

function allowedBillingService() {
  return {
    checkQuota: async () => allowedQuota(),
  };
}

function allowedQuota() {
  return {
    allowed: true,
    used: 0,
    limit: 10,
    effectiveLimit: 10,
    creditBalance: 10,
    plan: "team",
    teamUsed: 0,
    userCap: null,
    unlimitedBudget: false,
    remainingUsd: 10,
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

function deniedBillingService() {
  return {
    checkQuota: async () => ({
      allowed: false,
      used: 10,
      limit: 10,
      effectiveLimit: 10,
      creditBalance: 0,
      plan: "team",
      teamUsed: 10,
      userCap: null,
      unlimitedBudget: false,
      remainingUsd: 0,
      blockReason: "team_budget_exhausted" as const,
    }),
  };
}

async function preflightQuestionFixture() {
  const session = makeSession();
  const pool = new FakeRouteQuestionPool();
  const store = new FakeStore(session, pool);
  const bus = new FakeBus();
  const runtime = {
    pool: pool as unknown as PgPool,
    store: store as unknown as AgentSessionStore,
    bus: bus as unknown as ChatEventBus,
    answerRegistry: createAgentQuestionAnswerRegistry(),
    publicAppUrl: "https://studio.test",
  };
  const originalPayload = buildPreflightResumePayload({
    messageId: randomUUID(),
    model: "claude-fable-5",
    imageModel: "openai/gpt-5-image",
    videoModel: "openai/sora-2",
    reasoningEffort: "high",
  });
  const question = await createQuestion(runtime, {
    sessionId: session.id,
    taskId: session.task_id,
    ...legacyBuildPreflightQuestion(originalPayload),
  });
  const queue = new FakeQueue();
  const setBudgets: number[] = [];
  const guard: DurableSessionBudgetGuard = {
    async getState() {
      return { spentUsd: 0, budgetUsd: 10, remainingUsd: 10, paused: false };
    },
    async bump() {
      throw new Error("not used");
    },
    async setBudget(_sessionId, budgetUsd) {
      setBudgets.push(budgetUsd);
      return { spentUsd: 0, budgetUsd, remainingUsd: budgetUsd, paused: false };
    },
  };
  return { session, pool, store, bus, runtime, question, queue, guard, setBudgets, originalPayload };
}

function legacyBuildPreflightQuestion(payload: ReturnType<typeof buildPreflightResumePayload>) {
  return {
    toolUseId: `${BUILD_PREFLIGHT_QUESTION_SOURCE_PREFIX}${Buffer.from(JSON.stringify(payload)).toString("base64url")}`,
    header: "Confirm larger build",
    question: "This request is likely to require a longer agent run. Start it now?",
    options: [
      { id: BUILD_PREFLIGHT_CONFIRM_OPTION_ID, label: "Start build", description: "Begin the full requested build." },
      { id: BUILD_PREFLIGHT_DECLINE_OPTION_ID, label: "Not now", description: "Do not start the agent." },
    ],
    multiSelect: false,
    allowFreeText: false,
  };
}

async function budgetQuestionFixture() {
  const session = makeSession();
  const pool = new FakeRouteQuestionPool();
  const store = new FakeStore(session, pool);
  const bus = new FakeBus();
  const runtime = {
    pool: pool as unknown as PgPool,
    store: store as unknown as AgentSessionStore,
    bus: bus as unknown as ChatEventBus,
    answerRegistry: createAgentQuestionAnswerRegistry(),
    publicAppUrl: "https://studio.test",
  };
  const question = await createQuestion(runtime, {
    sessionId: session.id,
    taskId: session.task_id,
    ...buildBudgetDecisionQuestion({ completed: [], pending: [], files: [] }),
  });
  const queue = new FakeQueue();
  const bumpedSessions: string[] = [];
  const guard: DurableSessionBudgetGuard = {
    async getState() {
      return { spentUsd: 10, budgetUsd: 10, remainingUsd: 0, paused: true };
    },
    async bump(sessionId) {
      bumpedSessions.push(sessionId);
      return { spentUsd: 10, budgetUsd: 20, remainingUsd: 10, paused: false };
    },
    async bumpForQuestionResume(sessionId, questionId) {
      const stored = pool.questions.find((candidate) => candidate.id === questionId);
      if (!stored) throw new Error("question fixture missing");
      if (stored.resumeEnqueuedAt) return "already_resumed";
      bumpedSessions.push(sessionId);
      stored.resumeEnqueuedAt = new Date();
      return "bumped";
    },
  };
  return { session, pool, store, bus, runtime, question, queue, guard, bumpedSessions };
}

function authCtx(): AuthContext {
  return {
    userId: "user-1",
    email: "user@example.test",
    name: "User",
    userRole: "user",
    sessionToken: "token",
    teamId: TEAM_ID,
    teamName: "Team",
    teamRole: "member",
  };
}

function makeSession(): AgentSession {
  return {
    id: randomUUID(),
    task_id: randomUUID(),
    provider: "claude",
    provider_session_id: null,
    provider_options: {},
    cwd_path: "/tmp/somic-question-route",
    status: "awaiting_user",
    created_at: new Date(),
    updated_at: new Date(),
    last_message_at: null,
    failure_count: 0,
    turn_count: 0,
    codex_usage_cumulative: null,
  };
}

class FakeQueue implements AgentMessageQueue {
  jobs: Parameters<AgentMessageQueue["enqueueAgentTurn"]>[0][] = [];
  async enqueueAgentTurn(input: Parameters<AgentMessageQueue["enqueueAgentTurn"]>[0]): Promise<void> {
    if (this.jobs.some((candidate) => candidate.messageId === input.messageId)) return;
    this.jobs.push(input);
  }
  async findAcceptedAgentTurn(input: { taskId: string; messageId: string }) {
    const job = this.jobs.find(
      (candidate) => candidate.taskId === input.taskId && candidate.messageId === input.messageId,
    );
    return job ? { sessionId: job.sessionId, messageId: job.messageId, queued: true as const } : null;
  }
}

class FakeStore implements Partial<AgentSessionStore> {
  messages: AgentEventEnvelope[] = [];
  status = "awaiting_user";
  loadMessageCalls = 0;
  constructor(
    private readonly session: AgentSession,
    pool?: FakeRouteQuestionPool,
  ) {
    if (pool) pool.handoffStore = this;
  }
  async getById(id: string): Promise<AgentSession | null> {
    return id === this.session.id ? { ...this.session, status: this.status as AgentSession["status"] } : null;
  }
  async setStatus(_id: string, status: string): Promise<void> {
    this.status = status;
  }
  async appendMessage(envelope: AgentEventEnvelope): Promise<void> {
    this.messages.push(envelope);
  }
  async appendMessageIfAbsent(envelope: AgentEventEnvelope): Promise<"inserted" | "exact_existing" | "conflict"> {
    const existing = this.messages.find((message) => message.id === envelope.id || message.seq === envelope.seq);
    if (existing) return existing.id === envelope.id ? "exact_existing" : "conflict";
    this.messages.push(envelope);
    return "inserted";
  }
  async latestSeq(): Promise<number> {
    return this.messages.reduce((max, event) => Math.max(max, event.seq), 0);
  }
  async loadMessages(): Promise<AgentEventEnvelope[]> {
    return [...this.messages];
  }
  async loadMessage(sessionId: string, messageId: string): Promise<AgentEventEnvelope | null> {
    this.loadMessageCalls += 1;
    return this.messages.find((message) => message.session_id === sessionId && message.id === messageId) ?? null;
  }
}

class FakeBus implements Partial<ChatEventBus> {
  published: AgentEventEnvelope[] = [];
  publish(envelope: AgentEventEnvelope): void {
    this.published.push(envelope);
  }
}

class FakeRouteQuestionPool {
  questions: PendingAgentQuestion[] = [];
  staleQuestionIds = new Set<string>();
  handoffStore: FakeStore | null = null;
  forceAttachExactExisting = false;
  onBeforeAnswerClaim: ((selectedOptionIds: string[]) => Promise<void>) | null = null;
  onLoadQuestion: (() => Promise<void>) | null = null;
  /** The execution context on the chat's last user message, or none at all. */
  standingExecutionContext: Record<string, unknown> | null = null;
  /** Whether the answering person is on a running free trial. */
  onTrial = false;
  async query<T>(sql: string, params: unknown[]): Promise<{ rows: T[]; rowCount: number }> {
    if (sql.includes("WITH locked_task AS MATERIALIZED")) {
      if (sql.includes("queued_session AS")) {
        if (this.handoffStore && ["awaiting_user", "interrupted", "error", "idle"].includes(this.handoffStore.status)) {
          const seq = (this.handoffStore.messages.at(-1)?.seq ?? 0) + 1;
          this.handoffStore.status = "queued";
          this.handoffStore.messages.push({
            id: params[2] as string,
            session_id: this.handoffStore.messages.at(-1)?.session_id ?? "session-1",
            seq,
            role: "system",
            message_type: "lifecycle",
            content: JSON.parse(params[3] as string),
            parent_id: null,
            subagent_id: null,
            created_at: params[4] as Date,
          });
          return rows([{ session_exists: true, queued_seq: seq }] as T[]);
        }
        return rows([{ session_exists: true, queued_seq: null }] as T[]);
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
    if (sql.includes("FROM agent_messages") && !sql.includes("UPDATE pending_agent_questions")) {
      return this.standingExecutionContext === null
        ? rows([])
        : rows([{ content: { executionContext: this.standingExecutionContext } }] as T[]);
    }
    if (sql.includes("user_agent_trials")) return rows([{ on_trial: this.onTrial }] as T[]);
    if (sql.includes("JOIN tasks")) return rows([{ created_by: "user-1", team_id: TEAM_ID }] as T[]);
    if (sql.includes("SELECT team_id FROM tasks")) return rows([{ team_id: TEAM_ID }] as T[]);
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
        createdAt: new Date(),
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
    if (sql.includes("SET resume_enqueued_at")) {
      const q = this.questions.find((item) => item.id === params[0]);
      if (!q || q.resumeEnqueuedAt) return rows([]);
      q.resumeEnqueuedAt = new Date();
      return rows([{ id: q.id }] as T[]);
    }
    if (sql.includes("SET status = 'answered'")) {
      await this.onBeforeAnswerClaim?.(params[2] as string[]);
      const q = this.questions.find(
        (item) => item.id === params[0] && item.sessionId === params[1] && item.status === "pending",
      );
      if (q && this.staleQuestionIds.has(q.id) && sql.includes("later_turn.seq > asked.seq")) return rows([]);
      if (!q) return rows([]);
      q.status = "answered";
      q.selectedOptionIds = params[2] as string[];
      q.freeText = (params[3] as string | null) ?? null;
      q.answeredMessageId = null;
      q.answeredAt = new Date();
      return rows([toDbRow(q)] as T[]);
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
      if (this.forceAttachExactExisting) {
        this.forceAttachExactExisting = false;
        return rows([]);
      }
      return rows([{ id: q.id }] as T[]);
    }
    if (sql.includes("SET answered_message_id")) {
      const q = this.questions.find((item) => item.id === params[0]);
      if (q) q.answeredMessageId = params[1] as string;
      return rows([]);
    }
    if (sql.includes("FROM pending_agent_questions")) {
      if (params.length === 1) {
        return rows(
          this.questions
            .filter((item) => item.sessionId === params[0] && item.status === "pending")
            .map(toDbRow) as T[],
        );
      }
      await this.onLoadQuestion?.();
      return rows(
        this.questions.filter((item) => item.id === params[0] && item.sessionId === params[1]).map(toDbRow) as T[],
      );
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
