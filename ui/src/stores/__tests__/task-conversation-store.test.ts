import { describe, expect, it } from "bun:test";
import type { AgentEventEnvelope, AgentRouteProvenance } from "../../api/agent-session";
import { ApiError } from "../../api/client";
import type {
  AgentExecutionReceipt,
  TaskConversationItem,
  TaskConversationPage,
  TurnSettlementNotice,
} from "../../api/task-conversation";
import { reportTaskConversationAccessLoss } from "../../lib/task-conversation-access-loss";
import { useChatSessionStore } from "../chat-session-store";
import {
  buildTaskConversationCheckpoints,
  conversationItemsWithoutActivePreviewReplay,
  createTaskConversationStore,
  isTaskConversationAccessLoss,
  projectLiveEnvelope,
  resetProtectedConversationSessionState,
  type TaskConversationAccess,
} from "../task-conversation-store";

/** A reply a redelivery finished: the case the notice exists to explain. */
const RECOVERED_SETTLEMENT: TurnSettlementNotice = {
  state: "settled",
  supportId: "sup-1",
  primary: null,
  secondary: { action: "provider_replay_refused", count: 1 },
};
const CURSOR_IMAGE_RECEIPT: AgentExecutionReceipt = {
  requestedProvider: "codex",
  requestedModel: "gpt-5.6-terra",
  effectiveProvider: "cursor",
  effectiveModel: "cursor/gpt-5.6-terra-high",
  reasoningEffort: "high",
  reason: "cursor",
  studioMediaFunding: "studio",
  hostObservedImageGen: { model: "openai/gpt-5-image", funding: "studio" },
};

/** A user asked for Sonnet 5 and Studio ran a Cursor route instead. */
const SUBSTITUTED_ROUTE: AgentRouteProvenance = {
  requestedProvider: "claude",
  requestedModel: "claude-sonnet-5",
  effectiveProvider: "cursor",
  effectiveModel: "cursor/claude-sonnet-5-high",
  reasoningEffort: "high",
  reason: "cursor",
  billingIdentity: "cursor_team",
};

const ACCESS_A: TaskConversationAccess = { principalKey: "user-a:team-a", generation: 1 };
const ACCESS_B: TaskConversationAccess = { principalKey: "user-b:team-b", generation: 2 };

