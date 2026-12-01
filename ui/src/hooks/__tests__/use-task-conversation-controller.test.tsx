import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parseHTML } from "linkedom";
import { Activity, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { buildContextCompactionReceipts } from "../../lib/context-window-stats";
import { buildInstantReadSubmissionState, instantReadKey } from "../../lib/instant-read-boot";
import { createDispatchState, dispatchAgentEvent } from "../../providers/agent-event-dispatch";
import { EVENT_STREAM_BACKGROUND_STALE_MS, registerChatStream } from "../../providers/foreground-recovery";
import { type FakeTimers, installFakeTimers } from "../../test-utils/fake-timers";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();
const { currentSessionFacts, projectTaskConversationPresentation, useTaskConversationController } = await import(
  "../use-task-conversation"
);
const { useAuthStore } = await import("../../stores/auth-store");
const { ChatSessionScope, scopedChatSessionStore, selectEnvelopes, useChatSessionStore } = await import(
  "../../stores/chat-session-store"
);
const { useTaskConversationStore } = await import("../../stores/task-conversation-store");

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mountedRoot: Root | null = null;
let sessionDiscoveryStatus = 200;
let sessionDiscoveryLifecycleStatus = "running";
let sessionDiscoverySessionId = "session-a";
let deferredSessionDiscovery: Promise<Response> | null = null;
let fakeTimers: FakeTimers | null = null;
let failInitialConversationRequest = false;
let conversationRequestNumber = 0;
let conversationPageItems: Record<string, unknown>[] | null = null;
let failConversationRequests = false;
let deferredConversationPage: Promise<Record<string, unknown>> | null = null;
let deferredConversationResponse: Promise<Response> | null = null;
const fetchMock = mock(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("/agent/tasks/task-a/conversation")) {
    conversationRequestNumber += 1;
    if (deferredConversationResponse) return deferredConversationResponse;
    if (failConversationRequests) return jsonResponse({ message: "conversation temporarily unavailable" }, 503);
    if (deferredConversationPage) return jsonResponse(await deferredConversationPage);
    if (failInitialConversationRequest && conversationRequestNumber === 1) {
      return jsonResponse({ message: "conversation temporarily unavailable" }, 503);
    }
    if (failInitialConversationRequest) return jsonResponse(crossProviderConversationPage());
    return jsonResponse({
      items: conversationPageItems ?? [
        {
          id: "history-message",
          epoch_index: 1,
          seq: 1,
          created_at: "2026-07-27T12:00:00.000Z",
          type: "message",
          source_session_id: "session-a",
          role: "user",
          text: "Authorized history",
          model: null,
        },
      ],
      next_cursor: null,
      has_more: false,
    });
  }
  if (url.includes("/agent/tasks/task-a/session")) {
    if (deferredSessionDiscovery) return deferredSessionDiscovery;
    if (sessionDiscoveryStatus === 200) {
      return jsonResponse({
        session_id: sessionDiscoverySessionId,
        status: sessionDiscoveryLifecycleStatus,
        provider: "codex",
        model: "gpt-5.5",
      });
    }
    return jsonResponse({ message: "session unavailable" }, sessionDiscoveryStatus);
  }
  if (url.includes("/agent/tasks/task-b/conversation")) {
    return jsonResponse({
      items: [
        {
          id: "history-b",
          epoch_index: 1,
          seq: 1,
          created_at: "2026-07-27T12:00:00.000Z",
          type: "message",
          source_session_id: "session-b",
          role: "user",
          text: "Task B history",
          model: null,
        },
      ],
      next_cursor: null,
      has_more: false,
    });
  }
  if (url.includes("/agent/tasks/task-b/session")) {
    return jsonResponse({ session_id: "session-b", status: "running", provider: "codex", model: "gpt-5.5" });
  }
  throw new Error(`Unexpected request: ${url}`);
});

beforeEach(() => {
  sessionDiscoveryStatus = 200;
  sessionDiscoveryLifecycleStatus = "running";
  sessionDiscoverySessionId = "session-a";
  deferredSessionDiscovery = null;
  failInitialConversationRequest = false;
  conversationRequestNumber = 0;
  conversationPageItems = null;
  failConversationRequests = false;
  deferredConversationPage = null;
  deferredConversationResponse = null;
  fetchMock.mockClear();
  (globalThis as unknown as { fetch: typeof fetch }).fetch = fetchMock as unknown as typeof fetch;
  useTaskConversationStore.getState().resetAll();
  useChatSessionStore.getState().reset();
  useAuthStore.setState({
    user: {
      id: "user-a",
      teamId: "team-a",
      email: "user@example.com",
      name: "User",
      avatarUrl: null,
      role: "user",
    },
    token: "token",
    isLoading: false,
    accessGeneration: 1,
  });
});

afterEach(() => {
  fakeTimers?.restore();
  fakeTimers = null;
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  useTaskConversationStore.getState().resetAll();
  useChatSessionStore.getState().reset();
});

function enableFakeTimers(): FakeTimers {
  fakeTimers = installFakeTimers();
  return fakeTimers;
}

async function advanceRetry(timers: FakeTimers, delay: number): Promise<void> {
  for (let index = 0; index < 40; index += 1) {
    if (timers.nextDelay() === 0) timers.advanceBy(0);
    if (timers.nextDelay() !== null) break;
    await Bun.sleep(0);
  }
  const actualDelay = timers.nextDelay();
  expect(actualDelay).not.toBeNull();
  expect(actualDelay as number).toBeGreaterThanOrEqual(Math.floor(delay * 0.8));
  expect(actualDelay as number).toBeLessThanOrEqual(Math.ceil(delay * 1.2));
  await act(async () => {
    timers.advanceBy(actualDelay as number);
    await Bun.sleep(0);
  });
}

