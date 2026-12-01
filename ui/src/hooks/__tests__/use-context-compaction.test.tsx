import { afterEach, describe, expect, mock, test } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AgentEventEnvelope } from "../../api/agent-session";
import type { TaskConversationItem } from "../../api/task-conversation";
import { STORAGE_KEYS } from "../../lib/storage-keys";

(globalThis as unknown as { localStorage: Storage }).localStorage = {
  getItem: () => null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
} as Storage;
const sessionStorageValues = new Map<string, string>();
(globalThis as unknown as { sessionStorage: Storage }).sessionStorage = {
  getItem: (key) => sessionStorageValues.get(key) ?? null,
  setItem: (key, value) => sessionStorageValues.set(key, value),
  removeItem: (key) => sessionStorageValues.delete(key),
  clear: () => sessionStorageValues.clear(),
  key: (index) => [...sessionStorageValues.keys()][index] ?? null,
  get length() {
    return sessionStorageValues.size;
  },
} as Storage;

const originalFetch = globalThis.fetch;
type QueuedFetchResponse = Response | Promise<Response> | (() => Response | Promise<Response>);
const getFetchResponses: QueuedFetchResponse[] = [];
const compactFetchResponses: QueuedFetchResponse[] = [];
const cancelFetchResponses: QueuedFetchResponse[] = [];
const scheduleFetchResponses: QueuedFetchResponse[] = [];
const fetchCaptures: Array<{ url: string; body: Record<string, unknown> }> = [];
const fetchMock = mock((input: string | URL | Request, init?: RequestInit) => {
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  fetchCaptures.push({ url: String(input), body });
  const queue =
    body.action === "cancel"
      ? cancelFetchResponses
      : body.action === "schedule"
        ? scheduleFetchResponses
        : String(input).includes("/compact")
          ? compactFetchResponses
          : getFetchResponses;
  const response = queue.shift();
  if (!response) return Promise.reject(new Error("Unexpected fetch in hook test"));
  return Promise.resolve(typeof response === "function" ? response() : response);
});

const { useContextCompaction } = await import("../use-context-compaction");

const SESSION_A = "00000000-0000-4000-8000-000000000001";
const SESSION_B = "00000000-0000-4000-8000-000000000002";
const REQUEST_A = "2026-07-27T08:00:00.000001Z";
const REQUEST_B = "2026-07-27T08:01:00.000001Z";

let mountedRoot: Root | null = null;
let latestController: ReturnType<typeof useContextCompaction> | null = null;
let restoreClock: (() => void) | null = null;

function HookProbe({
  envelopes,
  sessionId = SESSION_A,
  sessionStatus = "idle",
  items,
  handleSessionDetailsAccessLoss,
}: {
  envelopes: AgentEventEnvelope[];
  sessionId?: string;
  sessionStatus?: "idle" | "running";
  items?: readonly TaskConversationItem[];
  handleSessionDetailsAccessLoss?: (error: unknown) => boolean;
}) {
  latestController = useContextCompaction({
    taskId: "task-1",
    sessionId,
    requestedSessionId: sessionId,
    storeSessionId: sessionId,
    envelopes,
    ...(items ? { items } : {}),
    runSettledSeq: 0,
    sessionStatus,
    editPermission: "editor",
    projectArchived: false,
    handleSessionDetailsAccessLoss,
  });
  return null;
}

afterEach(() => {
  restoreClock?.();
  restoreClock = null;
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  latestController = null;
  globalThis.fetch = originalFetch;
  getFetchResponses.length = 0;
  compactFetchResponses.length = 0;
  cancelFetchResponses.length = 0;
  scheduleFetchResponses.length = 0;
  fetchCaptures.length = 0;
  sessionStorageValues.clear();
  fetchMock.mockClear();
});

