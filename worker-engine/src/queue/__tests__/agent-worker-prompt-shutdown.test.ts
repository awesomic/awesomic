import { describe, expect, test } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { REDACTED_KEYCHAIN_VALUE } from "@/shared/turn-secret-mask.ts";
import type { AgentProvider } from "../../agent/providers/provider.ts";
import type { AgentSession, AgentSessionStore } from "../../agent/session.ts";
import type { AgentEventEnvelope } from "../../shared/types/events.ts";
import { resolveWorkerShutdownTimings } from "../../shared/worker-shutdown-timings.ts";
import {
  AGENT_PROMPT_RESOLUTION_EMPTY_EVENT,
  EMPTY_RESOLVED_PROMPT_ERROR,
  requireResolvedAgentPrompt,
} from "../agent-turn-prompt.ts";
import { isTerminalLifecycleEnvelope } from "../agent-worker.ts";
import type { QueueManager } from "../queue-manager.ts";
import {
  assistantText,
  deferred,
  initMsg,
  installAgentWorkerEnvBaseline,
  interruptibleQuery,
  mockQuery,
  resultSuccess,
  transcriptMessageEnvelope,
} from "./agent-worker-test-fixtures.ts";
import {
  createAgentWorker,
  DEFERRED_TEST_DRAIN_TIMEOUT_MS,
  emptyWorkspaceSync,
  fakeBus,
  fakeQueue,
  fakeStore,
  installAgentWorkerTestHooks,
  MESSAGE_ID,
  payloadJob,
  SESSION_ID,
  sleep,
  TASK_ID,
  waitFor,
} from "./agent-worker-test-kit.ts";

installAgentWorkerTestHooks();
installAgentWorkerEnvBaseline();