describe("currentSessionFacts", () => {
  const facts = { scopeKey: "task-a:user-a:1", provider: "claude" as const, model: null, requestedEffort: null };

  test("keeps the facts for the scope they were discovered under", () => {
    expect(currentSessionFacts(facts, "task-a:user-a:1", false)).toBe(facts);
  });

  test("drops them for another task, viewer, or access generation, and once access is denied", () => {
    expect(currentSessionFacts(facts, "task-b:user-a:1", false)).toBeNull();
    expect(currentSessionFacts(facts, "task-a:user-a:2", false)).toBeNull();
    expect(currentSessionFacts(facts, null, false)).toBeNull();
    expect(currentSessionFacts(facts, "task-a:user-a:1", true)).toBeNull();
  });
});

describe("useTaskConversationController session discovery", () => {
  test("reports discovery unresolved until the exact task session request settles", async () => {
    const discovery = Promise.withResolvers<Response>();
    deferredSessionDiscovery = discovery.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    expect(result.current?.sessionId).toBeNull();
    expect(result.current?.sessionDiscoveryResolved).toBe(false);

    await act(async () => {
      discovery.resolve(
        jsonResponse({
          session_id: "session-discovered",
          status: "running",
          provider: "codex",
          model: "gpt-5.5",
        }),
      );
      await waitFor(() => result.current?.sessionId === "session-discovered");
    });
    expect(result.current?.sessionDiscoveryResolved).toBe(true);
  });

  test("refetches the latest history page when the user comes back to the app", async () => {
    await renderController();
    await waitForRequestCount("/agent/tasks/task-a/conversation", 1);
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });

    await act(async () => {
      visibility = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
      visibility = "visible";
      document.dispatchEvent(new window.Event("visibilitychange"));
    });

    await waitForRequestCount("/agent/tasks/task-a/conversation", 2);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items).toEqual([
      expect.objectContaining({ id: "history-message" }),
    ]);
  });

  test("fails closed when REST succeeds and active-session discovery returns 404", async () => {
    sessionDiscoveryStatus = 404;
    const result = await renderController();

    expect(requestCount("/agent/tasks/task-a/conversation")).toBe(1);
    expect(requestCount("/agent/tasks/task-a/session")).toBe(1);
    expect(useTaskConversationStore.getState().tasks["task-a"]).toMatchObject({
      items: [],
      loadState: "access_denied",
      accessDenied: true,
    });
    expect(useChatSessionStore.getState().sessionId).toBeNull();
    expect(result.current?.sessionId).toBeNull();
  });

  test("retains authorized history when active-session discovery has a transient 5xx", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    sessionDiscoveryStatus = 503;
    const timers = enableFakeTimers();
    const result = await renderController();
    await advanceRetry(timers, 300);
    await advanceRetry(timers, 900);
    await advanceRetry(timers, 2_700);
    expect(requestCount("/agent/tasks/task-a/session")).toBe(4);

    expect(useTaskConversationStore.getState().tasks["task-a"]).toMatchObject({
      loadState: "ready",
      accessDenied: false,
      items: [expect.objectContaining({ id: "history-message" })],
    });
    expect(result.current?.access).not.toBeNull();
    expect(warn).toHaveBeenCalledWith(
      "[useTaskConversationController] failed to load task session",
      expect.objectContaining({ status: 503 }),
    );
    warn.mockRestore();
  });

  test("recovers the complete Cursor and Terra history after a failed reload without duplicating the current replay", async () => {
    failInitialConversationRequest = true;
    sessionDiscoverySessionId = "session-terra";
    sessionDiscoveryLifecycleStatus = "idle";
    const result = await renderController();

    await act(async () => {
      await waitFor(() => useTaskConversationStore.getState().tasks["task-a"]?.loadState === "transient_error");
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]).toMatchObject({
      items: [],
      loadState: "transient_error",
      error: expect.stringMatching(/conversation temporarily unavailable/),
    });
    await act(async () => {
      await waitFor(() => result.current?.sessionId === "session-terra");
    });

    const terraReplay: AgentEventEnvelope = {
      id: "terra-current-turn",
      sessionId: "session-terra",
      seq: 1,
      role: "assistant",
      messageType: "message",
      content: { type: "message", role: "assistant", text: "Terra's current turn" },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:03:00.000Z",
    };
    await act(async () => {
      dispatchAgentEvent(createDispatchState(), terraReplay, result.current?.callbacks ?? {}, "replay");
      await waitFor(() =>
        useTaskConversationStore.getState().tasks["task-a"]?.items.some((item) => item.id === terraReplay.id),
      );
    });

    const access = result.current?.access;
    if (!access) throw new Error("expected an authorized task conversation access scope");
    await act(async () => {
      await useTaskConversationStore.getState().loadLatest("task-a", access);
    });

    expect(requestCount("/agent/tasks/task-a/conversation")).toBe(2);
    expect(useTaskConversationStore.getState().tasks["task-a"]).toMatchObject({
      activeSessionId: "session-terra",
      activeEpochIndex: 2,
      loadState: "ready",
      error: null,
      hasMore: false,
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual([
      "cursor-instant-read",
      "cursor-completed-turn",
      "terra-current-turn",
      "terra-follow-up",
    ]);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items.map((item) => item.epochIndex)).toEqual([
      1, 1, 2, 2,
    ]);
    expect(new Set(useTaskConversationStore.getState().tasks["task-a"]?.items.map((item) => item.id)).size).toBe(4);

    await act(async () => {
      dispatchAgentEvent(createDispatchState(), terraReplay, result.current?.callbacks ?? {}, "replay");
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual([
      "cursor-instant-read",
      "cursor-completed-turn",
      "terra-current-turn",
      "terra-follow-up",
    ]);
  });

  test("keeps the session's model on every render when a kept-alive tab comes back on screen", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
    Object.assign(window, {
      requestAnimationFrame: (callback: FrameRequestCallback) => Number(setTimeout(() => callback(Date.now()), 0)),
      cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);
    const renders: Array<
      Pick<ReturnType<typeof useTaskConversationController>, "activeSessionProvider" | "activeSessionModel">
    > = [];
    let latest: ReturnType<typeof useTaskConversationController> | null = null;
    function Probe() {
      latest = useTaskConversationController("task-a", null);
      renders.push({
        activeSessionProvider: latest.activeSessionProvider,
        activeSessionModel: latest.activeSessionModel,
      });
      return null;
    }
    const show = async (mode: "visible" | "hidden") => {
      await act(async () => {
        mountedRoot?.render(
          <MemoryRouter initialEntries={["/tasks/task-a"]}>
            <Activity mode={mode}>
              <Probe />
            </Activity>
          </MemoryRouter>,
        );
        for (let index = 0; index < 8; index += 1) await Promise.resolve();
      });
    };
    await show("visible");
    await act(async () => {
      await waitFor(() => renders.at(-1)?.activeSessionProvider === "codex");
    });
    const discovered = renders.at(-1);
    expect(discovered?.activeSessionModel).not.toBeNull();
    const access = (latest as ReturnType<typeof useTaskConversationController> | null)?.access;
    if (!access) throw new Error("missing access");

    await show("hidden");
    // Another tab's chat loads while this one is hidden.
    act(() => useTaskConversationStore.getState().activateTask("task-b", access));
    renders.length = 0;
    await show("visible");
    await waitForRequestCount("/agent/tasks/task-a/session", 2);

    expect(renders.length).toBeGreaterThan(0);
    for (const render of renders) {
      expect(render).toEqual(discovered);
    }
  });

  test("keeps a newly submitted session when an older discovery resolves later", async () => {
    let resolveDiscovery: ((response: Response) => void) | null = null;
    deferredSessionDiscovery = new Promise((resolve) => {
      resolveDiscovery = resolve;
    });
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    act(() => {
      result.current?.onSent({
        sessionId: "session-submitted",
        messageId: "message-submitted",
        content: "Continue with the new provider",
        queued: true,
        attachments: [],
      });
    });
    expect(result.current?.sessionId).toBe("session-submitted");

    await act(async () => {
      resolveDiscovery?.(
        jsonResponse({
          session_id: "session-stale",
          status: "running",
          provider: "codex",
          model: "gpt-5.5",
        }),
      );
      await Promise.resolve();
    });

    expect(result.current?.sessionId).toBe("session-submitted");
    expect(useChatSessionStore.getState().sessionId).toBe("session-submitted");
  });

  test("keeps the sent status when a discovery of the same session resolves after the send", async () => {
    let resolveDiscovery: ((response: Response) => void) | null = null;
    deferredSessionDiscovery = new Promise((resolve) => {
      resolveDiscovery = resolve;
    });
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    act(() => {
      result.current?.onSent({
        sessionId: "session-same",
        messageId: "message-same",
        content: "One more change",
        queued: false,
        attachments: [],
      });
    });
    expect(result.current?.initialStatus).toBe("queued");

    await act(async () => {
      resolveDiscovery?.(
        jsonResponse({
          session_id: "session-same",
          status: "idle",
          provider: "codex",
          model: "gpt-5.5",
        }),
      );
      await Promise.resolve();
    });

    expect(result.current?.sessionId).toBe("session-same");
    expect(result.current?.initialStatus).toBe("queued");
  });

  test.each([
    ["compacting", false, "queued"],
    ["error", true, "running"],
  ] as const)("replaces stale %s discovery status when onSent adopts a new session", async (oldStatus, queued, expectedStatus) => {
    sessionDiscoveryLifecycleStatus = oldStatus;
    const result = await renderController();
    await waitFor(() => result.current?.initialStatus === oldStatus);

    act(() => {
      result.current?.onSent({
        sessionId: `session-new-${oldStatus}`,
        messageId: `message-new-${oldStatus}`,
        content: "Start a new provider session",
        queued,
        attachments: [],
      });
    });

    expect(result.current).toMatchObject({
      sessionId: `session-new-${oldStatus}`,
      initialStatus: expectedStatus,
      initialStatusEpoch: 1,
    });
  });

  test.each([
    ["queued", false],
    ["running", true],
  ] as const)("advances the accepted-send seed epoch for repeated same-status %s results", async (status, queued) => {
    sessionDiscoveryLifecycleStatus = status;
    const result = await renderController();
    await waitFor(() => result.current?.initialStatus === status);
    expect(result.current?.initialStatusEpoch).toBe(0);

    for (const [index, messageId] of ["message-same-status-1", "message-same-status-2"].entries()) {
      act(() => {
        result.current?.onSent({
          sessionId: "session-a",
          messageId,
          content: "Continue the same session",
          queued,
          attachments: [],
        });
      });
      expect(result.current).toMatchObject({
        initialStatus: status,
        initialStatusEpoch: index + 1,
      });
    }
  });

  test("resets the session status seed immediately when a turn is interrupted", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");
    expect(result.current).toMatchObject({ initialStatus: "running", initialStatusEpoch: 0 });

    act(() => {
      result.current?.onSessionReset("interrupted");
    });

    expect(result.current).toMatchObject({ initialStatus: "interrupted", initialStatusEpoch: 1 });
  });

  test("routes a compact boundary through the controller into both transcript stores and a receipt", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");
    const boundary: AgentEventEnvelope = {
      id: "boundary-2",
      sessionId: "session-a",
      seq: 2,
      role: "system",
      messageType: "compact_boundary",
      content: {
        type: "compact_boundary",
        summary: "Context retained",
        compactedThroughSeq: 1,
        trigger: "auto",
      },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:01:00.000Z",
    };

    await act(async () => {
      dispatchAgentEvent(createDispatchState(), boundary, result.current?.callbacks ?? {});
      await waitFor(() => useChatSessionStore.getState().envelopes.some((envelope) => envelope.id === boundary.id));
    });

    expect(result.current?.callbacks.onCompactBoundary).toBeFunction();
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items).toContainEqual(
      expect.objectContaining({ id: boundary.id, type: "compact_marker", compactedThroughSeq: 1 }),
    );
    expect(buildContextCompactionReceipts(useChatSessionStore.getState().envelopes)).toContainEqual(
      expect.objectContaining({ boundarySeq: 2, summary: "Context retained", trigger: "auto" }),
    );
  });

  test("routes a live agent.activity phase through the controller into the chat store", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");

    const userTurn: AgentEventEnvelope = {
      id: "turn-user-2",
      sessionId: "session-a",
      seq: 2,
      role: "user",
      messageType: "message",
      content: { type: "message", role: "user", text: "Find the logo" },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:01:00.000Z",
    };
    await act(async () => {
      const state = createDispatchState();
      dispatchAgentEvent(state, userTurn, result.current?.callbacks ?? {});
      await waitFor(() => useChatSessionStore.getState().envelopes.some((envelope) => envelope.id === userTurn.id));
      dispatchAgentEvent(
        state,
        { type: "agent.activity", sessionId: "session-a", turnId: userTurn.id, phase: "tool", toolName: "Grep" },
        result.current?.callbacks ?? {},
      );
    });

    expect(useChatSessionStore.getState().liveActivity).toMatchObject({ phase: "tool", toolName: "Grep" });
  });

  test("classifies and projects a replayed boot note for a locally submitted session", async () => {
    const result = await renderController({ locallySubmittedSessionId: "session-a" });
    await waitFor(() => result.current?.sessionId === "session-a");
    const bootNote: AgentEventEnvelope = {
      id: "boot-note-2",
      sessionId: "session-a",
      seq: 2,
      role: "system",
      messageType: "boot_note",
      content: {
        type: "boot_note",
        kind: "instant_read",
        text: "Got it — I’m reading the request now.",
        turnId: "history-message",
      },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:01:00.000Z",
    };

    await act(async () => {
      dispatchAgentEvent(createDispatchState(), bootNote, result.current?.callbacks ?? {}, "replay");
      await waitFor(() => useChatSessionStore.getState().envelopes.some((envelope) => envelope.id === bootNote.id));
    });

    expect(
      useChatSessionStore.getState().instantReadDeliveries.get(instantReadKey("session-a", "history-message")),
    ).toMatchObject({
      envelopeId: bootNote.id,
      origin: "live",
      dismissed: false,
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items).toContainEqual(
      expect.objectContaining({ id: bootNote.id, type: "instant_read", seq: bootNote.seq }),
    );
  });

  test("retains retry provenance when a sent result is adopted into the task conversation", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");

    act(() => {
      result.current?.onSent({
        sessionId: "session-a",
        messageId: "message-retryable",
        content: "Try this request",
        queued: false,
        attachments: [],
        idempotencyKey: "logical-request-key",
        sentAtMs: 1_234,
      });
    });

    expect(useChatSessionStore.getState().sentRequests.get("message-retryable")).toEqual({
      idempotencyKey: "logical-request-key",
      sentAtMs: 1_234,
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items).toContainEqual(
      expect.objectContaining({
        id: "message-retryable",
        type: "message",
        text: "Try this request",
        author: { id: "user-a", name: "User", avatarUrl: null },
      }),
    );
  });

  test("keeps a follow-up the server queued out of the conversation until its turn starts", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");
    const itemsBefore = useTaskConversationStore.getState().tasks["task-a"]?.items ?? [];

    act(() => {
      result.current?.onSent({
        sessionId: "session-a",
        messageId: "message-queued",
        content: "Then make the header blue",
        queued: true,
        attachments: [],
        idempotencyKey: "queued-request-key",
        sentAtMs: 5_678,
      });
    });

    expect(useChatSessionStore.getState().sentRequests.get("message-queued")).toEqual({
      idempotencyKey: "queued-request-key",
      sentAtMs: 5_678,
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(
      itemsBefore.map((item) => item.id),
    );
  });
});

