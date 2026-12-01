import { describe, expect, test } from "bun:test";
import type { RunAgentTurnInput, RunAgentTurnResult } from "@/agent/loop.ts";
import { DetachedLogStreamError, transportStatusSuffix } from "@/agent/providers/provider-output.ts";
import {
  PROVIDER_CAPACITY_PUBLIC_MESSAGE,
  PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE,
  sanitizeTaskConversationError,
} from "@/agent/public-agent-envelope.ts";
import type { TurnTouchedFile } from "@/agent/turn-touched-files.ts";
import type { AgentEventEnvelope, AgentTurnFailureCause } from "@/shared/types/events.ts";
import { executeAgentTurn } from "../agent-turn-execution.ts";
import { PROVIDER_CONTINUATION_PROMPT, PROVIDER_DROP_MAX_CONTINUATIONS } from "../provider-drop-continuation.ts";

const sessionId = "20000000-0000-4000-8000-000000000002";
const DROP_MESSAGE = "Sandbox stream was closed before the detached command could be recovered.";

function envelope(overrides: Partial<AgentEventEnvelope> = {}): AgentEventEnvelope {
  return {
    id: crypto.randomUUID(),
    session_id: sessionId,
    seq: 1,
    role: "assistant",
    message_type: "message",
    content: { type: "message", role: "assistant", text: "hello" },
    parent_id: null,
    subagent_id: null,
    created_at: new Date("2026-10-08T05:00:00Z"),
    ...overrides,
  };
}

/** What runAgentTurn persists when the provider run drops mid-turn. */
function dropError(cause: AgentTurnFailureCause = "sandbox_stream_closed", message = DROP_MESSAGE): AgentEventEnvelope {
  return envelope({
    role: "system",
    message_type: "error",
    content: { type: "error", message, recoverable: true, cause_code: cause },
  });
}

function turn(
  events: AgentEventEnvelope[],
  outcome: { error?: Error | null; providerSessionId?: string | null; touchedFiles?: TurnTouchedFile[] } = {},
): RunAgentTurnResult {
  async function* stream() {
    for (const event of events) yield event;
  }
  return {
    events: stream(),
    done: Promise.resolve({
      providerSessionId: outcome.providerSessionId === undefined ? "claude-session-1" : outcome.providerSessionId,
      sdkSessionId: null,
      error: outcome.error ?? null,
      usage: null,
      budgetPaused: false,
      settlement: { productOutcome: outcome.error ? "failed" : "completed" } as never,
      touchedFiles: outcome.touchedFiles ?? [],
      turnContextTokens: null,
    }),
  };
}

/** Some real work, then the loop's mirrored drop error, exactly as production saw it. */
const dropped = () =>
  turn([envelope({ seq: 2, content: { type: "message", role: "assistant", text: "working" } }), dropError()], {
    error: new DetachedLogStreamError(new Error("Detached log iterator ended before command exit")),
  });
const finished = () => turn([envelope({ seq: 3, content: { type: "message", role: "assistant", text: "done" } })]);

function harness(
  runs: Array<() => RunAgentTurnResult>,
  overrides: Partial<Parameters<typeof executeAgentTurn>[0]> = {},
) {
  const persisted: AgentEventEnvelope[] = [];
  const published: AgentEventEnvelope[] = [];
  const builds: Array<{ sdkSessionId: string | null; recovery: string | undefined }> = [];
  const startSeqs: number[] = [];
  const sleeps: number[] = [];
  const kills: number[] = [];
  let call = 0;
  return {
    persisted,
    published,
    builds,
    startSeqs,
    sleeps,
    kills,
    runs: () => call,
    input: {
      sessionId,
      provider: "claude",
      initialSdkSessionId: null,
      staleProviderSessionId: null,
      buildTurnInput: (sdkSessionId: string | null, startSeq: number, recovery?: { kind: string }) => {
        builds.push({ sdkSessionId, recovery: recovery?.kind });
        startSeqs.push(startSeq);
        return {} as RunAgentTurnInput;
      },
      store: {
        latestSeq: async () => persisted.reduce((max, env) => Math.max(max, env.seq), 0),
        appendMessage: async (value: AgentEventEnvelope) => {
          persisted.push(value);
        },
        updateProviderSessionId: async () => undefined,
        loadMessages: async () => persisted,
      },
      bus: { publish: (value: AgentEventEnvelope) => published.push(value) },
      providerAuthSelection: null,
      log: { warn: () => undefined },
      observeEvent: () => undefined,
      onVideoFailure: () => undefined,
      onMediaUsage: () => undefined,
      onConnectorCall: () => undefined,
      onGeneratedVideo: () => undefined,
      signal: new AbortController().signal,
      run: () => {
        const next = runs[Math.min(call, runs.length - 1)];
        call += 1;
        if (!next) throw new Error("no run scripted");
        return next();
      },
      providerContinuation: {
        endDroppedRun: async () => {
          kills.push(call);
        },
        sleep: async (ms: number) => {
          sleeps.push(ms);
        },
        random: () => 0.5,
      },
      ...overrides,
    } satisfies Parameters<typeof executeAgentTurn>[0],
  };
}