describe("useContextCompaction", () => {
  test("returns durable version and context-window facts from session hydration", async () => {
    getFetchResponses.push(
      jsonResponse({
        ...sessionDetailsWire(null),
        version_count: 2,
        versions: [
          { ordinal: 1, seq: 3, html_path: "site/index.html" },
          { ordinal: 2, seq: 8, html_path: null },
        ],
        context_window: {
          latest_usage: {
            model: "gpt-5.5",
            input_tokens: 1234,
            output_tokens: 56,
            reasoning_tokens: null,
            cache_read_input_tokens: 789,
          },
          latest_compaction: null,
        },
      }),
    );
    const harness = setupHarness();

    await renderHarness(harness, []);
    await waitForController(() => latestController?.versionCount === 2);

    expect(latestController?.versions).toEqual([
      { ordinal: 1, seq: 3, htmlPath: "site/index.html" },
      { ordinal: 2, seq: 8, htmlPath: null },
    ]);
    expect(latestController?.contextWindow?.latestUsage?.inputTokens).toBe(1234);
  });

  test("delegates session-detail access loss so the task owner can clear protected conversation state", async () => {
    const handleSessionDetailsAccessLoss = mock(() => true);
    getFetchResponses.push(jsonResponse({ message: "Not found" }, 404));
    const harness = setupHarness();

    await act(async () => {
      harness.root.render(
        <HookProbe envelopes={eligibleMessages()} handleSessionDetailsAccessLoss={handleSessionDetailsAccessLoss} />,
      );
      await Promise.resolve();
    });
    await waitForController(() => handleSessionDetailsAccessLoss.mock.calls.length === 1);

    expect(handleSessionDetailsAccessLoss).toHaveBeenCalledTimes(1);
  });

  test("delegates immediate-compaction 403 before showing a local retry failure", async () => {
    const handleSessionDetailsAccessLoss = mock(() => true);
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(jsonResponse({ message: "Forbidden" }, 403));
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages(), { handleSessionDetailsAccessLoss });
    act(() => latestController?.runCompactionAction());
    await waitForController(() => handleSessionDetailsAccessLoss.mock.calls.length === 1);

    expect(handleSessionDetailsAccessLoss).toHaveBeenCalledTimes(1);
    expect(latestController?.compactionState.kind).not.toBe("failure");
  });

  test("delegates scheduled-compaction 404 through the same access-loss callback", async () => {
    const handleSessionDetailsAccessLoss = mock(() => true);
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    scheduleFetchResponses.push(jsonResponse({ message: "Not found" }, 404));
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages(), {
      handleSessionDetailsAccessLoss,
      sessionStatus: "running",
    });
    act(() => latestController?.runCompactionAction());
    await waitForController(() => handleSessionDetailsAccessLoss.mock.calls.length === 1);

    expect(handleSessionDetailsAccessLoss).toHaveBeenCalledTimes(1);
    expect(latestController?.compactionState.kind).not.toBe("failure");
  });

  test("delegates cancel-compaction 404 through the same access-loss callback", async () => {
    const handleSessionDetailsAccessLoss = mock(() => true);
    getFetchResponses.push(jsonResponse(sessionDetailsWire(REQUEST_B)));
    cancelFetchResponses.push(jsonResponse({ message: "Not found" }, 404));
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages(), { handleSessionDetailsAccessLoss });
    act(() => latestController?.runCompactionAction());
    await waitForController(() => handleSessionDetailsAccessLoss.mock.calls.length === 1);

    expect(handleSessionDetailsAccessLoss).toHaveBeenCalledTimes(1);
    expect(latestController?.compactionState.kind).not.toBe("failure");
  });

  test("retains the local compaction surface on 5xx when access remains authorized", async () => {
    const handleSessionDetailsAccessLoss = mock(() => false);
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(jsonResponse({ message: "Unavailable" }, 503));
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages(), { handleSessionDetailsAccessLoss });
    await act(async () => {
      latestController?.runCompactionAction();
      await Promise.resolve();
    });
    await waitForController(() => latestController?.compactionState.kind === "failure");

    // Answered once with the server's reason: the worker's own 5xx is not
    // retried, because the retry only met the server's 60 s cooldown.
    expect(fetchCaptures.filter((capture) => capture.url.includes("/compact"))).toHaveLength(1);
    expect(handleSessionDetailsAccessLoss).toHaveBeenCalledTimes(1);
    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      action: "immediate",
      description: "Unavailable",
    });
  });

  test("a Studio-side refusal offers Try again, and pressing it asks the worker again with the same honest reason", async () => {
    const message =
      "Context compaction is unavailable right now because of a problem on Studio's side. Nothing is wrong with your account. Please try again later.";
    const studioSide = () =>
      jsonResponse(
        { error: "WorkerError", code: "COMPACTION_STUDIO_PROVIDER_UNAVAILABLE", message, statusCode: 503 },
        503,
      );
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(studioSide(), studioSide());
    const harness = setupHarness();
    await renderHarness(harness, eligibleMessages(), { handleSessionDetailsAccessLoss: () => false });

    for (const attempt of [1, 2]) {
      await act(async () => {
        latestController?.runCompactionAction();
        await Promise.resolve();
      });
      await waitForController(
        () =>
          latestController?.compactionState.kind === "failure" &&
          fetchCaptures.filter((capture) => capture.url.includes("/compact")).length === attempt,
      );
      expect(latestController?.compactionState).toMatchObject({
        kind: "failure",
        action: "immediate",
        actionLabel: "Try again",
        description: message,
        actionDisabled: false,
        canCompact: true,
      });
    }
  });

  test("retries hydration after terminal A crosses the GET and keeps returned request B cancellable", async () => {
    const firstHydration = deferred<Response>();
    const secondHydration = deferred<Response>();
    getFetchResponses.push(firstHydration.promise, secondHydration.promise);
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages());
    await renderHarness(harness, [...eligibleMessages(), deferredFailure(10, REQUEST_A)]);

    await act(async () => {
      firstHydration.resolve(jsonResponse(sessionDetailsWire(REQUEST_A)));
      await firstHydration.promise;
    });
    expect(latestController?.compactionState.kind).not.toBe("deferred");

    await act(async () => {
      secondHydration.resolve(jsonResponse(sessionDetailsWire(REQUEST_B)));
      await secondHydration.promise;
    });
    expect(latestController?.compactionState).toMatchObject({
      kind: "deferred",
      action: "cancel",
      actionLabel: "Cancel scheduled compaction",
    });
  });

  test("a terminal observed before exact-token cancel is dismissed after null hydration", async () => {
    const cancelHydration = deferred<Response>();
    const cancelResponse = deferred<Response>();
    getFetchResponses.push(jsonResponse(sessionDetailsWire(REQUEST_B)), cancelHydration.promise);
    cancelFetchResponses.push(cancelResponse.promise);
    const harness = setupHarness();

    await renderHarness(harness, [...eligibleMessages(), deferredFailure(10, REQUEST_A)]);
    expect(latestController?.compactionState.kind).toBe("deferred");

    act(() => latestController?.runCompactionAction());
    await act(async () => {
      cancelResponse.resolve(
        jsonResponse({
          session_id: SESSION_A,
          cancelled: true,
          request_id: REQUEST_B,
          reason: null,
        }),
      );
      await cancelResponse.promise;
      await Promise.resolve();
    });
    await act(async () => {
      cancelHydration.resolve(jsonResponse(sessionDetailsWire(null)));
      await cancelHydration.promise;
      await Promise.resolve();
    });

    expect(fetchCaptures.filter((capture) => capture.body.action === "cancel")).toEqual([
      expect.objectContaining({ body: { action: "cancel", request_id: REQUEST_B } }),
    ]);
    expect(fetchCaptures.filter((capture) => capture.url.includes("/agent/tasks/task-1/session"))).toHaveLength(2);
    expect(latestController?.compactionState).toMatchObject({
      kind: "eligible",
      action: "immediate",
      actionLabel: "Compact now",
    });
    expect(latestController?.compactionState.description).not.toContain("timed out");
  });

  test("a newer cross-tab terminal arriving during cancel is not hidden by the acknowledgement", async () => {
    const terminalHydration = deferred<Response>();
    const cancelHydration = deferred<Response>();
    const cancelResponse = deferred<Response>();
    // Mount, the newer terminal's re-hydration, and the post-cancel reconcile. An unanswered GET
    // retries for ~4 s on real timers and consumes a later test's response.
    getFetchResponses.push(
      jsonResponse(sessionDetailsWire(REQUEST_B)),
      terminalHydration.promise,
      cancelHydration.promise,
    );
    cancelFetchResponses.push(cancelResponse.promise);
    const harness = setupHarness();

    await renderHarness(harness, [...eligibleMessages(), deferredFailure(10, REQUEST_A)]);
    act(() => latestController?.runCompactionAction());
    await renderHarness(harness, [
      ...eligibleMessages(),
      deferredFailure(10, REQUEST_A),
      deferredFailure(12, "2026-07-27T08:02:00.000001Z"),
    ]);

    await act(async () => {
      cancelResponse.resolve(
        jsonResponse({
          session_id: SESSION_A,
          cancelled: true,
          request_id: REQUEST_B,
          reason: null,
        }),
      );
      await cancelResponse.promise;
      await Promise.resolve();
    });
    await act(async () => {
      terminalHydration.resolve(jsonResponse(sessionDetailsWire(null)));
      await terminalHydration.promise;
      await Promise.resolve();
    });
    await waitForController(() => getFetchResponses.length === 0);
    await act(async () => {
      cancelHydration.resolve(jsonResponse(sessionDetailsWire(null)));
      await cancelHydration.promise;
      await Promise.resolve();
    });

    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      action: "immediate",
      actionLabel: "Try again",
    });
    expect(latestController?.compactionState.description).toContain("timed out");
  });

  test("a rejected cancel keeps the exact token pending and announces the failure", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(REQUEST_B)));
    cancelFetchResponses.push(jsonResponse({ message: "The request changed before cancellation." }, 409));
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages());
    await act(async () => {
      latestController?.runCompactionAction();
      await Promise.resolve();
    });
    await waitForController(() => latestController?.compactionState.description.includes("request changed") ?? false);

    expect(latestController?.compactionState).toMatchObject({
      kind: "deferred",
      action: "cancel",
      actionLabel: "Cancel scheduled compaction",
    });
    expect(latestController?.compactionState.description).toContain("request changed");
    expect(latestController?.compactionState.announcement).toContain("request changed");
  });

  test("a successful schedule announces the durable deferred state", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    scheduleFetchResponses.push(
      jsonResponse(
        {
          session_id: SESSION_A,
          scheduled: true,
          request_id: REQUEST_A,
          coalesced: false,
          reason: null,
        },
        202,
      ),
    );
    const harness = setupHarness();

    await act(async () => {
      harness.root.render(<HookProbe envelopes={eligibleMessages()} sessionStatus="running" />);
      await Promise.resolve();
    });
    act(() => latestController?.runCompactionAction());
    await waitForController(() => latestController?.compactionState.kind === "deferred");

    expect(latestController?.compactionState).toMatchObject({
      kind: "deferred",
      action: "cancel",
      announcement: "Compaction scheduled.",
    });
  });

  test("a not-enough-messages result survives loading earlier pages and clears on a newer message", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(
      jsonResponse({ session_id: SESSION_A, compacted: false, reason: "not_enough_messages", through_seq: null }),
    );
    const message = (id: string, seq: number): TaskConversationItem => ({
      id,
      epochIndex: 1,
      seq,
      createdAt: "2026-07-27T08:00:00.000Z",
      type: "message",
      sourceSessionId: SESSION_A,
      role: "user",
      text: `message ${seq}`,
      model: null,
    });
    const page = Array.from({ length: 6 }, (_, index) => message(`page-${index}`, 40 + index));
    const earlier = Array.from({ length: 4 }, (_, index) => message(`earlier-${index}`, 10 + index));
    const harness = setupHarness();
    const render = async (items: readonly TaskConversationItem[], envelopes: AgentEventEnvelope[] = []) => {
      await act(async () => {
        harness.root.render(<HookProbe envelopes={envelopes} items={items} />);
        await Promise.resolve();
      });
    };

    await render(page);
    await requestCompaction();
    await waitForController(() => latestController?.compactionState.kind === "insufficient");

    await render([...earlier, ...page]);
    expect(latestController?.compactionState.kind).toBe("insufficient");

    await render([...earlier, ...page], [messageEnvelope(50)]);
    expect(latestController?.compactionState.kind).not.toBe("insufficient");
  });

  test("a deferred oversize preflight stays terminal instead of offering a speculative retry", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    scheduleFetchResponses.push(
      jsonResponse({
        session_id: SESSION_A,
        scheduled: false,
        request_id: null,
        coalesced: false,
        reason: "input_exceeds_summary_limit",
      }),
    );
    const harness = setupHarness();

    await act(async () => {
      harness.root.render(<HookProbe envelopes={eligibleMessages()} sessionStatus="running" />);
      await Promise.resolve();
    });
    act(() => latestController?.runCompactionAction());
    await waitForController(() => latestController?.compactionState.kind === "unavailable");

    expect(latestController?.compactionState).toMatchObject({
      kind: "unavailable",
      actionLabel: "Cannot compact safely yet",
      actionDisabled: true,
    });
  });

  for (const scenario of [
    {
      name: "quota",
      response: () => jsonResponse({ code: "BILLING_QUOTA_EXCEEDED" }, 402),
      expected: {
        kind: "unavailable",
        actionLabel: "Billing limit reached",
        actionDisabled: true,
      },
    },
    {
      name: "cooldown",
      response: () => jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429),
      expected: {
        kind: "failure",
        actionLabel: "Try again in 60s",
        actionDisabled: true,
      },
    },
    {
      name: "oversize",
      response: () =>
        jsonResponse({
          session_id: SESSION_A,
          compacted: false,
          reason: "input_exceeds_summary_limit",
          through_seq: null,
        }),
      expected: {
        kind: "unavailable",
        actionLabel: "Cannot compact safely yet",
        actionDisabled: true,
      },
    },
    {
      name: "terminal failure",
      response: () =>
        jsonResponse({
          session_id: SESSION_A,
          compacted: true,
          reason: null,
          through_seq: null,
        }),
      expected: {
        kind: "unavailable",
        actionLabel: "Compaction unavailable",
        actionDisabled: true,
      },
    },
  ] as const) {
    test(`a newer immediate ${scenario.name} result supersedes an older deferred failure`, async () => {
      getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
      compactFetchResponses.push(scenario.response());
      const harness = setupHarness();

      await renderHarness(harness, [...eligibleMessages(), deferredFailure(10, REQUEST_A)]);
      expect(latestController?.compactionState.description).toContain("Scheduled compaction timed out");

      await requestCompaction();

      expect(latestController?.compactionState).toMatchObject(scenario.expected);
      expect(latestController?.compactionState.description).not.toContain("Scheduled compaction timed out");
    });
  }

  test("a malformed RATE_LIMITED response stays conservatively disabled without weakening boundary parsing", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 0 }, 429));
    const harness = setupHarness();

    await renderHarness(harness, [...eligibleMessages(), deferredFailure(10, REQUEST_A)]);
    await requestCompaction();

    expect(latestController?.compactionState).toMatchObject({
      kind: "unavailable",
      actionLabel: "Compaction unavailable",
      actionDisabled: true,
      canCompact: false,
    });
    expect(latestController?.compactionState.description).not.toContain("Scheduled compaction timed out");
  });

  test("cancel after same-tab scheduling announces the in-flight action without duplicating scheduled copy", async () => {
    const cancelResponse = deferred<Response>();
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    scheduleFetchResponses.push(
      jsonResponse(
        {
          session_id: SESSION_A,
          scheduled: true,
          request_id: REQUEST_A,
          coalesced: false,
          reason: null,
        },
        202,
      ),
    );
    cancelFetchResponses.push(cancelResponse.promise);
    const harness = setupHarness();

    await act(async () => {
      harness.root.render(<HookProbe envelopes={eligibleMessages()} sessionStatus="running" />);
      await Promise.resolve();
    });
    act(() => latestController?.runCompactionAction());
    await waitForController(() => latestController?.compactionState.kind === "deferred");

    act(() => latestController?.runCompactionAction());
    expect(latestController?.compactionState).toMatchObject({
      kind: "deferred",
      action: "cancel",
      actionLabel: "Cancelling scheduled compaction…",
      announcement: "Cancelling scheduled context compaction.",
    });
    expect(latestController?.compactionState.description).toBe(
      "Compaction is scheduled for the next safe pre-turn boundary. The context meter stays unchanged until it commits.",
    );

    await act(async () => {
      cancelResponse.resolve(
        jsonResponse({
          session_id: SESSION_A,
          cancelled: true,
          request_id: REQUEST_A,
          reason: null,
        }),
      );
      await cancelResponse.promise;
      await Promise.resolve();
    });
  });

  test("a schedule response for session A cannot invalidate or overwrite hydrated session B", async () => {
    const scheduleResponse = deferred<Response>();
    getFetchResponses.push(
      jsonResponse(sessionDetailsWire(null, SESSION_A)),
      jsonResponse(sessionDetailsWire(REQUEST_B, SESSION_B)),
    );
    scheduleFetchResponses.push(scheduleResponse.promise);
    const harness = setupHarness();

    await act(async () => {
      harness.root.render(<HookProbe envelopes={eligibleMessages()} sessionStatus="running" />);
      await Promise.resolve();
    });
    act(() => latestController?.runCompactionAction());
    await act(async () => {
      harness.root.render(<HookProbe envelopes={eligibleMessages()} sessionId={SESSION_B} sessionStatus="running" />);
      await Promise.resolve();
    });
    await waitForController(() => latestController?.compactionState.kind === "deferred");
    expect(latestController?.compactionState).toMatchObject({ kind: "deferred", action: "cancel" });
    // The client hashes a POST body off-thread before calling fetch, so A's schedule request
    // may not be out yet; answering it before it is sent would never exercise the guard.
    await waitForController(() => fetchCaptures.some((capture) => capture.body.action === "schedule"));

    await act(async () => {
      scheduleResponse.resolve(
        jsonResponse(
          {
            session_id: SESSION_A,
            scheduled: true,
            request_id: REQUEST_A,
            coalesced: false,
            reason: null,
          },
          202,
        ),
      );
      await scheduleResponse.promise;
    });

    // The guard drops A's response before any setState, so there is no state to wait for: drain
    // the queues instead, and a regressed guard's write lands before the assertion.
    await act(async () => {
      for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(latestController?.compactionState).toMatchObject({ kind: "deferred", action: "cancel" });
  });

  test("owns the cooldown deadline, counts down, and re-enables exactly once without another request", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429));
    const clock = installFakeClock();
    const harness = setupHarness();
    await renderHarness(harness, eligibleMessages());
    await requestCompaction();
    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
      announcement: "Context compaction is temporarily unavailable. Try again in 60 seconds.",
    });
    act(() => clock.advance(1_000));
    expect(latestController?.compactionState).toMatchObject({
      actionLabel: "Try again in 59s",
      announcement: "Context compaction is temporarily unavailable. Try again in 60 seconds.",
    });
    act(() => clock.advance(59_000));
    expect(latestController?.compactionState.actionLabel).toBe("Compact now");
    expect(latestController?.compactionState).toMatchObject({
      kind: "eligible",
      actionDisabled: false,
      announcement: "Context compaction is available again.",
    });
    expect(fetchCaptures.filter((capture) => capture.url.includes("/compact"))).toHaveLength(1);
  });

  test("discards a malformed persisted cooldown deadline at the storage boundary", async () => {
    sessionStorageValues.set(STORAGE_KEYS.manualCompactionCooldownDeadline, "not-a-deadline");
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    const harness = setupHarness();

    await renderHarness(harness, eligibleMessages());

    expect(latestController?.compactionState).toMatchObject({
      kind: "eligible",
      actionLabel: "Compact now",
      actionDisabled: false,
    });
    expect(sessionStorageValues.has(STORAGE_KEYS.manualCompactionCooldownDeadline)).toBe(false);
  });

  test("keeps cooldown active for the full server TTL across newer canonical boundaries", async () => {
    getFetchResponses.push(jsonResponse(sessionDetailsWire(null)));
    compactFetchResponses.push(jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429));
    const clock = installFakeClock();
    const harness = setupHarness();
    const postBoundaryMessages = Array.from({ length: 6 }, (_, index) => messageEnvelope(index + 8));
    const history = [...eligibleMessages(), manualBoundary(7, 6), ...postBoundaryMessages];

    await renderHarness(harness, history);
    await requestCompaction();
    await renderHarness(harness, [...history, messageEnvelope(14)]);

    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
    });

    await renderHarness(harness, [...history, messageEnvelope(14), manualBoundary(15, 7)]);
    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
    });
    expect(clock.has(clock.lastTimerId())).toBe(true);
  });

  test("preserves a user cooldown across A to B to A and newer canonical state", async () => {
    getFetchResponses.push(
      jsonResponse(sessionDetailsWire(null)),
      jsonResponse(sessionDetailsWire(null, SESSION_B)),
      jsonResponse(sessionDetailsWire(null)),
    );
    compactFetchResponses.push(
      jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429),
      jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429),
      jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429),
      jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429),
      jsonResponse({ code: "RATE_LIMITED", retry_after_seconds: 60 }, 429),
    );
    const clock = installFakeClock();
    const harness = setupHarness();
    await renderHarness(harness, eligibleMessages());
    await requestCompaction();
    const sessionTimer = clock.lastTimerId();
    await act(async () => {
      harness.root.render(<HookProbe envelopes={eligibleMessages()} sessionId={SESSION_B} sessionStatus="idle" />);
      await Promise.resolve();
    });
    expect(clock.has(sessionTimer)).toBe(false);
    await renderHarness(harness, eligibleMessages());
    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
    });

    await renderHarness(harness, [...eligibleMessages(), deferredFailure(7, REQUEST_A)]);
    await renderHarness(harness, eligibleMessages());
    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
    });

    await renderHarness(harness, [...eligibleMessages(), manualBoundary(7, 6)]);
    await renderHarness(harness, eligibleMessages());
    expect(latestController?.compactionState).toMatchObject({
      kind: "failure",
      actionLabel: "Try again in 60s",
      actionDisabled: true,
    });
    act(() => harness.root.unmount());
    mountedRoot = null;
    expect(sessionStorageValues.size).toBe(1);
  });
});