describe("task-conversation-store", () => {
  it("lets the active session own its interleaved Work Preview without duplicating durable rows", () => {
    const items = [message("archived", 1, 1, "session-1", "archived"), message("active", 2, 1, "session-2", "active")];

    expect(
      conversationItemsWithoutActivePreviewReplay(items, new Set(["active"]), true).map((item) => item.id),
    ).toEqual(["archived"]);
    expect(conversationItemsWithoutActivePreviewReplay(items, new Set(["active"]), false)).toBe(items);
    expect(conversationItemsWithoutActivePreviewReplay(items, new Set(), true)).toBe(items);
  });

  it("lets live replay own a receipt-bearing user message without duplicating its durable row", () => {
    const receiptMessage: TaskConversationItem = {
      ...message("active-user", 2, 1, "session-2", "create an image"),
      receipt: CURSOR_IMAGE_RECEIPT,
    };
    const activeAssistant = assistantReply("active-assistant", 2, 2, "session-2", "done");

    expect(
      conversationItemsWithoutActivePreviewReplay(
        [receiptMessage, activeAssistant],
        new Set(["active-user", "active-assistant"]),
        true,
      ).map((item) => item.id),
    ).toEqual([]);
  });

  it("keeps archived rows when a live replay has a provisional colliding epoch", () => {
    const items = [
      message("cursor-history", 1, 1, "session-cursor", "Cursor history"),
      message("terra-live", 1, 2, "session-terra", "Terra live replay"),
    ];

    expect(
      conversationItemsWithoutActivePreviewReplay(items, new Set(["terra-live"]), true).map((item) => item.id),
    ).toEqual(["cursor-history"]);
  });

  it("keeps task history across provider epoch adoption and isolates task switches", async () => {
    const store = createTaskConversationStore({
      fetchPage: async (taskId) => page([message(`${taskId}-old`, 1, 1, "session-old", "old")]),
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    const before = store.getState().tasks["task-a"]?.adoptionGeneration ?? 0;
    store.getState().adoptSession("task-a", ACCESS_A, "session-new", before);
    store.getState().mergeOptimisticMessage("task-a", ACCESS_A, {
      id: "task-a-new",
      sessionId: "session-new",
      text: "new",
      createdAt: "2026-07-27T00:01:00.000Z",
      author: { id: "user-a", name: "User A", avatarUrl: null },
    });

    await store.getState().loadLatest("task-b", ACCESS_A);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["task-a-old", "task-a-new"]);
    expect(store.getState().tasks["task-a"]?.activeEpochIndex).toBe(2);
    expect(store.getState().tasks["task-b"]?.items.map((item) => item.id)).toEqual(["task-b-old"]);
  });

  it("takes back only the stand-in of a message whose send failed", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () => page([message("seed", 1, 1, "session-1", "seed")]),
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().mergeOptimisticMessage("task-a", ACCESS_A, {
      id: "note-pending-1",
      sessionId: "session-1",
      text: "On it",
      createdAt: "2026-07-27T00:02:00.000Z",
      author: { id: "user-a", name: "User A", avatarUrl: null },
    });
    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["seed", "note-pending-1"]);

    store.getState().discardOptimisticMessage("task-a", ACCESS_A, "note-pending-1");
    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["seed"]);
    const unchanged = store.getState().tasks["task-a"];
    store.getState().discardOptimisticMessage("task-a", ACCESS_A, "missing");
    expect(store.getState().tasks["task-a"]).toBe(unchanged);
  });

  it("converges REST, SSE, and optimistic races on the persisted envelope id", async () => {
    let resolvePage: (page: TaskConversationPage) => void = () => {};
    const store = createTaskConversationStore({
      fetchPage: () => new Promise((resolve) => (resolvePage = resolve)),
    });
    const loading = store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-2");
    store.getState().mergeOptimisticMessage("task-a", ACCESS_A, {
      id: "persisted-user",
      sessionId: "session-2",
      text: "optimistic",
      createdAt: "2026-07-27T00:02:00.000Z",
      author: { id: "author-1", name: "Serge", avatarUrl: "/api/users/author-1/avatar?v=1" },
    });
    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "persisted-user")).toMatchObject({
      text: "optimistic",
      author: { id: "author-1", name: "Serge", avatarUrl: "/api/users/author-1/avatar?v=1" },
    });
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [
      envelope("persisted-user", "session-2", 4, "persisted", "user", {
        id: "author-1",
        email: "must-not-project@example.test",
        name: "Serge",
        avatarUrl: "/api/users/author-1/avatar?v=1",
      }),
    ]);
    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "persisted-user")).toMatchObject({
      text: "persisted",
      author: { id: "author-1", name: "Serge", avatarUrl: "/api/users/author-1/avatar?v=1" },
    });
    resolvePage(
      page([
        message("archived", 1, 1, "session-1", "archived"),
        message("persisted-user", 2, 4, "session-2", "REST persisted", {
          id: "author-1",
          name: "Serge",
          avatarUrl: "/api/users/author-1/avatar?v=1",
        }),
      ]),
    );
    await loading;

    const items = store.getState().tasks["task-a"]?.items ?? [];
    expect(items.map((item) => item.id)).toEqual(["archived", "persisted-user"]);
    expect(items.find((item) => item.id === "persisted-user")).toMatchObject({
      text: "REST persisted",
      seq: 4,
      author: {
        id: "author-1",
        name: "Serge",
        avatarUrl: "/api/users/author-1/avatar?v=1",
      },
    });
  });

  it("deduplicates a historical Instant Read row by persisted id across paginated REST pages", async () => {
    let request = 0;
    const note = instantRead("boot-note", 1, 2, "session-1", "Got it — reading now.");
    const store = createTaskConversationStore({
      fetchPage: async (_taskId, options) => {
        request += 1;
        return options.cursor
          ? page([message("older", 1, 1, "session-1", "Older"), note])
          : page([note], "older", true);
      },
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    await store.getState().loadEarlier("task-a", ACCESS_A);

    expect(request).toBe(2);
    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["older", "boot-note"]);
    expect(store.getState().tasks["task-a"]?.items.filter((item) => item.id === "boot-note")).toHaveLength(1);
  });

  it("ignores stale task responses from an older principal generation", async () => {
    let resolveOld: (page: TaskConversationPage) => void = () => {};
    const store = createTaskConversationStore({
      fetchPage: () => new Promise((resolve) => (resolveOld = resolve)),
    });
    const oldLoad = store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().activateTask("task-a", ACCESS_B);
    resolveOld(page([message("leak", 1, 1, "session-a", "must not render")]));
    await oldLoad;

    expect(store.getState().tasks["task-a"]?.principalKey).toBe(ACCESS_B.principalKey);
    expect(store.getState().tasks["task-a"]?.items).toEqual([]);
  });

  it("does not let pre-send session discovery overwrite a newer onSent adoption", () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]) });
    store.getState().activateTask("task-a", ACCESS_A);
    const discoveryGeneration = store.getState().tasks["task-a"]?.adoptionGeneration ?? 0;
    store.getState().adoptSession("task-a", ACCESS_A, "session-on-sent");
    store.getState().adoptSession("task-a", ACCESS_A, "session-stale", discoveryGeneration);

    expect(store.getState().tasks["task-a"]?.activeSessionId).toBe("session-on-sent");
  });

  it("lets the second page of a chat adopt the session its first page already adopted", () => {
    // A chat and its Files tab discover side by side from the same generation.
    const store = createTaskConversationStore({ fetchPage: async () => page([]) });
    store.getState().activateTask("task-a", ACCESS_A);
    const discoveryGeneration = store.getState().tasks["task-a"]?.adoptionGeneration ?? 0;
    expect(store.getState().adoptSession("task-a", ACCESS_A, "session-1", discoveryGeneration)).toBe(true);
    const afterFirst = store.getState().tasks["task-a"];

    expect(store.getState().adoptSession("task-a", ACCESS_A, "session-1", discoveryGeneration)).toBe(true);
    // Agreeing changes nothing, so neither page's later adoption turns stale.
    expect(store.getState().tasks["task-a"]).toBe(afterFirst);
    expect(store.getState().adoptSession("task-a", ACCESS_A, "session-stale", discoveryGeneration)).toBe(false);
    expect(store.getState().tasks["task-a"]?.activeSessionId).toBe("session-1");
  });

  it("evicts all protected task state on 401/403/404 and latches against SSE resurrection", async () => {
    let shouldDeny = false;
    let overlayClears = 0;
    const store = createTaskConversationStore({
      fetchPage: async () => {
        if (shouldDeny) throw new ApiError({ status: 404 });
        return page([message("visible", 1, 1, "session-1", "visible")], "older", true);
      },
      onAccessLost: () => {
        overlayClears += 1;
      },
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().setScrollState("task-a", ACCESS_A, { scrollTop: 321, followsTail: false });
    shouldDeny = true;
    await store.getState().loadEarlier("task-a", ACCESS_A);

    const denied = store.getState().tasks["task-a"];
    expect(denied).toMatchObject({
      items: [],
      nextCursor: null,
      hasMore: false,
      accessDenied: true,
      loadState: "access_denied",
      scrollTop: 0,
      followsTail: true,
    });
    expect(overlayClears).toBe(1);

    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("resurrect", "session-1", 2, "no")]);
    expect(store.getState().tasks["task-a"]?.items).toEqual([]);
  });

  it("evicts the real task cache when a canonical task-scoped request returns 404", async () => {
    let overlayClears = 0;
    const store = createTaskConversationStore({
      fetchPage: async () => page([message("visible", 1, 1, "session-1", "visible")]),
      onAccessLost: () => {
        overlayClears += 1;
      },
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    const stateGeneration = store.getState().tasks["task-a"]?.stateGeneration;
    const handler = (error: unknown) => {
      if (stateGeneration === undefined || !isTaskConversationAccessLoss(error)) return false;
      return store.getState().denyTaskAccess("task-a", ACCESS_A, stateGeneration);
    };

    const handled = reportTaskConversationAccessLoss(new ApiError({ status: 404 }), handler);

    expect(handled).toBe(true);
    expect(store.getState().tasks["task-a"]).toMatchObject({
      items: [],
      accessDenied: true,
      loadState: "access_denied",
    });
    expect(overlayClears).toBe(1);
  });

  it("recovers a denied task only from a newly authorized latest page", async () => {
    let mode: "allowed-old" | "denied" | "allowed-new" = "allowed-old";
    const store = createTaskConversationStore({
      fetchPage: async () => {
        if (mode === "denied") throw new ApiError({ status: 404 });
        const id = mode === "allowed-old" ? "old-authorized" : "new-authorized";
        return page([message(id, 1, 1, "session-1", id)]);
      },
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    mode = "denied";
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("blocked-live", "session-1", 2, "blocked")]);
    expect(store.getState().tasks["task-a"]?.items).toEqual([]);

    mode = "allowed-new";
    await store.getState().loadLatest("task-a", ACCESS_A);

    expect(store.getState().tasks["task-a"]).toMatchObject({
      accessDenied: false,
      loadState: "ready",
      items: [expect.objectContaining({ id: "new-authorized" })],
    });
  });

  it("never resurrects a pre-denial page after an authorized recovery", async () => {
    const staleEarlier = deferred<TaskConversationPage>();
    let latestCalls = 0;
    const store = createTaskConversationStore({
      fetchPage: async (_taskId, options) => {
        if (options.cursor) return staleEarlier.promise;
        latestCalls += 1;
        if (latestCalls === 1) {
          return page([message("initial", 2, 1, "session-2", "initial")], "older", true);
        }
        if (latestCalls === 2) throw new ApiError({ status: 404 });
        return page([message("fresh", 3, 1, "session-3", "fresh")]);
      },
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    const preDenialPage = store.getState().loadEarlier("task-a", ACCESS_A);
    await store.getState().loadLatest("task-a", ACCESS_A);
    await store.getState().loadLatest("task-a", ACCESS_A);
    staleEarlier.resolve(page([message("stale-protected", 1, 1, "session-1", "must stay evicted")]));
    await preDenialPage;

    expect(store.getState().tasks["task-a"]).toMatchObject({
      accessDenied: false,
      loadState: "ready",
    });
    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["fresh"]);
  });

  it("reports a delayed 404 as access loss for that task only, leaving the other chat's overlay alone", async () => {
    let rejectTaskA: (error: unknown) => void = () => {};
    const accessLosses: string[] = [];
    const store = createTaskConversationStore({
      fetchPage: (taskId) =>
        taskId === "task-a"
          ? new Promise((_resolve, reject) => {
              rejectTaskA = reject;
            })
          : Promise.resolve(page([message("task-b-message", 1, 1, "session-b", "active")])),
      onAccessLost: (taskId) => {
        accessLosses.push(taskId);
      },
    });

    const taskALoad = store.getState().loadLatest("task-a", ACCESS_A);
    await store.getState().loadLatest("task-b", ACCESS_A);
    rejectTaskA(new ApiError({ status: 404 }));
    await taskALoad;

    expect(store.getState().tasks["task-a"]?.accessDenied).toBe(true);
    expect(store.getState().tasks["task-b"]?.items.map((item) => item.id)).toEqual(["task-b-message"]);
    expect(accessLosses).toEqual(["task-a"]);
  });

  it("retains authorized rows on network/5xx and recovers on retry", async () => {
    let mode: "ok" | "network" = "ok";
    const store = createTaskConversationStore({
      fetchPage: async () => {
        if (mode === "network") throw new Error("offline");
        return page([message("visible", 1, 1, "session-1", "visible")]);
      },
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    mode = "network";
    await store.getState().loadLatest("task-a", ACCESS_A);
    expect(store.getState().tasks["task-a"]).toMatchObject({
      loadState: "transient_error",
      accessDenied: false,
    });
    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["visible"]);

    mode = "ok";
    await store.getState().loadLatest("task-a", ACCESS_A);
    expect(store.getState().tasks["task-a"]?.loadState).toBe("ready");
  });

  it("makes older-page loading single-flight, prepends in order, and marks the start", async () => {
    let olderCalls = 0;
    let resolveOlder: (page: TaskConversationPage) => void = () => {};
    const store = createTaskConversationStore({
      fetchPage: async (_taskId, options) => {
        if (!options.cursor) return page([message("latest", 3, 1, "session-3", "latest")], "older", true);
        olderCalls += 1;
        return new Promise((resolve) => (resolveOlder = resolve));
      },
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    const first = store.getState().loadEarlier("task-a", ACCESS_A);
    const second = store.getState().loadEarlier("task-a", ACCESS_A);
    expect(olderCalls).toBe(1);
    resolveOlder(page([message("old-1", 1, 1, "session-1", "one"), message("old-2", 2, 1, "session-2", "two")]));
    await Promise.all([first, second]);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["old-1", "old-2", "latest"]);
    expect(store.getState().tasks["task-a"]).toMatchObject({ hasMore: false, nextCursor: null, pageError: null });
  });

  for (const firstLane of ["latest", "earlier"] as const) {
    it(`merges concurrent latest and earlier success when ${firstLane} resolves first`, async () => {
      const latest = deferred<TaskConversationPage>();
      const earlier = deferred<TaskConversationPage>();
      let latestCalls = 0;
      const store = createTaskConversationStore({
        fetchPage: async (_taskId, options) => {
          if (options.cursor) return earlier.promise;
          latestCalls += 1;
          if (latestCalls === 1) return page([message("latest", 2, 1, "session-2", "initial")], "older", true);
          return latest.promise;
        },
      });
      await store.getState().loadLatest("task-a", ACCESS_A);

      const earlierLoad = store.getState().loadEarlier("task-a", ACCESS_A);
      const latestLoad = store.getState().loadLatest("task-a", ACCESS_A);
      const latestPage = page([message("latest", 2, 1, "session-2", "refreshed")], "older", true);
      const earlierPage = page([message("old", 1, 1, "session-1", "old")], null, false);
      if (firstLane === "latest") {
        latest.resolve(latestPage);
        await latestLoad;
        earlier.resolve(earlierPage);
      } else {
        earlier.resolve(earlierPage);
        await earlierLoad;
        latest.resolve(latestPage);
      }
      await Promise.all([latestLoad, earlierLoad]);

      expect(store.getState().tasks["task-a"]).toMatchObject({
        nextCursor: null,
        hasMore: false,
        loadState: "ready",
        pageLoading: false,
      });
      expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["old", "latest"]);
      expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "latest")).toMatchObject({
        text: "refreshed",
      });
    });
  }

  for (const deniedLane of ["latest", "earlier"] as const) {
    it(`makes a delayed ${deniedLane} access loss beat the concurrent lane`, async () => {
      const latest = deferred<TaskConversationPage>();
      const earlier = deferred<TaskConversationPage>();
      let latestCalls = 0;
      let accessLosses = 0;
      const store = createTaskConversationStore({
        fetchPage: async (_taskId, options) => {
          if (options.cursor) return earlier.promise;
          latestCalls += 1;
          if (latestCalls === 1) return page([message("latest", 2, 1, "session-2", "initial")], "older", true);
          return latest.promise;
        },
        onAccessLost: () => {
          accessLosses += 1;
        },
      });
      await store.getState().loadLatest("task-a", ACCESS_A);

      const earlierLoad = store.getState().loadEarlier("task-a", ACCESS_A);
      const latestLoad = store.getState().loadLatest("task-a", ACCESS_A);
      if (deniedLane === "latest") {
        earlier.resolve(page([message("old", 1, 1, "session-1", "old")]));
        await earlierLoad;
        latest.reject(new ApiError({ status: 403 }));
      } else {
        latest.resolve(page([message("latest", 2, 1, "session-2", "refreshed")], "older", true));
        await latestLoad;
        earlier.reject(new ApiError({ status: 404 }));
      }
      await Promise.all([latestLoad, earlierLoad]);

      expect(store.getState().tasks["task-a"]).toMatchObject({
        items: [],
        accessDenied: true,
        loadState: "access_denied",
        pageLoading: false,
      });
      expect(accessLosses).toBe(1);
    });
  }

  it("cancels cleared task requests without letting an old finally delete the replacement request", async () => {
    const first = deferred<TaskConversationPage>();
    const second = deferred<TaskConversationPage>();
    let calls = 0;
    let firstAborted = false;
    const store = createTaskConversationStore({
      fetchPage: async (_taskId, options) => {
        calls += 1;
        if (calls === 1) {
          options.signal?.addEventListener("abort", () => {
            firstAborted = true;
          });
          return first.promise;
        }
        return second.promise;
      },
    });

    const firstLoad = store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().clearTask("task-a");
    const secondLoad = store.getState().loadLatest("task-a", ACCESS_A);
    first.resolve(page([message("stale", 1, 1, "session-old", "stale")]));
    await firstLoad;
    const duplicateSecondLoad = store.getState().loadLatest("task-a", ACCESS_A);
    expect(calls).toBe(2);
    expect(firstAborted).toBe(true);
    second.resolve(page([message("fresh", 1, 1, "session-new", "fresh")]));
    await Promise.all([secondLoad, duplicateSecondLoad]);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["fresh"]);
  });

  it("synchronously clears the active session and restorable cache on active-task access loss", async () => {
    const chat = useChatSessionStore.getState();
    chat.reset();
    chat.setSessionId("session-a");
    chat.appendEnvelope(envelope("a", "session-a", 1, "cached"));
    chat.setSessionId("session-b");
    chat.appendEnvelope(envelope("b", "session-b", 1, "active"));
    const store = createTaskConversationStore({
      fetchPage: async () => {
        throw new ApiError({ status: 403 });
      },
      onAccessLost: resetProtectedConversationSessionState,
    });

    await store.getState().loadLatest("task-b", ACCESS_A);

    expect(useChatSessionStore.getState()).toMatchObject({
      sessionId: null,
      envelopes: [],
      runSettledSeq: 0,
    });
    expect(useChatSessionStore.getState().files.size).toBe(0);
    expect(useChatSessionStore.getState().streamingMessages.size).toBe(0);
    useChatSessionStore.getState().setSessionId("session-a");
    expect(useChatSessionStore.getState().envelopes).toEqual([]);
    useChatSessionStore.getState().reset();
  });

  it("fails closed when active-session discovery returns 404 after REST history succeeds", async () => {
    const chat = useChatSessionStore.getState();
    chat.reset();
    chat.setSessionId("session-a");
    chat.appendEnvelope(envelope("active", "session-a", 1, "cached overlay"));
    const store = createTaskConversationStore({
      fetchPage: async () => page([message("visible", 1, 1, "session-a", "visible")]),
      onAccessLost: resetProtectedConversationSessionState,
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().setScrollState("task-a", ACCESS_A, { scrollTop: 640, followsTail: false });
    expect(store.getState().denyTaskAccess("task-a", ACCESS_A)).toBe(true);

    expect(store.getState().tasks["task-a"]).toMatchObject({
      items: [],
      accessDenied: true,
      loadState: "access_denied",
      scrollTop: 0,
      followsTail: true,
    });
    expect(useChatSessionStore.getState()).toMatchObject({
      sessionId: null,
      envelopes: [],
    });
    useChatSessionStore.getState().reset();
  });

  it("ignores delayed session-discovery denial from a replaced access generation", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () => page([message("visible", 1, 1, "session-a", "visible")]),
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().activateTask("task-a", ACCESS_B);
    expect(store.getState().denyTaskAccess("task-a", ACCESS_A)).toBe(false);

    expect(store.getState().tasks["task-a"]).toMatchObject({
      principalKey: ACCESS_B.principalKey,
      accessGeneration: ACCESS_B.generation,
      accessDenied: false,
    });
  });

  it("preserves the archived prefix when resetting only the active epoch", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () =>
        page([
          message("archived", 1, 1, "session-1", "archived"),
          message("active-before", 2, 1, "session-2", "before"),
          message("active-tail", 2, 2, "session-2", "tail"),
        ]),
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-2");
    store
      .getState()
      .replaceActiveEpoch("task-a", ACCESS_A, "session-2", [envelope("active-before", "session-2", 1, "before")]);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["archived", "active-before"]);
  });

  it("never materializes all 7,997 server events when pages are bounded", async () => {
    const all = Array.from({ length: 7_997 }, (_, index) =>
      message(`m-${index}`, Math.floor(index / 100) + 1, index % 100, `s-${Math.floor(index / 100)}`, `${index}`),
    );
    let calls = 0;
    const store = createTaskConversationStore({
      fetchPage: async (_taskId, options) => {
        calls += 1;
        const end = options.cursor ? 7_797 : 7_997;
        const start = end - 200;
        return page(all.slice(start, end), start > 0 ? String(start) : null, start > 0);
      },
    });

    await store.getState().loadLatest("task-a", ACCESS_A);
    expect(store.getState().tasks["task-a"]?.items).toHaveLength(200);
    await store.getState().loadEarlier("task-a", ACCESS_A);
    expect(store.getState().tasks["task-a"]?.items).toHaveLength(400);
    expect(calls).toBe(2);
  });

  it("projects only allowlisted live variants into durable task history", () => {
    expect(
      projectLiveEnvelope(
        envelope("m", "session-1", 1, "hello", "user", {
          id: "author-1",
          email: "must-not-project@example.test",
          name: "Serge",
          avatarUrl: "/api/users/author-1/avatar?v=1",
        }),
        2,
      ),
    ).toEqual({
      id: "m",
      epochIndex: 2,
      seq: 1,
      createdAt: "2026-07-27T00:00:00.000Z",
      sourceSessionId: "session-1",
      type: "message",
      role: "user",
      text: "hello",
      model: null,
      author: {
        id: "author-1",
        name: "Serge",
        avatarUrl: "/api/users/author-1/avatar?v=1",
      },
    });
    expect(projectLiveEnvelope(bootNoteEnvelope("boot", "session-1", 2), 2)).toMatchObject({
      id: "boot",
      epochIndex: 2,
      sourceSessionId: "session-1",
      type: "instant_read",
    });
    expect(
      projectLiveEnvelope(
        {
          ...envelope("assistant", "session-1", 2, "answer"),
          role: "assistant",
          content: {
            type: "message",
            role: "assistant",
            text: "answer",
            author: {
              id: "author-1",
              email: "must-not-project@example.test",
              name: "Serge",
              avatarUrl: null,
            },
          },
        },
        2,
      ),
    ).not.toHaveProperty("author");
    expect(
      projectLiveEnvelope(
        {
          ...envelope("tool", "session-1", 2, "unused"),
          role: "assistant",
          messageType: "tool_use",
          content: { type: "tool_use", toolName: "Read", toolUseId: "tu", input: { secret: "no" } },
        },
        2,
      ),
    ).toBeNull();
  });

  // The live transcript and the reloaded one are different code paths: this
  // projection feeds the first, the REST serializer feeds the second. A user
  // told about a substitution only after a reload was not told at the moment it
  // mattered, so the field has to survive the SSE leg on its own.
  it("carries a live turn's route provenance onto the projected message", () => {
    expect(projectLiveEnvelope(routedEnvelope("m", "session-1", 1, "hello", SUBSTITUTED_ROUTE), 2)).toMatchObject({
      id: "m",
      type: "message",
      role: "user",
      text: "hello",
      route: SUBSTITUTED_ROUTE,
    });
  });

  it("carries a provider-owned error onto the live transcript", () => {
    const projected = projectLiveEnvelope(
      {
        id: "provider-error",
        sessionId: "session-1",
        seq: 2,
        role: "system",
        messageType: "error",
        content: {
          type: "error",
          message: "The selected model is at capacity. Please try another model or try again later.",
          recoverable: false,
          provider: "codex",
        },
        parentId: null,
        subagentId: null,
        createdAt: "2026-07-27T00:00:02.000Z",
      },
      2,
    );

    expect(projected).toMatchObject({
      type: "error",
      provider: "codex",
      message: "The selected model is at capacity. Please try another model or try again later.",
    });
  });

  // Absent means "unknown", never "same as what ran". A transcript written
  // before Cursor-first provenance has no requested tuple, and filling one in
  // from the effective side is the impersonation this notice exists to prevent.
  it("omits route entirely when the live envelope carries none", () => {
    expect(projectLiveEnvelope(envelope("m", "session-1", 1, "hello"), 2)).not.toHaveProperty("route");
  });

  it("exposes the route on the item the live transcript renders", () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]) });
    store.getState().activateTask("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-1");
    store
      .getState()
      .mergeLiveEnvelopes("task-a", ACCESS_A, [routedEnvelope("user", "session-1", 1, "hello", SUBSTITUTED_ROUTE)]);

    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "user")).toMatchObject({
      route: SUBSTITUTED_ROUTE,
    });
  });

  it("keeps a posted note's origin when the live stream replays it over the reloaded transcript", async () => {
    const origin = { sourceChatId: "chat-brand", sourceTitle: "Brand colors", requestedByName: "Olena" };
    const store = createTaskConversationStore({
      fetchPage: async () =>
        page([{ ...assistantReply("note-1", 1, 2, "session-1", "We picked blue."), agentPost: origin }]),
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    const replay = envelope("note-1", "session-1", 2, "We picked blue.", "assistant");
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [
      {
        ...replay,
        content: {
          type: "message",
          role: "assistant",
          text: "We picked blue.",
          agentPost: { sourceTaskId: "chat-brand", sourceTitle: "Brand colors", requestedBy: { name: "Olena" } },
        },
      },
    ]);

    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "note-1")).toMatchObject({
      agentPost: origin,
    });
  });

  it("keeps Studio's worker-restart continuation marker on a live user row", () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]) });
    store.getState().activateTask("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-1");
    const row = envelope("continued-1", "session-1", 1, "Continue the user's request.");
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [
      {
        ...row,
        content: {
          type: "message",
          role: "user",
          text: "Continue the user's request.",
          continuation: "worker_restart",
        },
      },
    ]);

    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "continued-1")).toMatchObject({
      continuation: "worker_restart",
    });
  });

  it("shows a message another chat's agent delivered once, as its labeled note", () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]) });
    store.getState().activateTask("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-1");
    const text = "Hi from the talent chat: please summarize the brief.";
    const note = envelope("note-1", "session-1", 1, text, "assistant");
    const turnInput = envelope("turn-1", "session-1", 2, text);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [
      {
        ...note,
        content: {
          type: "message",
          role: "assistant",
          text,
          agentPost: { sourceTaskId: "chat-talent", sourceTitle: "New talent task", requestedBy: { name: "Olivia" } },
        },
      },
      {
        ...turnInput,
        content: {
          type: "message",
          role: "user",
          text,
          author: { id: "user-1", name: "Olivia", avatarUrl: null },
          projectChatDeliveryDepth: 1,
        },
      },
    ]);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["note-1"]);
  });

  it("keeps a live Instant Read before a faster durable assistant response", () => {
    const store = createTaskConversationStore({ fetchPage: async () => page([]) });
    store.getState().activateTask("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-1");
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("user", "session-1", 1, "hello")]);
    store
      .getState()
      .mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("assistant", "session-1", 3, "done", "assistant")]);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [bootNoteEnvelope("boot", "session-1", 2)]);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["user", "boot", "assistant"]);
  });

  // Settlement is decided after a turn's stream has ended, so it reaches the
  // client only on the durable transcript. A live envelope replaying the same
  // message id therefore always carries none, and merging it naively would
  // erase a notice the loaded conversation already shows.
  it("keeps a durable settlement notice when the live stream replays that reply", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () => page([assistantReply("reply-1", 1, 2, "session-1", "done", RECOVERED_SETTLEMENT)]),
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("reply-1", "session-1", 2, "done", "assistant")]);

    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "reply-1")).toMatchObject({
      text: "done",
      settlement: RECOVERED_SETTLEMENT,
    });
  });

  it("keeps an exact durable user receipt across live merge and active-epoch replacement", async () => {
    const durable = { ...message("request-1", 1, 1, "session-1", "create an image"), receipt: CURSOR_IMAGE_RECEIPT };
    const store = createTaskConversationStore({ fetchPage: async () => page([durable]) });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().adoptSession("task-a", ACCESS_A, "session-1");

    const replay = envelope("request-1", "session-1", 1, "create an image");
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [replay]);
    expect(store.getState().tasks["task-a"]?.items).toHaveLength(1);
    expect(store.getState().tasks["task-a"]?.items[0]).toMatchObject({ receipt: CURSOR_IMAGE_RECEIPT });

    store.getState().replaceActiveEpoch("task-a", ACCESS_A, "session-1", [replay]);
    expect(store.getState().tasks["task-a"]?.items).toHaveLength(1);
    expect(store.getState().tasks["task-a"]?.items[0]).toMatchObject({ receipt: CURSOR_IMAGE_RECEIPT });
  });

  it("does not carry a durable receipt onto a mismatched replayed user message", async () => {
    const durable = { ...message("request-1", 1, 1, "session-1", "create an image"), receipt: CURSOR_IMAGE_RECEIPT };
    const store = createTaskConversationStore({ fetchPage: async () => page([durable]) });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("request-1", "session-1", 1, "different")]);

    expect(store.getState().tasks["task-a"]?.items[0]).not.toHaveProperty("receipt");
  });

  it("leaves a replayed reply notice-free when the durable transcript carries none", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () => page([assistantReply("reply-1", 1, 2, "session-1", "done")]),
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("reply-1", "session-1", 2, "done", "assistant")]);

    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "reply-1")).not.toHaveProperty(
      "settlement",
    );
  });

  it("never carries one reply's settlement onto a different reply", async () => {
    const store = createTaskConversationStore({
      fetchPage: async () => page([assistantReply("reply-1", 1, 2, "session-1", "done", RECOVERED_SETTLEMENT)]),
    });
    await store.getState().loadLatest("task-a", ACCESS_A);
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [envelope("reply-2", "session-1", 3, "next", "assistant")]);

    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "reply-2")).not.toHaveProperty(
      "settlement",
    );
    expect(store.getState().tasks["task-a"]?.items.find((item) => item.id === "reply-1")).toMatchObject({
      settlement: RECOVERED_SETTLEMENT,
    });
  });

  it("builds task-wide checkpoints in epoch order", () => {
    const checkpoints = buildTaskConversationCheckpoints([
      message("first", 1, 4, "session-1", " First   request ", {
        id: "author-1",
        name: "Serge",
        avatarUrl: null,
      }),
      message("second", 2, 1, "session-2", "Second request"),
    ]);

    expect(checkpoints.map((checkpoint) => checkpoint.id)).toEqual(["first", "second"]);
    expect(checkpoints.map((checkpoint) => checkpoint.label)).toEqual(["First request", "Second request"]);
    expect(checkpoints.map((checkpoint) => checkpoint.authorName)).toEqual(["Serge", null]);
  });

  it("merges a whole SSE frame in one commit and matches the per-envelope result", () => {
    const frame = [
      envelope("e1", "session-1", 1, "first"),
      envelope("e2", "session-1", 2, "second", "assistant"),
      envelope("e3", "session-1", 3, "third", "assistant"),
    ];

    const sequential = createTaskConversationStore({ fetchPage: () => new Promise(() => {}) });
    sequential.getState().activateTask("task-a", ACCESS_A);
    for (const item of frame) sequential.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [item]);

    const batched = createTaskConversationStore({ fetchPage: () => new Promise(() => {}) });
    batched.getState().activateTask("task-a", ACCESS_A);
    let commits = 0;
    const unsubscribe = batched.subscribe(() => {
      commits += 1;
    });
    batched.getState().mergeLiveEnvelopes("task-a", ACCESS_A, frame);
    unsubscribe();

    // The freeze was one render cascade per envelope; the whole frame must cost one.
    expect(commits).toBe(1);
    expect(batched.getState().tasks["task-a"]?.items).toEqual(sequential.getState().tasks["task-a"]?.items ?? []);
    expect(batched.getState().tasks["task-a"]?.activeSessionId).toBe("session-1");
    expect(batched.getState().tasks["task-a"]?.activeEpochIndex).toBe(
      sequential.getState().tasks["task-a"]?.activeEpochIndex ?? null,
    );
  });

  it("survives being selected off the store and called detached", () => {
    // Components select actions (`useStore((s) => s.mergeLiveEnvelopes)`) and call
    // them without a receiver, so the action must not depend on `this`.
    const store = createTaskConversationStore({ fetchPage: () => new Promise(() => {}) });
    store.getState().activateTask("task-a", ACCESS_A);
    const detachedMerge = store.getState().mergeLiveEnvelopes;

    detachedMerge("task-a", ACCESS_A, [envelope("detached-1", "session-1", 1, "one")]);
    detachedMerge("task-a", ACCESS_A, [envelope("detached-2", "session-1", 2, "two", "assistant")]);

    expect(store.getState().tasks["task-a"]?.items.map((item) => item.id)).toEqual(["detached-1", "detached-2"]);
  });

  it("keeps a frame that projects no item from claiming the session", () => {
    const store = createTaskConversationStore({ fetchPage: () => new Promise(() => {}) });
    store.getState().activateTask("task-a", ACCESS_A);
    let commits = 0;
    const unsubscribe = store.subscribe(() => {
      commits += 1;
    });
    // `thinking` is one of the envelope types that projects to no durable item.
    const thinking: AgentEventEnvelope = {
      id: "think-1",
      sessionId: "session-9",
      seq: 1,
      role: "assistant",
      messageType: "thinking",
      content: { type: "thinking", text: "pondering" },
      parentId: null,
      subagentId: null,
      createdAt: "2026-07-27T00:00:00.000Z",
    };
    store.getState().mergeLiveEnvelopes("task-a", ACCESS_A, [thinking]);
    unsubscribe();

    expect(commits).toBe(0);
    expect(store.getState().tasks["task-a"]?.activeSessionId).toBeNull();
    expect(store.getState().tasks["task-a"]?.items).toEqual([]);
  });
});