describe("createAgentWorker", () => {
  test("a custom MCP header value the runtime config masks never reaches the saved transcript", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const bearer = "mcp-user-bearer-0123-secret";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "start",
      // What `resolveTaskRuntimeAgentToolState` returns for an OAuth custom app: the bearer to hide.
      resolveRuntimeConfig: async () => ({ provider: "claude", allowedTools: [], maskValues: [bearer] }),
      queryFn: mockQuery([initMsg(), assistantText(`the token is ${bearer}, keep it`), resultSuccess()]),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => s.statusHistory.at(-1) === "idle", 2000);
    await worker.stop();

    const saved = JSON.stringify(s.messages);
    expect(saved).not.toContain(bearer);
    expect(saved).toContain(REDACTED_KEYCHAIN_VALUE);
  });

  test("persists Instant Read before the real turn seeds its transcript sequence", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    s.messages.push(transcriptMessageEnvelope(1, "user", "Build onboarding"), {
      id: "queued-2",
      session_id: SESSION_ID,
      seq: 2,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "queued" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    const order: string[] = [];
    let providerPrompt = "";
    let instantReadProvider: AgentSession["provider"] | undefined;
    const store = {
      ...s.store,
      async latestSeq() {
        order.push("latest-seq");
        return s.messages.reduce((highest, message) => Math.max(highest, message.seq), 0);
      },
    } satisfies AgentSessionStore;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store,
      bus: b.bus,
      resolvePrompt: async () => "Build onboarding",
      instantRead: async (input) => {
        order.push("instant-read");
        instantReadProvider = input.provider;
        const note: AgentEventEnvelope = {
          id: "boot-note-3",
          session_id: input.sessionId,
          seq: 3,
          role: "system",
          message_type: "boot_note",
          content: { kind: "instant_read", text: "A focused onboarding flow.", turn_id: input.turnId },
          parent_id: null,
          subagent_id: null,
          created_at: new Date(),
        };
        s.messages.push(note);
        b.bus.publish(note);
        return note;
      },
      queryFn: ({ prompt }) => {
        providerPrompt = typeof prompt === "string" ? prompt : "";
        return mockQuery([initMsg(), assistantText("Done"), resultSuccess()])({ prompt } as never);
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        instantReadCandidate: true,
      }),
    );
    worker.start();
    await waitFor(() => s.statusHistory.at(-1) === "idle", 2000);
    await worker.stop();

    expect(order.slice(0, 2)).toEqual(["instant-read", "latest-seq"]);
    expect(instantReadProvider).toBe("claude");
    const sequences = s.messages.map((message) => message.seq);
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(s.messages.some((message) => message.seq > 3 && message.message_type !== "boot_note")).toBe(true);
    expect(providerPrompt).toContain("Conversation so far, in chronological order:");
    expect(providerPrompt).toContain('"role":"user","text":"Build onboarding"');
    expect(providerPrompt).toContain('"role":"assistant","text":"A focused onboarding flow."');
    expect(providerPrompt).toContain("Next assistant step:");
    expect(providerPrompt.indexOf('"role":"user"')).toBeLessThan(providerPrompt.indexOf('"role":"assistant"'));
  });

  test("a slow Instant Read holds nothing: the provider starts first and the note keeps the slot above its reply", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    s.messages.push(transcriptMessageEnvelope(1, "user", "Build onboarding"), {
      id: "queued-2",
      session_id: SESSION_ID,
      seq: 2,
      role: "system",
      message_type: "lifecycle",
      content: { type: "lifecycle", status: "queued" },
      parent_id: null,
      subagent_id: null,
      created_at: new Date(),
    });
    let providerPrompt = "";
    let releaseNote: () => void = () => {};
    const noteWritten = new Promise<void>((resolve) => {
      releaseNote = resolve;
    });
    let notePersisted: Promise<AgentEventEnvelope | null> = Promise.resolve(null);
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Build onboarding",
      instantRead: (input) => {
        notePersisted = (async () => {
          await noteWritten;
          const slot = (await input.persistSlot?.()) ?? { kind: "next" as const };
          if (slot.kind !== "reserved") return null;
          const note: AgentEventEnvelope = {
            id: "boot-note-late",
            session_id: input.sessionId,
            seq: slot.seq,
            role: "system",
            message_type: "boot_note",
            content: { kind: "instant_read", text: "A focused onboarding flow.", turn_id: input.turnId },
            parent_id: null,
            subagent_id: null,
            created_at: new Date(),
          };
          s.messages.push(note);
          return note;
        })();
        return notePersisted;
      },
      queryFn: ({ prompt }) => {
        providerPrompt = typeof prompt === "string" ? prompt : "";
        // The note is still being written when the provider starts.
        releaseNote();
        return mockQuery([initMsg(), assistantText("Done"), resultSuccess()])({ prompt } as never);
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID, instantReadCandidate: true }),
    );
    worker.start();
    await waitFor(() => s.statusHistory.at(-1) === "idle", 2000);
    await worker.stop();
    const note = await notePersisted;

    expect(providerPrompt).toContain("has already shown the user a short acknowledgement");
    expect(providerPrompt).toContain("Do not greet the user");
    expect(providerPrompt).not.toContain('"role":"assistant"');
    expect(note?.seq).toBe(3);
    const sequences = s.messages.map((message) => message.seq);
    expect(new Set(sequences).size).toBe(sequences.length);
    const reply = s.messages.find((message) => message.message_type === "message" && message.role === "assistant");
    expect(reply?.seq).toBeGreaterThan(3);
  });

  test("continues the warm turn when Instant Read times out or errors", async () => {
    for (const failure of ["Instant Read timed out after 2500ms", "provider quota"]) {
      const s = fakeStore();
      const b = fakeBus();
      const q = fakeQueue();
      let instantReadAttempts = 0;
      const worker = createAgentWorker({
        queue: q.manager as unknown as QueueManager,
        store: s.store,
        bus: b.bus,
        resolvePrompt: async () => "Build onboarding",
        instantRead: async () => {
          instantReadAttempts += 1;
          throw new Error(failure);
        },
        queryFn: mockQuery([initMsg(), assistantText("Turn continued"), resultSuccess()]),
        pollMs: 5,
      });

      q.manager.enqueue(
        payloadJob({
          sessionId: SESSION_ID,
          taskId: TASK_ID,
          messageId: MESSAGE_ID,
          instantReadCandidate: true,
        }),
      );
      worker.start();
      await waitFor(() => worker.processed >= 1, 2000);
      await worker.stop();

      expect(q.acked).toHaveLength(1);
      expect(instantReadAttempts).toBe(1);
      expect(
        s.messages.some(
          (message) =>
            message.message_type === "message" &&
            message.content.type === "message" &&
            message.content.text === "Turn continued",
        ),
      ).toBe(true);
    }
  });

  test("does not run Instant Read for a non-candidate turn", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let instantReadAttempts = 0;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Continue",
      instantRead: async () => {
        instantReadAttempts += 1;
        return null;
      },
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(instantReadAttempts).toBe(0);
    expect(q.acked).toHaveLength(1);
  });

  test("does not run native Instant Read for an explicit Cursor turn", async () => {
    const s = fakeStore("cursor");
    const b = fakeBus();
    const q = fakeQueue();
    let instantReadAttempts = 0;
    const provider: AgentProvider = {
      id: "cursor",
      run() {
        async function* events() {
          yield { type: "session.started" as const, provider: "cursor" as const, providerSessionId: "cursor-thread" };
          yield { type: "message" as const, role: "assistant" as const, text: "Done" };
          yield { type: "session.completed" as const, model: "cursor/composer-2.5" };
        }
        return { events: events(), async interrupt() {} };
      },
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "Build onboarding",
      instantRead: async () => {
        instantReadAttempts += 1;
        return null;
      },
      providerRegistry: { select: () => provider },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        instantReadCandidate: true,
      }),
    );
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(instantReadAttempts).toBe(0);
    expect(q.acked).toHaveLength(1);
  });

  test("fails loudly and retries before Instant Read or provider execution when prompt resolution is empty", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let instantReadAttempts = 0;
    let providerRuns = 0;
    const recordedFailures: Array<{ attempt: number; failureClass: string }> = [];
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => " \n ",
      instantRead: async () => {
        instantReadAttempts += 1;
        return null;
      },
      providerRegistry: {
        select: () => {
          providerRuns += 1;
          throw new Error("provider must not run");
        },
      },
      turnFailureStore: {
        async recordFailure(_sessionId, _messageId, attempt, failureClass) {
          recordedFailures.push({ attempt, failureClass });
          return true;
        },
        async loadEvidence() {
          return {
            triggerMessageExists: true,
            hasFailureMarker: true,
            failedAttemptIndex: 1,
            failureClass: "prompt_resolution_empty",
            hasTranscriptSideEffects: false,
            hasTokenUsage: false,
          };
        },
      },
      pollMs: 5,
    });

    q.manager.enqueue(
      payloadJob({
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
        instantReadCandidate: true,
      }),
    );
    worker.start();
    await waitFor(() => q.nacked.length >= 1, 2000);
    await worker.stop();

    expect(AGENT_PROMPT_RESOLUTION_EMPTY_EVENT).toBe("agent_prompt_resolution_empty");
    expect(EMPTY_RESOLVED_PROMPT_ERROR).toBe("Agent turn prompt resolved empty");
    expect(instantReadAttempts).toBe(0);
    expect(providerRuns).toBe(0);
    expect(q.acked).toHaveLength(0);
    expect(q.nackDelays).toEqual([5_000]);
    expect(recordedFailures).toEqual([{ attempt: 1, failureClass: "prompt_resolution_empty" }]);
    expect(s.statusHistory).toEqual(["running", "queued"]);
  });

  test("acks a redelivery of an already-settled failed session without running the provider", async () => {
    // The gap the evidence-based guards cannot see. A turn that failed BEFORE
    // the provider ran — pre-provider abort, route refusal, cold-seed cap —
    // commits `agent_sessions.status = 'error'` through the terminal bundle and
    // writes NEITHER a settlement marker (that needs `markTurnSettlementPending`,
    // reached only after provider execution) NOR a `TurnFailureStore` marker
    // (written by provider-retry admission). If the ack is then lost and the job
    // comes back with attempts still under the budget, nothing upstream
    // short-circuits it: the worker would re-enter provider setup on a session
    // the database already settled, spending a real model turn every time.
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let providerRuns = 0;
    let promptResolutions = 0;
    s.session.status = "error";

    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        promptResolutions += 1;
        return "should not be resolved";
      },
      providerRegistry: {
        select: () => {
          providerRuns += 1;
          throw new Error("provider must not run for an already-settled failed session");
        },
      },
      // Neither marker exists: this is exactly the early-failure shape.
      turnFailureStore: {
        async recordFailure() {
          throw new Error("no new marker may be written on this path");
        },
        async loadEvidence() {
          return {
            triggerMessageExists: true,
            hasFailureMarker: false,
            failedAttemptIndex: 0,
            failureClass: null,
            hasTranscriptSideEffects: false,
            hasTokenUsage: false,
          };
        },
      },
      pollMs: 5,
    });

    q.manager.enqueue({
      ...payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }),
      attempts: 1,
    });
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(providerRuns).toBe(0);
    expect(promptResolutions).toBe(0);
    // Acked, not NACKed: the work is done, the delivery just lost its receipt.
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
  });

  test("rejects a delayed durable retry after a newer user message without executing the provider", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let promptResolutions = 0;
    let providerRuns = 0;
    s.session.status = "queued";
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        promptResolutions += 1;
        return "stale retry";
      },
      providerRegistry: {
        select: () => {
          providerRuns += 1;
          throw new Error("provider must not run");
        },
      },
      turnFailureStore: {
        async recordFailure() {
          throw new Error("delayed admission must not write a new marker");
        },
        async loadEvidence() {
          return {
            triggerMessageExists: false,
            hasFailureMarker: true,
            failedAttemptIndex: 1,
            failureClass: "prompt_resolution_empty",
            hasTranscriptSideEffects: false,
            hasTokenUsage: false,
          };
        },
      },
      pollMs: 5,
    });

    q.manager.enqueue({
      ...payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }),
      attempts: 1,
    });
    worker.start();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(promptResolutions).toBe(0);
    expect(providerRuns).toBe(0);
    expect(q.acked).toHaveLength(1);
    expect(q.nacked).toHaveLength(0);
    expect(s.statusHistory).toContain("error");
    expect(s.messages.some((message) => message.content.type === "error")).toBe(true);
  });

  test("preserves the supported attachment-only prompt context", () => {
    expect(
      requireResolvedAgentPrompt({
        prompt: "   ",
        attachmentCount: 1,
        sessionId: SESSION_ID,
        taskId: TASK_ID,
        messageId: MESSAGE_ID,
      }),
    ).toBe("   ");
  });

  test("resolves independent prompt, attachment, and video inputs concurrently", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const release = deferred<void>();
    const started = new Set<string>();
    const markStarted = async (name: string) => {
      started.add(name);
      await release.promise;
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        await markStarted("prompt");
        return "parallel inputs";
      },
      resolvePromptAttachments: async () => {
        await markStarted("attachments");
        return [];
      },
      resolvePromptVideoContext: async () => {
        await markStarted("video");
        return null;
      },
      resolveRuntimeConfig: async () => ({
        provider: "claude",
        allowedTools: [],
      }),
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => started.size === 3, 1000);
      expect([...started].sort()).toEqual(["attachments", "prompt", "video"]);
      release.resolve();
      await waitFor(() => worker.processed >= 1, 2000);
    } finally {
      release.resolve();
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }
  });

  test("preserves prompt-first failure precedence while starting attachment resolution concurrently", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const releasePrompt = deferred<void>();
    const started = new Set<string>();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => {
        started.add("prompt");
        await releasePrompt.promise;
        throw new Error("prompt failed later");
      },
      resolvePromptAttachments: async () => {
        started.add("attachments");
        throw new Error("attachments failed first");
      },
      queryFn: mockQuery([initMsg(), resultSuccess()]),
      pollMs: 5,
    });

    q.manager.enqueue(payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID }));
    worker.start();
    try {
      await waitFor(() => started.size === 2, 3000);
      expect([...started].sort()).toEqual(["attachments", "prompt"]);
      expect(q.nacked).toHaveLength(0);
      releasePrompt.resolve();
      await waitFor(() => q.nacked.length >= 1, 2000);
      expect(s.statusHistory).toEqual(["running", "queued"]);
      expect(s.messages.some((message) => message.message_type === "error")).toBe(false);
    } finally {
      releasePrompt.resolve();
      await worker.stop({ drainTimeoutMs: DEFERRED_TEST_DRAIN_TIMEOUT_MS });
    }
  });

  test("uses blocking dequeue and aborts an idle wait during stop", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    let plainDequeues = 0;
    let blockingDequeues = 0;
    let waitAborted = false;
    q.manager.dequeue = async () => {
      plainDequeues++;
      return null;
    };
    q.manager.dequeueBlocking = async ({ signal } = {}) => {
      blockingDequeues++;
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) return resolve();
        signal.addEventListener(
          "abort",
          () => {
            waitAborted = true;
            resolve();
          },
          { once: true },
        );
      });
      return null;
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "unused",
      queryFn: mockQuery([]),
    });

    worker.start();
    await waitFor(() => blockingDequeues > 0, 1000);
    await worker.stop({ drainTimeoutMs: 1000 });

    expect(plainDequeues).toBe(0);
    expect(waitAborted).toBe(true);
  });

  test("a shutdown grace lets the in-flight turn finish instead of aborting it, and claims nothing new", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const replyGate = deferred<void>();
    let started = false;
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "write the hero copy",
      queryFn: () => {
        started = true;
        async function* gen(): AsyncIterable<SDKMessage> {
          yield initMsg();
          await replyGate.promise;
          yield assistantText("Here is the hero copy");
          yield resultSuccess();
        }
        return gen() as AsyncIterable<SDKMessage> & { interrupt?: () => Promise<void> };
      },
      pollMs: 5,
    });

    const inFlightJob = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    q.manager.enqueue(inFlightJob);
    worker.start();
    await waitFor(() => started, 1000);

    // The production default grace: the turn finishes well inside it.
    const grace = worker.finishInFlightTurns(resolveWorkerShutdownTimings(undefined).turnFinishGraceMs);
    expect(worker.inFlightTurns).toBe(1);
    // A message sent during the grace must wait for the next worker.
    const laterJob = payloadJob({
      sessionId: SESSION_ID,
      taskId: TASK_ID,
      messageId: "00000000-0000-4000-8000-0000000000dd",
    });
    q.manager.enqueue(laterJob);
    await sleep(30);
    replyGate.resolve();
    expect(await grace).toBe("done");
    expect(worker.inFlightTurns).toBe(0);
    await worker.stop({ drainTimeoutMs: 1000 });

    // Never aborted: no `interrupted`, and so no save cut short by the shutdown abort.
    expect(s.statusHistory).toEqual(["running", "idle"]);
    expect(
      s.messages.some(
        (message) => message.content.type === "message" && message.content.text === "Here is the hero copy",
      ),
    ).toBe(true);
    expect(q.acked).toEqual([inFlightJob.id]);
    expect(q.jobs.map((job) => job.id)).toEqual([laterJob.id]);
    expect(worker.processed).toBe(1);
  });

  test("the shutdown grace returns at once when no turn is running", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "unused",
      queryFn: mockQuery([]),
      pollMs: 5,
    });

    worker.start();
    await sleep(20);
    expect(worker.inFlightTurns).toBe(0);
    // An idle worker must not hold a deploy for the whole (10-minute) default grace.
    const startedAt = Date.now();
    expect(await worker.finishInFlightTurns(resolveWorkerShutdownTimings(undefined).turnFinishGraceMs)).toBe("done");
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await worker.stop({ drainTimeoutMs: 1000 });
    expect(s.statusHistory).toEqual([]);
  });

  test("a job claimed while shutdown begins is handed back for the next worker, not run", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const claimedJob = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    let queryCalls = 0;
    const shutdown: { grace?: Promise<"done" | "timeout"> } = {};
    const claim = q.manager.dequeue.bind(q.manager);
    const worker = createAgentWorker({
      queue: {
        ...q.manager,
        // SIGTERM lands while this consumer is inside the claim.
        dequeue: async () => {
          const job = await claim();
          if (job) shutdown.grace = worker.finishInFlightTurns(1000);
          return job;
        },
      } as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "must wait for the next worker",
      queryFn: (...args) => {
        queryCalls += 1;
        return mockQuery([initMsg(), resultSuccess()])(...args);
      },
      pollMs: 5,
      concurrency: 1,
    });

    q.manager.enqueue(claimedJob);
    worker.start();
    await waitFor(() => shutdown.grace !== undefined, 1000);
    expect(await shutdown.grace).toBe("done");
    await worker.stop({ drainTimeoutMs: 1000 });

    expect(queryCalls).toBe(0);
    expect(s.statusHistory).toEqual([]);
    expect(q.deferred).toEqual([claimedJob.id]);
    expect(q.acked).toEqual([]);
    expect(q.jobs.map((job) => job.id)).toEqual([claimedJob.id]);
  });

  test("a turn that outlives the shutdown grace is aborted by stop and settles interrupted", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const liveQuery = interruptibleQuery();
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "keep working",
      queryFn: liveQuery.queryFn,
      pollMs: 5,
    });

    const inFlightJob = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    q.manager.enqueue(inFlightJob);
    worker.start();
    await waitFor(() => liveQuery.started, 1000);

    expect(await worker.finishInFlightTurns(20)).toBe("timeout");
    // The grace never aborts on its own.
    expect(liveQuery.interrupted).toBe(false);
    await worker.stop({ drainTimeoutMs: 2000 });

    expect(liveQuery.interrupted).toBe(true);
    expect(s.statusHistory).toEqual(["running", "interrupted"]);
    expect(q.acked).toEqual([inFlightJob.id]);
  });

  test("keeps the turn running through Studio finalization, then persists one terminal lifecycle before publishing it", async () => {
    const s = fakeStore();
    const b = fakeBus();
    const q = fakeQueue();
    const order: string[] = [];
    const finalizationStarted = deferred<void>();
    const releaseFinalization = deferred<void>();
    const originalAppend = s.store.appendTerminalMessages;
    s.store.appendTerminalMessages = async (turnId, messages) => {
      const persisted = await originalAppend(turnId, messages);
      if (persisted.some((result) => isTerminalLifecycleEnvelope(result.envelope))) order.push("terminal-persist");
      return persisted;
    };
    const originalPublish = b.bus.publish.bind(b.bus);
    b.bus.publish = (env) => {
      if (isTerminalLifecycleEnvelope(env)) order.push("terminal-publish");
      originalPublish(env);
    };
    const worker = createAgentWorker({
      queue: q.manager as unknown as QueueManager,
      store: s.store,
      bus: b.bus,
      resolvePrompt: async () => "hello",
      queryFn: mockQuery([initMsg("sdk-TIMING"), assistantText("hi"), resultSuccess("sdk-TIMING")]),
      onSuccessfulTurn: async () => {
        order.push("finalization-start");
        finalizationStarted.resolve();
        await releaseFinalization.promise;
        order.push("finalization-end");
        return { workspaceSync: emptyWorkspaceSync() };
      },
      pollMs: 5,
    });
    const job = payloadJob({ sessionId: SESSION_ID, taskId: TASK_ID, messageId: MESSAGE_ID });
    job.created_at = new Date(Date.now() - 25);

    q.manager.enqueue(job);
    worker.start();
    await finalizationStarted.promise;
    expect(s.statusHistory.at(-1)).toBe("running");
    expect(b.published.filter(isTerminalLifecycleEnvelope)).toHaveLength(0);
    releaseFinalization.resolve();
    await waitFor(() => worker.processed >= 1, 2000);
    await worker.stop();

    expect(order).toEqual(["finalization-start", "finalization-end", "terminal-persist", "terminal-publish"]);
    const terminal = s.messages.find(isTerminalLifecycleEnvelope);
    expect(terminal?.content).toMatchObject({
      status: "idle",
      usage: {
        model: "claude-opus-4-7",
        inputTokens: 120,
        outputTokens: 40,
      },
      timing: {
        queue_wait_ms: expect.any(Number),
        cli_spawn_to_first_event_ms: expect.any(Number),
        first_assistant_ms: expect.any(Number),
        sync_ms: expect.any(Number),
      },
    });
    expect(b.published.filter(isTerminalLifecycleEnvelope)).toHaveLength(1);
  });
});