describe("useTaskConversationController return to the app", () => {
  const realDateNow = Date.now;
  let clockOffset = 0;

  beforeEach(() => {
    clockOffset = 0;
    Date.now = () => realDateNow() + clockOffset;
  });

  afterEach(() => {
    Date.now = realDateNow;
  });

  async function leaveAndReturn(awayMs: number): Promise<void> {
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", { get: () => visibility, configurable: true });
    await act(async () => {
      visibility = "hidden";
      document.dispatchEvent(new window.Event("visibilitychange"));
      clockOffset += awayMs;
      visibility = "visible";
      document.dispatchEvent(new window.Event("visibilitychange"));
    });
  }

  test("skips the refetch on a short flip whose stream kept flowing, and refetches after a longer trip", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");
    await waitForRequestCount("/agent/tasks/task-a/conversation", 1);
    const stopStream = registerChatStream("session-a", () => ({ isOpen: true, silentForMs: 3_000 }));

    await leaveAndReturn(1_000);
    await Bun.sleep(50);
    expect(requestCount("/agent/tasks/task-a/conversation")).toBe(1);

    await leaveAndReturn(EVENT_STREAM_BACKGROUND_STALE_MS + 1);
    await waitForRequestCount("/agent/tasks/task-a/conversation", 2);
    expect(requestCount("/agent/tasks/task-a/conversation")).toBe(2);
    stopStream();
  });

  test("refetches on a short flip when the stream's last keepalive is 20 s old", async () => {
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");
    await waitForRequestCount("/agent/tasks/task-a/conversation", 1);
    const stopStream = registerChatStream("session-a", () => ({ isOpen: true, silentForMs: 20_000 }));

    await leaveAndReturn(2_000);

    await waitForRequestCount("/agent/tasks/task-a/conversation", 2);
    expect(requestCount("/agent/tasks/task-a/conversation")).toBe(2);
    stopStream();
  });

  test("a turn that finished while the user was away draws each message and tool group once after the return", async () => {
    const wire = (seq: number, fields: Record<string, unknown>) => ({
      id: `row-${seq}`,
      epoch_index: 1,
      seq,
      created_at: "2026-10-23T12:00:00.000Z",
      ...fields,
    });
    const message = (seq: number, role: string, text: string) =>
      wire(seq, { type: "message", source_session_id: "session-a", role, text, model: null });
    conversationPageItems = [
      message(10, "user", "Make it blue"),
      message(11, "assistant", "Working"),
      wire(12, { type: "lifecycle", status: "running" }),
    ];
    const result = await renderController();
    await waitFor(() => result.current?.providerSessionId === "session-a");
    const opened = { sessionId: result.current?.providerSessionId, resume: result.current?.providerResume };
    const resume = opened.resume;
    if (!resume) throw new Error("expected a resume point");

    const envelope = (seq: number, content: Record<string, unknown>): AgentEventEnvelope =>
      ({
        id: `row-${seq}`,
        sessionId: "session-a",
        seq,
        role: content.type === "message" ? content.role : "system",
        messageType: content.type,
        content,
        parentId: null,
        subagentId: null,
        createdAt: "2026-10-23T12:00:00.000Z",
      }) as AgentEventEnvelope;
    const stream = createDispatchState();
    const deliver = async (envelopes: AgentEventEnvelope[]) => {
      await act(async () => {
        for (const next of envelopes) dispatchAgentEvent(stream, next, result.current?.callbacks ?? {}, "live");
        await Bun.sleep(10);
      });
    };
    // The stream opened at the seed and replayed the running turn.
    await deliver([
      envelope(10, { type: "message", role: "user", text: "Make it blue" }),
      envelope(11, { type: "message", role: "assistant", text: "Working" }),
      envelope(12, { type: "lifecycle", status: "running" }),
    ]);

    // While the user is away the turn finishes on the server; the suspended socket hears none of it.
    conversationPageItems = [
      ...conversationPageItems.slice(0, 2),
      wire(13, {
        type: "tool_group",
        session_id: "session-a",
        from_seq: 13,
        to_seq: 14,
        tool_names: ["Edit"],
        call_count: 1,
        thinking_count: 0,
        subagent_count: 0,
        previews: [],
        content_truncated: true,
      }),
      message(15, "assistant", "Blue now"),
      wire(16, { type: "lifecycle", status: "idle" }),
    ];
    await leaveAndReturn(EVENT_STREAM_BACKGROUND_STALE_MS + 1);
    await waitFor(() =>
      Boolean(useTaskConversationStore.getState().tasks["task-a"]?.items.some((item) => item.id === "row-15")),
    );
    // The resumed stream replays the tail after its watermark.
    await deliver([
      envelope(13, { type: "tool_use", toolUseId: "tool-13", toolName: "Edit", input: {} }),
      envelope(14, { type: "tool_result", toolUseId: "tool-13", output: "ok" }),
      envelope(15, { type: "message", role: "assistant", text: "Blue now" }),
      envelope(16, { type: "lifecycle", status: "idle" }),
    ]);

    // The stream was never torn down or reseeded by the return.
    expect(result.current?.providerSessionId).toBe(opened.sessionId);
    expect(result.current?.providerResume).toEqual(resume);
    const live = selectEnvelopes(useChatSessionStore.getState());
    const presentation = projectTaskConversationPresentation(
      useTaskConversationStore.getState().tasks["task-a"] ?? null,
      live,
      "idle",
      [],
      { liveFromSeq: resume.liveFromSeq, streamFailed: false },
    );
    const drawn = [
      ...presentation.conversationItems.flatMap((item) =>
        item.type === "tool_group"
          ? Array.from({ length: item.toSeq - item.fromSeq + 1 }, (_, index) => item.fromSeq + index)
          : item.type === "message"
            ? [item.seq]
            : [],
      ),
      ...live
        .filter((next) => next.messageType !== "lifecycle" && !presentation.durableConversationEnvelopeIds.has(next.id))
        .map((next) => next.seq),
    ].sort((a, b) => a - b);
    expect(drawn).toEqual([10, 11, 13, 14, 15]);
  });
});