const errorRows = (rows: AgentEventEnvelope[]) => rows.filter((row) => row.content.type === "error");
const reconnectRows = (rows: AgentEventEnvelope[]) =>
  rows.filter((row) => row.content.type === "lifecycle" && row.content.provider_reconnect !== undefined);

describe("executeAgentTurn — a dropped provider run resumes its own session", () => {
  test("one drop: the person sees a reconnect row, never an error, and the session resumes", async () => {
    const h = harness([dropped, finished]);

    const result = await executeAgentTurn(h.input);

    expect(h.runs()).toBe(2);
    expect(h.builds).toEqual([
      { sdkSessionId: null, recovery: undefined },
      { sdkSessionId: "claude-session-1", recovery: "provider_continuation" },
    ]);
    expect(h.sleeps).toEqual([45_000]);
    expect(errorRows(h.persisted)).toEqual([]);
    expect(errorRows(h.published)).toEqual([]);
    const [reconnect] = reconnectRows(h.persisted);
    expect(reconnect?.content).toMatchObject({
      status: "running",
      provider_reconnect: { attempt: 1, max_attempts: 10 },
    });
    // A dropped connection is never told as "the model is busy".
    expect(reconnect?.content.type === "lifecycle" && reconnect.content.provider_reconnect).not.toHaveProperty("cause");
    expect(h.persisted.some((row) => row.content.type === "message" && row.content.text === "done")).toBe(true);
    expect(result.error).toBeNull();
    expect(result.sawPersistedFailureEvent).toBe(false);
  });

  test("a later stop for another reason keeps its own error instead of claiming ten tries", async () => {
    const goneMessage = `${DROP_MESSAGE}${transportStatusSuffix(410)}`;
    const gone = Object.assign(new Error("Status code 410 is not ok"), { response: { status: 410 } });
    const h = harness([
      dropped,
      () => turn([dropError("sandbox_stream_closed", goneMessage)], { error: new DetachedLogStreamError(gone) }),
    ]);

    await executeAgentTurn(h.input);

    expect(h.runs()).toBe(2);
    expect(errorRows(h.persisted).map((row) => row.content.type === "error" && row.content.message)).toEqual([
      goneMessage,
    ]);
  });

  test("ten drops in a row end with one honest error after ten resumes", async () => {
    const h = harness([dropped]);

    const result = await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1 + PROVIDER_DROP_MAX_CONTINUATIONS);
    expect(h.sleeps).toHaveLength(PROVIDER_DROP_MAX_CONTINUATIONS);
    expect(
      reconnectRows(h.persisted).map(
        (row) => row.content.type === "lifecycle" && row.content.provider_reconnect?.attempt,
      ),
    ).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const errors = errorRows(h.persisted);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.content).toMatchObject({
      message: PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE,
      cause_code: "sandbox_stream_closed",
    });
    // Sequenced after every reconnect row, never colliding with one.
    const reconnectSeqs = reconnectRows(h.persisted).map((row) => row.seq);
    expect(new Set(reconnectSeqs).size).toBe(reconnectSeqs.length);
    expect(errors[0]?.seq).toBeGreaterThan(Math.max(...reconnectSeqs));
    expect(result.sawPersistedFailureEvent).toBe(true);
    expect(result.error).toBeInstanceOf(DetachedLogStreamError);
  });

  test("the resumed run gets the continuation prompt shape from the worker", () => {
    expect(PROVIDER_CONTINUATION_PROMPT).toContain("Continue the user's request from where you stopped");
  });

  test("Stop during the wait ends the turn on the dropped run, with its files, no resume and no error card", async () => {
    // #2509: the wait used to throw, so the worker never saved the files the
    // dropped run wrote and the chat's sandbox stayed reserved for a redelivery
    // that a Stop never gets. A Stop during the wait now ends the turn exactly as
    // a Stop just before it does: on the attempt that dropped.
    const controller = new AbortController();
    const h = harness(
      [
        () =>
          turn([envelope({ seq: 2, content: { type: "message", role: "assistant", text: "working" } }), dropError()], {
            error: new DetachedLogStreamError(new Error("Detached log iterator ended before command exit")),
            touchedFiles: [{ path: "page.html", deleted: false }],
          }),
        finished,
      ],
      {
        signal: controller.signal,
        providerContinuation: {
          endDroppedRun: async () => undefined,
          sleep: async () => {
            controller.abort("agent_user_stop");
            throw controller.signal.reason;
          },
        },
      },
    );

    const result = await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1);
    expect(result.touchedFiles.map((file) => file.path)).toEqual(["page.html"]);
    expect(errorRows(h.persisted)).toEqual([]);
  });

  test("Stop landing as the resumed run starts ends the turn on the dropped run, not as a crash", async () => {
    const controller = new AbortController();
    let seqReads = 0;
    const h = harness(
      [
        () =>
          turn([envelope({ seq: 2, content: { type: "message", role: "assistant", text: "working" } }), dropError()], {
            error: new DetachedLogStreamError(new Error("Detached log iterator ended before command exit")),
            touchedFiles: [{ path: "page.html", deleted: false }],
          }),
        finished,
      ],
      { signal: controller.signal },
    );
    const latestSeq = h.input.store.latestSeq;
    h.input.store.latestSeq = async (sessionId: string) => {
      seqReads += 1;
      // The resumed run's own start check reads the seq: the Stop lands there.
      if (h.sleeps.length > 0) controller.abort("agent_user_stop");
      return latestSeq(sessionId);
    };

    const result = await executeAgentTurn(h.input);

    expect(seqReads).toBeGreaterThan(0);
    expect(h.runs()).toBe(1);
    expect(result.touchedFiles.map((file) => file.path)).toEqual(["page.html"]);
    expect(errorRows(h.persisted)).toEqual([]);
  });

  test("a drop it must not resume keeps its original error row", async () => {
    const h = harness([
      () => turn([dropError()], { error: new DetachedLogStreamError(new Error("ended")), providerSessionId: null }),
    ]);

    const result = await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(errorRows(h.persisted).map((row) => row.content.type === "error" && row.content.message)).toEqual([
      DROP_MESSAGE,
    ]);
    expect(result.sawPersistedFailureEvent).toBe(true);
  });

  test("without the sandbox continuation input the error row is persisted as before", async () => {
    const h = harness([dropped], { providerContinuation: undefined });

    await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1);
    expect(errorRows(h.persisted)).toHaveLength(1);
    expect(reconnectRows(h.persisted)).toEqual([]);
  });

  test("an ordinary provider error is never resumed", async () => {
    const h = harness([
      () =>
        turn(
          [
            envelope({
              role: "system",
              message_type: "error",
              content: { type: "error", message: "rate limited", recoverable: true, provider: "claude" },
            }),
          ],
          { error: new Error("rate limited") },
        ),
    ]);

    await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1);
    expect(errorRows(h.persisted)).toHaveLength(1);
  });
});