function setupHarness(): { root: Root } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Event: window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  const root = createRoot(container);
  mountedRoot = root;
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  return { root };
}

async function renderHarness(
  harness: { root: Root },
  envelopes: AgentEventEnvelope[],
  options: {
    handleSessionDetailsAccessLoss?: (error: unknown) => boolean;
    sessionStatus?: "idle" | "running";
  } = {},
): Promise<void> {
  await act(async () => {
    harness.root.render(
      <HookProbe
        envelopes={envelopes}
        {...(options.handleSessionDetailsAccessLoss
          ? { handleSessionDetailsAccessLoss: options.handleSessionDetailsAccessLoss }
          : {})}
        {...(options.sessionStatus ? { sessionStatus: options.sessionStatus } : {})}
      />,
    );
    await Promise.resolve();
  });
}

function sessionDetailsWire(compactRequestedAt: string | null, sessionId = SESSION_A) {
  return {
    session_id: sessionId,
    status: "idle" as const,
    provider: "codex" as const,
    model: "gpt-5.5" as const,
    session_skills: [],
    session_spend_usd: null,
    compact_requested_at: compactRequestedAt,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function eligibleMessages(): AgentEventEnvelope[] {
  return Array.from({ length: 6 }, (_, index) => ({
    id: `message-${index + 1}`,
    sessionId: SESSION_A,
    seq: index + 1,
    role: "user" as const,
    messageType: "message" as const,
    content: { type: "message" as const, role: "user" as const, text: `message ${index + 1}` },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T08:00:00.000Z",
  }));
}

function deferredFailure(seq: number, requestId: string): AgentEventEnvelope {
  return {
    id: `error-${seq}`,
    sessionId: SESSION_A,
    seq,
    role: "system",
    messageType: "error",
    content: {
      type: "error",
      message: "display-only prose",
      recoverable: true,
      code: "context_compaction_failed",
      requestId,
      reason: "summary_timeout",
      turnContinued: true,
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T08:02:00.000Z",
  };
}

function manualBoundary(seq: number, compactedThroughSeq: number): AgentEventEnvelope {
  return {
    ...deferredFailure(seq, REQUEST_A),
    id: `boundary-${seq}`,
    messageType: "compact_boundary",
    content: { type: "compact_boundary", summary: "recap", compactedThroughSeq, trigger: "manual" },
  } as AgentEventEnvelope;
}

function messageEnvelope(seq: number): AgentEventEnvelope {
  return {
    id: `message-${seq}`,
    sessionId: SESSION_A,
    seq,
    role: "user",
    messageType: "message",
    content: { type: "message", role: "user", text: `message ${seq}` },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T08:03:00.000Z",
  };
}

function installFakeClock() {
  const originalDateNow = Date.now;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { due: number; callback: () => void }>();
  Date.now = () => now;
  globalThis.setTimeout = ((callback: TimerHandler, delay = 0, ...args: unknown[]) => {
    const id = nextTimerId++;
    timers.set(id, { due: now + Number(delay), callback: () => typeof callback === "function" && callback(...args) });
    return id as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) =>
    timers.delete(id as unknown as number)) as typeof clearTimeout;
  restoreClock = () => {
    Date.now = originalDateNow;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  };
  return {
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...timers.entries()].find(([, timer]) => timer.due <= now);
        if (!due) break;
        timers.delete(due[0]);
        due[1].callback();
      }
    },
    has: (id: number) => timers.has(id),
    lastTimerId: () => nextTimerId - 1,
  };
}