describe("two different chats on screen side by side", () => {
  type Controller = ReturnType<typeof useTaskConversationController>;
  const latest: Record<string, Controller | null> = {};
  function Page({ taskId }: { taskId: string }) {
    latest[taskId] = useTaskConversationController(taskId, null);
    return null;
  }
  async function renderPages(panes: Array<{ taskId: string; mode: "visible" | "hidden" }>) {
    await act(async () => {
      mountedRoot?.render(
        <MemoryRouter initialEntries={["/tasks/task-a"]}>
          {panes.map(({ taskId, mode }) => (
            <Activity key={taskId} mode={mode}>
              <ChatSessionScope scopeKey={taskId}>
                <Page taskId={taskId} />
              </ChatSessionScope>
            </Activity>
          ))}
        </MemoryRouter>,
      );
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
  }
  function liveMessage(id: string, sessionId: string, seq: number): AgentEventEnvelope {
    return {
      id,
      sessionId,
      seq,
      role: "assistant",
      messageType: "message",
      content: { type: "message", role: "assistant", text: id },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T12:05:00.000Z",
    };
  }

  test("both run their own session; the survivor keeps working after the other pane closes", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
    Object.assign(window, {
      requestAnimationFrame: (callback: FrameRequestCallback) => Number(setTimeout(() => callback(Date.now()), 0)),
      cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);

    await renderPages([
      { taskId: "task-a", mode: "visible" },
      { taskId: "task-b", mode: "visible" },
    ]);
    await act(async () => {
      await waitFor(() => latest["task-a"]?.sessionId === "session-a" && latest["task-b"]?.sessionId === "session-b");
    });
    // Each chat's live state is its own: neither page evicts the other's session.
    expect(scopedChatSessionStore("task-a")?.getState().sessionId).toBe("session-a");
    expect(scopedChatSessionStore("task-b")?.getState().sessionId).toBe("session-b");

    await act(async () => {
      dispatchAgentEvent(
        createDispatchState(),
        liveMessage("b-live", "session-b", 2),
        latest["task-b"]?.callbacks ?? {},
      );
      dispatchAgentEvent(
        createDispatchState(),
        liveMessage("a-live", "session-a", 2),
        latest["task-a"]?.callbacks ?? {},
      );
      await waitFor(
        () =>
          scopedChatSessionStore("task-a")?.getState().envelopes.length === 1 &&
          scopedChatSessionStore("task-b")?.getState().envelopes.length === 1,
      );
    });
    expect(
      scopedChatSessionStore("task-a")
        ?.getState()
        .envelopes.map((e) => e.id),
    ).toEqual(["a-live"]);
    expect(
      scopedChatSessionStore("task-b")
        ?.getState()
        .envelopes.map((e) => e.id),
    ).toEqual(["b-live"]);

    // B's pane closes: A still streams.
    await renderPages([{ taskId: "task-a", mode: "visible" }]);
    expect(latest["task-a"]?.sessionId).toBe("session-a");
    await act(async () => {
      dispatchAgentEvent(
        createDispatchState(),
        liveMessage("a-after", "session-a", 3),
        latest["task-a"]?.callbacks ?? {},
      );
      await waitFor(() => scopedChatSessionStore("task-a")?.getState().envelopes.length === 2);
    });
  });

  test("a chat hidden in a kept-alive tab holds nothing that stops the visible one", async () => {
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement, Element: window.Element });
    Object.assign(window, {
      requestAnimationFrame: (callback: FrameRequestCallback) => Number(setTimeout(() => callback(Date.now()), 0)),
      cancelAnimationFrame: (handle: number) => clearTimeout(handle),
    });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    mountedRoot = createRoot(container);

    // B was opened last (it would have been "the active conversation"), then hidden.
    await renderPages([
      { taskId: "task-a", mode: "hidden" },
      { taskId: "task-b", mode: "visible" },
    ]);
    await act(async () => {
      await waitFor(() => latest["task-b"]?.sessionId === "session-b");
    });
    await renderPages([
      { taskId: "task-a", mode: "visible" },
      { taskId: "task-b", mode: "hidden" },
    ]);
    await act(async () => {
      await waitFor(() => latest["task-a"]?.sessionId === "session-a");
    });
    expect(scopedChatSessionStore("task-a")?.getState().sessionId).toBe("session-a");
    // Shown again beside A, B runs too.
    await renderPages([
      { taskId: "task-a", mode: "visible" },
      { taskId: "task-b", mode: "visible" },
    ]);
    await act(async () => {
      await waitFor(() => latest["task-a"]?.sessionId === "session-a" && latest["task-b"]?.sessionId === "session-b");
    });
  });
});