describe("executeAgentTurn — a resumed run never collides with the dropped one", () => {
  test("ends the dropped run's processes before every resume", async () => {
    const h = harness([dropped, dropped, finished]);

    await executeAgentTurn(h.input);

    // One confirmed kill after each dropped attempt, before the next run starts.
    expect(h.kills).toEqual([1, 2]);
  });

  test("no resume when the dropped run cannot be confirmed ended", async () => {
    const h = harness([dropped, finished], {
      providerContinuation: {
        endDroppedRun: async () => {
          throw new Error("Vercel chat turn-end process kill did not complete");
        },
        sleep: async () => undefined,
      },
    });

    await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1);
    expect(reconnectRows(h.persisted)).toEqual([]);
    expect(errorRows(h.persisted).map((row) => row.content.type === "error" && row.content.message)).toEqual([
      DROP_MESSAGE,
    ]);
  });

  test("replies streamed before the drop stay in the answer, and every live row gets a fresh seq", async () => {
    const commits: Array<{ mode: string; texts: string[] }> = [];
    let latestStoredSeq = 0;
    const h = harness(
      [
        () =>
          turn(
            [
              envelope({ seq: 1, content: { type: "message", role: "assistant", text: "first half" } }),
              { ...dropError(), seq: 2 },
            ],
            {
              error: new DetachedLogStreamError(new Error("ended")),
            },
          ),
        () => turn([envelope({ seq: 4, content: { type: "message", role: "assistant", text: "second half" } })]),
      ],
      {
        commitCompletedAssistantMessages: async (messages, _files, mode) => {
          commits.push({
            mode,
            texts: messages.flatMap((m) => (m.content.type === "message" ? [m.content.text] : [])),
          });
        },
      },
    );
    // The store only holds what was persisted; the deferred reply (seq 1) is not in it.
    h.input.store.latestSeq = async () => latestStoredSeq;
    const append = h.input.store.appendMessage;
    h.input.store.appendMessage = async (value) => {
      latestStoredSeq = Math.max(latestStoredSeq, value.seq);
      await append(value);
    };

    await executeAgentTurn(h.input);

    expect(commits).toEqual([{ mode: "successful", texts: ["first half", "second half"] }]);
    // Live order: the deferred reply (1), its held drop error (2), then the reconnect row above both.
    const [reconnect] = reconnectRows(h.published);
    expect(reconnect?.seq).toBeGreaterThan(2);
    // The resumed run numbers its rows above the reconnect row.
    expect(h.startSeqs[1]).toBe(reconnect?.seq);
  });

  test("when the resumed run also fails, every reply from both runs is committed exactly once", async () => {
    const commits: Array<{ mode: string; texts: string[] }> = [];
    const h = harness(
      [
        dropped,
        () =>
          turn([envelope({ seq: 9, content: { type: "message", role: "assistant", text: "after resume" } })], {
            error: new Error("provider failed after resume"),
          }),
      ],
      {
        commitCompletedAssistantMessages: async (messages, _files, mode) => {
          commits.push({
            mode,
            texts: messages.flatMap((m) => (m.content.type === "message" ? [m.content.text] : [])),
          });
        },
      },
    );

    await executeAgentTurn(h.input);

    expect(h.runs()).toBe(2);
    expect(commits).toEqual([{ mode: "failed", texts: ["working", "after resume"] }]);
  });
});