function page(items: TaskConversationItem[], nextCursor: string | null = null, hasMore = false): TaskConversationPage {
  return { items, nextCursor, hasMore };
}

function instantRead(
  id: string,
  epochIndex: number,
  seq: number,
  sourceSessionId: string,
  text: string,
): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq,
    createdAt: "2026-07-27T00:00:00.000Z",
    type: "instant_read",
    sourceSessionId,
    text,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function assistantReply(
  id: string,
  epochIndex: number,
  seq: number,
  sourceSessionId: string,
  text: string,
  settlement?: TurnSettlementNotice,
): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq,
    createdAt: `2026-07-27T00:${String(epochIndex).padStart(2, "0")}:${String(seq).padStart(2, "0")}.000Z`,
    type: "message",
    sourceSessionId,
    role: "assistant",
    text,
    model: null,
    ...(settlement ? { settlement } : {}),
  };
}

function message(
  id: string,
  epochIndex: number,
  seq: number,
  sourceSessionId: string,
  text: string,
  author?: { id: string; name: string; avatarUrl: string | null },
): TaskConversationItem {
  return {
    id,
    epochIndex,
    seq,
    createdAt: `2026-07-27T00:${String(epochIndex).padStart(2, "0")}:${String(seq).padStart(2, "0")}.000Z`,
    type: "message",
    sourceSessionId,
    role: "user",
    text,
    model: null,
    ...(author ? { author } : {}),
  };
}

function envelope(
  id: string,
  sessionId: string,
  seq: number,
  text: string,
  role: "user" | "assistant" = "user",
  author?: { id: string; email: string; name: string; avatarUrl: string | null },
): AgentEventEnvelope {
  return {
    id,
    sessionId,
    seq,
    role,
    messageType: "message",
    content: { type: "message", role, text, ...(author ? { author } : {}) },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T00:00:00.000Z",
  };
}

/** A user message whose stored context recorded what was asked for. */
function routedEnvelope(
  id: string,
  sessionId: string,
  seq: number,
  text: string,
  route: AgentRouteProvenance,
): AgentEventEnvelope {
  const base = envelope(id, sessionId, seq, text);
  return { ...base, content: { type: "message", role: "user", text, route } };
}

function bootNoteEnvelope(id: string, sessionId: string, seq: number): AgentEventEnvelope {
  return {
    id,
    sessionId,
    seq,
    role: "system",
    messageType: "boot_note",
    content: {
      type: "boot_note",
      kind: "instant_read",
      text: "Got it — starting the remote Studio computer.",
      turnId: "turn-1",
    },
    parentId: null,
    subagentId: null,
    createdAt: "2026-07-27T00:00:00.000Z",
  };
}