describe("useTaskConversationController stream resume seed", () => {
  const turnRows = [
    {
      id: "user-10",
      epoch_index: 1,
      seq: 10,
      created_at: "2026-10-23T12:00:00.000Z",
      type: "message",
      source_session_id: "session-a",
      role: "user",
      text: "Make it blue",
      model: null,
    },
    {
      id: "reply-11",
      epoch_index: 1,
      seq: 11,
      created_at: "2026-10-23T12:00:01.000Z",
      type: "message",
      source_session_id: "session-a",
      role: "assistant",
      text: "Working",
      model: null,
    },
    {
      id: "life-12",
      epoch_index: 1,
      seq: 12,
      created_at: "2026-10-23T12:00:02.000Z",
      type: "lifecycle",
      status: "running",
    },
  ];

  test.each([
    ["idle", 9],
    ["running", 9],
  ] as const)("seeds a %s session from the loaded page's newest turn", async (status, expected) => {
    conversationPageItems = turnRows;
    sessionDiscoveryLifecycleStatus = status;
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");

    expect(result.current?.providerResume.afterSeq).toBe(expected);
  });

  test("a failed first page with nothing loaded is final: the stream opens at 0", async () => {
    failConversationRequests = true;
    sessionDiscoveryLifecycleStatus = "idle";
    const result = await renderController();
    await act(async () => {
      await waitFor(() => result.current?.sessionId === "session-a");
    });

    expect(useTaskConversationStore.getState().tasks["task-a"]?.loadState).toBe("transient_error");
    expect(result.current?.providerSessionId).toBe("session-a");
    expect(result.current?.providerResume.afterSeq).toBe(0);
  });

  test("holds the stream while discovery beats the page, then opens it at the seed over that page", async () => {
    const access = { principalKey: "user-a:team-a", generation: 1 };
    conversationPageItems = turnRows;
    await useTaskConversationStore.getState().loadLatest("task-a", access);
    // A refresh that has not landed yet when `/session` answers.
    const page = Promise.withResolvers<Record<string, unknown>>();
    deferredConversationPage = page.promise;
    void useTaskConversationStore.getState().loadLatest("task-a", access);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.loadState).toBe("refreshing");
    sessionDiscoveryLifecycleStatus = "running";

    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");
    expect(result.current?.providerSessionId).toBeNull();
    // Meanwhile the loaded history draws the whole chat: cached live rows draw nothing.
    expect(result.current?.providerResume.liveFromSeq).toBe(Number.POSITIVE_INFINITY);

    const newerTurn = [
      ...turnRows,
      { ...turnRows[0], id: "user-13", seq: 13, text: "Now the footer" },
      { ...turnRows[2], id: "life-14", seq: 14 },
    ];
    await act(async () => {
      page.resolve({ items: newerTurn, next_cursor: null, has_more: false });
      await waitFor(() => useTaskConversationStore.getState().tasks["task-a"]?.loadState === "ready");
    });

    // The first connect carries the rule over the landed page (newest root user 13 − 1), never 0.
    expect(result.current?.providerResume).toEqual({ afterSeq: 12, liveFromSeq: 12 });
  });

  test("a settled session replays only its newest 300 seqs and draws its loaded history up to the page head", async () => {
    conversationPageItems = [...turnRows, { ...turnRows[2], id: "life-500", seq: 500, status: "idle" }];
    sessionDiscoveryLifecycleStatus = "idle";
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");

    expect(result.current?.providerResume).toEqual({ afterSeq: 200, liveFromSeq: 500 });
  });

  test("a reset to an earlier message moves the live cutoff back, so the next turn builds a Work Preview", async () => {
    conversationPageItems = [...turnRows, { ...turnRows[2], id: "life-1000", seq: 1000, status: "idle" }];
    sessionDiscoveryLifecycleStatus = "idle";
    const result = await renderController();
    await waitFor(() => result.current?.providerSessionId === "session-a");
    expect(result.current?.providerResume.liveFromSeq).toBe(1000);

    const envelope = (seq: number, content: Record<string, unknown>): AgentEventEnvelope =>
      ({
        id: `row-${seq}`,
        sessionId: "session-a",
        seq,
        role: content.type === "message" ? content.role : "system",
        messageType: content.type,
        content,
        parentId: null,
        subagentId: null,
        createdAt: "2026-10-23T12:00:00.000Z",
      }) as AgentEventEnvelope;
    // The reset API returns the session cut back to seq 500; the server reuses the seqs after it.
    const access = { principalKey: "user-a:team-a", generation: 1 };
    act(() => {
      useTaskConversationStore
        .getState()
        .replaceActiveEpoch("task-a", access, "session-a", [
          envelope(10, { type: "message", role: "user", text: "Make it blue" }),
          envelope(500, { type: "message", role: "assistant", text: "Blue" }),
        ]);
      result.current?.onMessageReset("session-a", "idle");
    });
    expect(result.current?.providerResume.liveFromSeq).toBe(500);

    const live = [
      envelope(501, { type: "message", role: "user", text: "Now the footer" }),
      envelope(502, { type: "tool_use", toolUseId: "tool-502", toolName: "Edit", input: {} }),
      envelope(503, { type: "thinking", text: "Checking the footer" }),
    ];
    const presentation = projectTaskConversationPresentation(
      useTaskConversationStore.getState().tasks["task-a"] ?? null,
      live,
      "running",
      [],
      { liveFromSeq: result.current?.providerResume.liveFromSeq ?? 0, streamFailed: false, replayPending: false },
    );
    expect(presentation.hasActiveWorkPreview).toBe(true);
    for (const row of live) expect(presentation.durableConversationEnvelopeIds.has(row.id)).toBe(false);
  });

  test("replays everything when nothing of the session is loaded", async () => {
    conversationPageItems = [];
    sessionDiscoveryLifecycleStatus = "idle";
    const result = await renderController();
    await waitFor(() => result.current?.sessionId === "session-a");

    expect(result.current?.providerResume.afterSeq).toBe(0);
  });

  test.each([
    "idle",
    "running",
  ] as const)("replays the newest turn of a %s session whose history refresh failed", async (status) => {
    await loadHistoryThenFailRefreshes();
    sessionDiscoveryLifecycleStatus = status;
    const discovery = Promise.withResolvers<Response>();
    deferredSessionDiscovery = discovery.promise;
    const result = await renderController();
    await act(async () => {
      await waitFor(() => useTaskConversationStore.getState().tasks["task-a"]?.loadState === "transient_error");
    });

    await act(async () => {
      discovery.resolve(jsonResponse({ session_id: "session-a", status, provider: "codex", model: "gpt-5.5" }));
      await waitFor(() => result.current?.sessionId === "session-a");
    });

    expect(result.current?.providerResume.afterSeq).toBe(9);
  });

  test("keeps the seed for a follow-up in the same session and resets it for a new session", async () => {
    conversationPageItems = turnRows;
    sessionDiscoveryLifecycleStatus = "idle";
    const result = await renderController();
    await waitFor(() => result.current?.providerResume.afterSeq === 9);
    const sent = { messageId: "message-next", content: "Next", queued: false, attachments: [] };

    act(() => result.current?.onSent({ ...sent, sessionId: "session-a" }));
    expect(result.current?.providerResume.afterSeq).toBe(9);

    act(() => result.current?.onSent({ ...sent, sessionId: "session-new" }));
    expect(result.current?.providerResume.afterSeq).toBe(0);
  });

  async function loadHistoryThenFailRefreshes(): Promise<void> {
    conversationPageItems = turnRows;
    const access = { principalKey: "user-a:team-a", generation: 1 };
    await useTaskConversationStore.getState().loadLatest("task-a", access);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.items).toHaveLength(3);
    failConversationRequests = true;
  }
});