describe("the give-up copy reaches the person unchanged", () => {
  test("the public boundary keeps the fixed copy instead of the runtime-stopped notice", () => {
    expect(sanitizeTaskConversationError(PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE, "sandbox_stream_closed")).toBe(
      PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE,
    );
    expect(
      sanitizeTaskConversationError(`${DROP_MESSAGE}${transportStatusSuffix(410)}`, "sandbox_stream_closed"),
    ).not.toBe(PROVIDER_CONNECTION_LOST_PUBLIC_MESSAGE);
  });
});

describe("executeAgentTurn — a Codex model at capacity waits and resumes the same thread", () => {
  const CAPACITY = "Selected model is at capacity. Please try a different model.";
  /** What runAgentTurn persists for Codex's capacity answer: provider-attributed, named by the mapper. */
  const capacityError = () =>
    envelope({
      role: "system",
      message_type: "error",
      content: {
        type: "error",
        message: CAPACITY,
        recoverable: false,
        provider: "codex",
        cause_code: "provider_capacity",
      },
    });
  const tool = (seq: number) =>
    envelope({
      seq,
      content: { type: "tool_use", toolName: "Write", toolUseId: `call-${seq}`, input: { path: "index.html" } },
    });
  /** Two tool calls of real work, then the capacity answer mid-turn. */
  const busyMidTurn = () =>
    turn([tool(2), tool(3), capacityError()], { error: new Error(CAPACITY), providerSessionId: "codex-thread-1" });
  const busy = () => turn([capacityError()], { error: new Error(CAPACITY), providerSessionId: "codex-thread-1" });
  const codexFinished = () =>
    turn([envelope({ seq: 9, content: { type: "message", role: "assistant", text: "page ready" } })], {
      providerSessionId: "codex-thread-1",
    });

  test("mid-turn capacity: a busy notice, then the same thread carries on and no error row is stored", async () => {
    const h = harness([busyMidTurn, codexFinished], { provider: "codex" });

    const result = await executeAgentTurn(h.input);

    expect(h.runs()).toBe(2);
    // Resumed in its own thread with the carry-on prompt, so the two earlier
    // tool calls are history the provider holds, not work Studio replays.
    expect(h.builds).toEqual([
      { sdkSessionId: null, recovery: undefined },
      { sdkSessionId: "codex-thread-1", recovery: "provider_continuation" },
    ]);
    expect(h.persisted.filter((row) => row.content.type === "tool_use")).toHaveLength(2);
    expect(errorRows(h.persisted)).toEqual([]);
    expect(errorRows(h.published)).toEqual([]);
    expect(
      reconnectRows(h.persisted).map((row) => row.content.type === "lifecycle" && row.content.provider_reconnect),
    ).toMatchObject([{ attempt: 1, max_attempts: PROVIDER_DROP_MAX_CONTINUATIONS, cause: "provider_capacity" }]);
    expect(h.persisted.some((row) => row.content.type === "message" && row.content.text === "page ready")).toBe(true);
    expect(result.error).toBeNull();
  });

  test("capacity that outlasts every try ends with one capacity message, not 'kept dropping'", async () => {
    const h = harness([busy], { provider: "codex" });

    const result = await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1 + PROVIDER_DROP_MAX_CONTINUATIONS);
    expect(h.sleeps).toHaveLength(PROVIDER_DROP_MAX_CONTINUATIONS);
    const errors = errorRows(h.persisted);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.content).toMatchObject({ message: CAPACITY, provider: "codex", cause_code: "provider_capacity" });
    expect(sanitizeTaskConversationError(CAPACITY, "provider_capacity")).toBe(PROVIDER_CAPACITY_PUBLIC_MESSAGE);
    expect(result.sawPersistedFailureEvent).toBe(true);
  });

  test("a resumed run refused as too large drops its session instead of resuming again", async () => {
    const refusal =
      "unexpected status 413 Payload Too Large: Unknown error, url: https://proxy.example.com/v1/responses";
    const refused = () =>
      turn(
        [
          envelope({
            seq: 3,
            role: "system",
            message_type: "error",
            content: { type: "error", message: refusal, recoverable: false, provider: "codex" },
          }),
        ],
        { error: new Error(refusal) },
      );
    const cleared: Array<string | null> = [];
    const h = harness([dropped, refused], { provider: "codex" });
    h.input.store.updateProviderSessionId = async (_id: string, value: string | null) => {
      cleared.push(value);
    };
    const result = await executeAgentTurn(h.input);
    expect(h.runs()).toBe(2);
    expect(cleared).toEqual([null]);
    expect(result.providerSessionDropped).toBe(true);
  });

  test("any other Codex error stays fatal: no wait, its own error row", async () => {
    const other = "unexpected status 400 Bad Request: invalid model";
    const otherError = envelope({
      role: "system",
      message_type: "error",
      content: { type: "error", message: other, recoverable: false, provider: "codex" },
    });
    const h = harness([() => turn([otherError], { error: new Error(other), providerSessionId: "codex-thread-1" })], {
      provider: "codex",
    });

    await executeAgentTurn(h.input);

    expect(h.runs()).toBe(1);
    expect(h.sleeps).toEqual([]);
    expect(reconnectRows(h.persisted)).toEqual([]);
    expect(errorRows(h.persisted).map((row) => row.content.type === "error" && row.content.message)).toEqual([other]);
  });
});