async function requestCompaction(): Promise<void> {
  await act(async () => {
    latestController?.runCompactionAction();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function deferred<T>() {
  let resolvePromise: (value: T) => void = () => {};
  let rejectPromise: (reason: unknown) => void = () => {};
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, reject: rejectPromise, resolve: resolvePromise };
}

/**
 * Polls until the controller reaches the awaited state.
 *
 * The deadline is a hang stop, not a latency estimate. What these tests assert
 * is a logical precondition — "session B has hydrated" — and the clock is only
 * here so a test that never satisfies it fails instead of running forever.
 *
 * The budget is sized against the API client's retry schedule, not an observed
 * latency. `request()` in ../../api/client.ts retries a failed GET on
 * RETRY_BASE_MS * RETRY_FACTOR ** attempt, so attempts land at
 * 0 / +300 / +1200 / +3900 ms. The original 1s budget expired between the
 * second and third attempt and reported a timeout while a retry that would
 * have succeeded was still pending — hence CI failures measuring ~1207 ms
 * rather than some arbitrary slow-machine number.
 *
 * Measured, so the next person does not have to guess: on an idle machine the
 * predicate is already true before the first iteration (0 loops), and under an
 * artificial load average of 37 on 32 cores the worst of 270 samples took
 * 107 ms. A run that has not settled by `timeoutMs` is stuck, not slow, and the
 * throw is what reports it.
 *
 * 3000 ms, not 5000: bun's own per-test timeout defaults to 5000 ms and this
 * suite does not override it, so a 5000 ms wait can never actually fire — bun
 * kills the test first, mid-flight, leaving the shared fetch queues dirty and
 * cascading `Unexpected fetch in hook test` into every test that follows. A
 * deadline has to sit meaningfully under the harness timeout to be a hang stop
 * at all. (`use-task-conversation-controller.test.tsx` does use 5000 and gets
 * away with it only because its predicates settle long before either limit —
 * that deadline is effectively dead code.)
 *
 * The trade this makes explicit: the client's retry schedule lands attempts at
 * 0 / +300 / +1200 / +3900 ms, so 3000 ms does not cover the fourth attempt. A
 * predicate that genuinely needs that retry now fails at 3000 ms with a
 * readable message instead of being killed at 5000 ms and taking the rest of
 * the file with it. Covering the whole schedule needs this suite to raise bun's
 * own timeout first, which is a larger change than a flake fix.
 *
 * The iteration count travels in the failure message on purpose: a timeout that
 * reports "after 250 iterations" is a slow round trip, while one that reports
 * "after 0" is something that never started, and CI logs currently cannot tell
 * those apart.
 */
async function waitForController(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const started = Date.now();
  let iterations = 0;
  while (Date.now() < deadline) {
    if (predicate()) return;
    iterations += 1;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  throw new Error(
    `Timed out waiting for context compaction controller state after ${iterations} iterations (${Date.now() - started}ms)`,
  );
}