describe("useTaskConversationController session discovery alongside the first page", () => {
  const sessionA = { session_id: "session-a", status: "running", provider: "codex", model: "gpt-5.5" };
  const turnPage = {
    items: [
      {
        id: "user-10",
        epoch_index: 1,
        seq: 10,
        created_at: "2026-10-23T12:00:00.000Z",
        type: "message",
        source_session_id: "session-a",
        role: "user",
        text: "Make it blue",
        model: null,
      },
    ],
    next_cursor: null,
    has_more: false,
  };

  test("asks for the session while the first history page is still loading", async () => {
    const page = Promise.withResolvers<Record<string, unknown>>();
    deferredConversationPage = page.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    expect(requestCount("/agent/tasks/task-a/session")).toBe(1);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.loadState).toBe("initial_loading");

    await act(async () => {
      page.resolve(turnPage);
      await waitFor(() => result.current?.sessionId === "session-a");
    });
    expect(result.current?.sessionDiscoveryResolved).toBe(true);
  });

  test("asks for the session once per open: the landing page does not ask again", async () => {
    const page = Promise.withResolvers<Record<string, unknown>>();
    deferredConversationPage = page.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    await act(async () => {
      page.resolve(turnPage);
      await waitFor(() => result.current?.sessionId === "session-a");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(requestCount("/agent/tasks/task-a/session")).toBe(1);
    expect(useChatSessionStore.getState().sessionId).toBe("session-a");
  });

  test("holds the stream until the page lands, then seeds it from that page", async () => {
    const page = Promise.withResolvers<Record<string, unknown>>();
    deferredConversationPage = page.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    // The session answered first; nothing opens the stream on an empty history.
    expect(result.current?.providerSessionId).toBeNull();
    expect(result.current?.sessionDiscoveryResolved).toBe(false);
    expect(result.current?.providerResume.liveFromSeq).toBe(Number.POSITIVE_INFINITY);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.activeSessionId).toBeNull();

    await act(async () => {
      page.resolve(turnPage);
      await waitFor(() => result.current?.providerSessionId === "session-a");
    });
    expect(result.current?.providerResume.afterSeq).toBe(9);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.activeEpochIndex).toBe(1);
  });

  test("a history page that denies access drops the session that answered first", async () => {
    const page = Promise.withResolvers<Response>();
    deferredConversationResponse = page.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    await act(async () => {
      page.resolve(jsonResponse({ message: "not found" }, 404));
      await waitFor(() => useTaskConversationStore.getState().tasks["task-a"]?.accessDenied === true);
    });

    expect(result.current?.sessionId).toBeNull();
    expect(result.current?.providerSessionId).toBeNull();
    expect(result.current?.sessionDiscoveryResolved).toBe(true);
    expect(useChatSessionStore.getState().sessionId).toBeNull();
    expect(useTaskConversationStore.getState().tasks["task-a"]?.activeSessionId).toBeNull();
  });

  test("a session request that loses access while the page loads denies the chat", async () => {
    const page = Promise.withResolvers<Record<string, unknown>>();
    deferredConversationPage = page.promise;
    sessionDiscoveryStatus = 403;
    const result = await renderController();
    await act(async () => {
      await waitFor(() => useTaskConversationStore.getState().tasks["task-a"]?.accessDenied === true);
    });

    await act(async () => {
      page.resolve(turnPage);
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(useTaskConversationStore.getState().tasks["task-a"]).toMatchObject({ items: [], accessDenied: true });
    expect(result.current?.sessionId).toBeNull();
    expect(useChatSessionStore.getState().sessionId).toBeNull();
  });

  test("a sign-out while both requests are open adopts nothing", async () => {
    const page = Promise.withResolvers<Record<string, unknown>>();
    const discovery = Promise.withResolvers<Response>();
    deferredConversationPage = page.promise;
    deferredSessionDiscovery = discovery.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    await act(async () => {
      useAuthStore.setState({ user: null, token: null, accessGeneration: 2 });
    });
    await act(async () => {
      discovery.resolve(jsonResponse(sessionA));
      page.resolve(turnPage);
      await new Promise((resolve) => setTimeout(resolve, 40));
    });

    expect(result.current?.access).toBeNull();
    expect(result.current?.sessionId).toBeNull();
    expect(useChatSessionStore.getState().sessionId).toBeNull();
  });

  test("an access generation change while the page loads asks again under the new access", async () => {
    const page = Promise.withResolvers<Record<string, unknown>>();
    deferredConversationPage = page.promise;
    const result = await renderController();
    await waitForRequestCount("/agent/tasks/task-a/session", 1);

    await act(async () => {
      useAuthStore.setState({ accessGeneration: 2 });
    });
    await waitForRequestCount("/agent/tasks/task-a/session", 2);
    await act(async () => {
      page.resolve(turnPage);
      await waitFor(() => result.current?.sessionId === "session-a");
    });

    expect(requestCount("/agent/tasks/task-a/session")).toBe(2);
    expect(result.current?.access?.generation).toBe(2);
    expect(useTaskConversationStore.getState().tasks["task-a"]?.accessGeneration).toBe(2);
  });
});

async function renderController(options: { locallySubmittedSessionId?: string } = {}): Promise<{
  current: ReturnType<typeof useTaskConversationController> | null;
}> {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    Node: window.Node,
  });
  Object.assign(window, {
    requestAnimationFrame: (callback: FrameRequestCallback) => Number(setTimeout(() => callback(Date.now()), 0)),
    cancelAnimationFrame: (handle: number) => clearTimeout(handle),
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing root");
  mountedRoot = createRoot(container);
  const result: { current: ReturnType<typeof useTaskConversationController> | null } = { current: null };

  function Probe() {
    result.current = useTaskConversationController("task-a", null);
    return null;
  }

  await act(async () => {
    mountedRoot?.render(
      <MemoryRouter
        initialEntries={[
          {
            pathname: "/tasks/task-a",
            state: options.locallySubmittedSessionId
              ? buildInstantReadSubmissionState(options.locallySubmittedSessionId)
              : null,
          },
        ]}
      >
        <Probe />
      </MemoryRouter>,
    );
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
  return result;
}

function requestCount(path: string): number {
  return fetchMock.mock.calls.filter(([input]) => String(input).includes(path)).length;
}

async function waitForRequestCount(path: string, expected: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (requestCount(path) < expected && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(predicate()).toBe(true);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function crossProviderConversationPage(): Record<string, unknown> {
  return {
    items: [
      {
        id: "cursor-instant-read",
        epoch_index: 1,
        seq: 1,
        created_at: "2026-07-27T12:00:00.000Z",
        type: "instant_read",
        source_session_id: "session-cursor",
        text: "🪁".repeat(280),
      },
      {
        id: "cursor-completed-turn",
        epoch_index: 1,
        seq: 2,
        created_at: "2026-07-27T12:01:00.000Z",
        type: "message",
        source_session_id: "session-cursor",
        role: "assistant",
        text: "Cursor's completed turn",
        model: "gemini-2.5-pro",
      },
      {
        id: "terra-current-turn",
        epoch_index: 2,
        seq: 1,
        created_at: "2026-07-27T12:03:00.000Z",
        type: "message",
        source_session_id: "session-terra",
        role: "assistant",
        text: "Terra's current turn",
        model: "gpt-5.6-terra",
      },
      {
        id: "terra-follow-up",
        epoch_index: 2,
        seq: 2,
        created_at: "2026-07-27T12:04:00.000Z",
        type: "message",
        source_session_id: "session-terra",
        role: "assistant",
        text: "Terra's follow-up",
        model: "gpt-5.6-terra",
      },
    ],
    next_cursor: null,
    has_more: false,
  };
}
