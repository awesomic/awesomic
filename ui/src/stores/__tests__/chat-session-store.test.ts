/**
 * chat-session-store.ts — append / dedup / file_write tracking.
 *
 * Locks:
 *   - appendEnvelope inserts ordered by seq, even if it arrives early.
 *   - duplicate seq is a no-op (idempotent replay).
 *   - the store owns NO status slice; the one resolved status is a prop (#2007).
 *   - file_write envelopes update the files Map keyed by relative path.
 *   - envelope from a different session is silently ignored.
 *   - reset / setSessionId clears state.
 */

import { afterEach, describe, expect, it } from "bun:test";
import type { AgentEventEnvelope } from "../../api/agent-session";
import { AGENT_MESSAGE_DELTA_EVENT } from "../../api/agent-session";
import { instantReadKey } from "../../lib/instant-read-boot";
import { createDispatchState, dispatchAgentEvent } from "../../providers/agent-event-dispatch";
import { __resetAllWatermarksForTest, openSeqWatermark } from "../../providers/seq-watermark";
import {
  ChatSessionScope,
  resetChatSessionStores,
  SESSION_CACHE_LIMIT,
  scopedChatSessionStore,
  selectLatestFileWriteSeq,
  selectLiveActivity,
  selectRunSettledSeq,
  selectStreamingMessages,
  useChatSessionStore,
  useChatSessionStoreApi,
} from "../chat-session-store";

function env<T extends AgentEventEnvelope["content"]>(
  sessionId: string,
  seq: number,
  type: T["type"],
  content: T,
): AgentEventEnvelope {
  return {
    id: `e-${seq}`,
    sessionId,
    seq,
    role: type === "message" ? "assistant" : type === "tool_result" ? "tool" : "system",
    messageType: type,
    content,
    parentId: null,
    subagentId: null,
    createdAt: new Date().toISOString(),
  };
}

afterEach(() => {
  useChatSessionStore.getState().reset();
  __resetAllWatermarksForTest();
});

describe("chat-session-store", () => {
  it("setSessionId shows empty state when switching to an unseen session", () => {
    useChatSessionStore.getState().setSessionId("A");
    useChatSessionStore
      .getState()
      .appendEnvelope(env("A", 1, "message", { type: "message", role: "assistant", text: "x" }));
    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
    useChatSessionStore.getState().setSessionId("B");
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
    expect(useChatSessionStore.getState().runSettledSeq).toBe(0);
  });

  it("tracks boot-note delivery origin by session and turn without leaking across sessions", () => {
    const store = useChatSessionStore.getState();
    const note = env("A", 2, "boot_note", {
      type: "boot_note",
      kind: "instant_read",
      text: "A launch page — got it.",
      turnId: "turn-1",
    });

    store.setSessionId("A");
    store.recordInstantReadDelivery(note, "live");
    expect(useChatSessionStore.getState().instantReadDeliveries.get(instantReadKey("A", "turn-1"))).toEqual({
      envelopeId: "e-2",
      origin: "live",
      dismissed: false,
    });

    store.setSessionId("B");
    expect(useChatSessionStore.getState().instantReadDeliveries.size).toBe(0);
    store.setSessionId("A");
    expect(useChatSessionStore.getState().instantReadDeliveries.size).toBe(0);
  });

  it("durably dismisses a live Instant Read on the first message delta across reconnect reset", () => {
    const store = useChatSessionStore.getState();
    const user = env("A", 1, "message", { type: "message", role: "user", text: "Build it" });
    const note = env("A", 2, "boot_note", {
      type: "boot_note",
      kind: "instant_read",
      text: "A focused build request — got it.",
      turnId: user.id,
    });

    store.setSessionId("A");
    store.appendEnvelopes([user, note]);
    store.recordInstantReadDelivery(note, "live");
    store.appendMessageDelta({
      type: "message.delta",
      sessionId: "A",
      messageId: "provider-message-1",
      textDelta: "H",
    });

    expect(useChatSessionStore.getState().instantReadDeliveries.get(instantReadKey("A", user.id))?.dismissed).toBe(
      true,
    );

    store.clearMessageDeltas("A");
    expect(useChatSessionStore.getState().streamingMessages.size).toBe(0);
    expect(useChatSessionStore.getState().instantReadDeliveries.get(instantReadKey("A", user.id))?.dismissed).toBe(
      true,
    );
  });

  it("restores a cached transcript when switching back to a previously-viewed session", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(env("A", 1, "message", { type: "message", role: "assistant", text: "from A" }));
    store.appendEnvelope(env("A", 2, "lifecycle", { type: "lifecycle", status: "idle" }));

    store.setSessionId("B"); // unseen → empty
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);

    store.setSessionId("A"); // warm cache hit → restored instantly, no replay needed
    const restored = useChatSessionStore.getState();
    expect(restored.envelopes.map((e) => e.seq)).toEqual([1, 2]);
    expect(restored.runSettledSeq).toBe(2);
    expect((restored.envelopes[0]?.content as { text: string }).text).toBe("from A");
  });

  it("retains the logical request key and send clock with the cached user message", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.rememberSentRequest("message-1", {
      idempotencyKey: "logical-request-1",
      sentAtMs: 123_000,
    });

    store.setSessionId("B");
    expect(useChatSessionStore.getState().sentRequests.size).toBe(0);
    store.setSessionId("A");

    expect(useChatSessionStore.getState().sentRequests.get("message-1")).toEqual({
      idempotencyKey: "logical-request-1",
      sentAtMs: 123_000,
    });
  });

  it("evicts the least-recently-used session beyond the cache limit", () => {
    const store = useChatSessionStore.getState();
    // Open LIMIT+1 distinct sessions, each with one envelope. The first opened
    // (s0) is the LRU victim once we exceed the cap.
    for (let i = 0; i <= SESSION_CACHE_LIMIT; i++) {
      store.setSessionId(`s${i}`);
      store.appendEnvelope(env(`s${i}`, 1, "message", { type: "message", role: "assistant", text: `m${i}` }));
    }
    store.setSessionId("s0"); // evicted → empty
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
    store.setSessionId("s1"); // still warm → restored
    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
  });

  it("does not let an envelope dispatched while on another session corrupt a cached transcript", () => {
    // Adversarial regression: rapid A→B switch. A stray envelope for A that
    // arrives while the store is on B must be ignored (sessionId mismatch) and
    // must NOT mutate A's cached transcript. Switching back to A restores the
    // exact transcript captured during A's visit — the SSE replay reconciles
    // anything newer.
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(env("A", 1, "message", { type: "message", role: "assistant", text: "A1" }));

    store.setSessionId("B");
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);

    // Late envelope for A while the live session is B → skipped, B untouched.
    store.appendEnvelope(env("A", 2, "message", { type: "message", role: "assistant", text: "A2-late" }));
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
    expect(useChatSessionStore.getState().sessionId).toBe("B");

    store.setSessionId("A");
    // A's cache holds exactly what was captured during its visit — not the stray.
    expect(useChatSessionStore.getState().envelopes.map((e) => e.seq)).toEqual([1]);
  });

  it("reset clears the session cache", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(env("A", 1, "message", { type: "message", role: "assistant", text: "x" }));
    store.reset();
    store.setSessionId("A"); // cache was cleared → starts empty
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
  });

  it("setSessionId preserves state when the session is unchanged", () => {
    useChatSessionStore.getState().setSessionId("S");
    useChatSessionStore
      .getState()
      .appendEnvelope(env("S", 1, "message", { type: "message", role: "assistant", text: "x" }));
    useChatSessionStore.getState().setSessionId("S");

    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
  });

  it("appendEnvelope maintains seq order", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope(env("S", 3, "message", { type: "message", role: "assistant", text: "c" }));
    s.appendEnvelope(env("S", 1, "message", { type: "message", role: "assistant", text: "a" }));
    s.appendEnvelope(env("S", 2, "message", { type: "message", role: "assistant", text: "b" }));
    expect(useChatSessionStore.getState().envelopes.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("duplicate seq is a no-op", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope(env("S", 1, "message", { type: "message", role: "assistant", text: "a" }));
    s.appendEnvelope(env("S", 1, "message", { type: "message", role: "assistant", text: "duplicate" }));
    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
    expect((useChatSessionStore.getState().envelopes[0]?.content as { text: string }).text).toBe("a");
  });

  it("replaces a local pending user message when the persisted envelope arrives", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope({
      ...env("S", 1.5, "message", { type: "message", role: "user", text: "follow up" }),
      id: "message-1",
    });
    s.appendEnvelope({
      ...env("S", 4, "message", { type: "message", role: "user", text: "follow up" }),
      id: "message-1",
    });

    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
    expect(useChatSessionStore.getState().envelopes[0]?.seq).toBe(4);
  });

  // Issue #2007: a second status producer here is what let the transcript
  // disagree with the header badge. Lifecycle envelopes still drive
  // `runSettledSeq`, but the visible status is resolved outside this store.
  it("keeps no status slice of its own while still tracking the settled run", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "running" }));
    expect(useChatSessionStore.getState().runSettledSeq).toBe(0);
    s.appendEnvelope(env("S", 2, "lifecycle", { type: "lifecycle", status: "idle" }));
    expect(useChatSessionStore.getState().runSettledSeq).toBe(2);
    expect(Object.keys(useChatSessionStore.getState())).not.toContain("status");
  });

  it("file_write envelopes update the files Map keyed by path", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope(
      env("S", 1, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 10,
        mimeType: "text/html",
        deletedAt: null,
      }),
    );
    s.appendEnvelope(
      env("S", 2, "file_write", {
        type: "file_write",
        path: "design.md",
        size: 20,
        mimeType: "text/markdown",
        deletedAt: null,
      }),
    );
    s.appendEnvelope(
      env("S", 3, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 99,
        mimeType: "text/html",
        deletedAt: null,
      }),
    );
    const files = useChatSessionStore.getState().files;
    expect(files.size).toBe(2);
    expect(files.get("index.html")?.size).toBe(99); // latest seq wins
    expect(files.get("design.md")?.size).toBe(20);
  });

  it("selectLatestFileWriteSeq returns the latest file_write envelope seq", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope(env("S", 1, "message", { type: "message", role: "assistant", text: "starting" }));
    s.appendEnvelope(
      env("S", 2, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 10,
        mimeType: "text/html",
        deletedAt: null,
      }),
    );
    s.appendEnvelope(
      env("S", 5, "file_write", {
        type: "file_write",
        path: "assets/logo.svg",
        size: 20,
        mimeType: "image/svg+xml",
        deletedAt: null,
      }),
    );
    s.appendEnvelope(env("S", 7, "lifecycle", { type: "lifecycle", status: "running" }));

    expect(selectLatestFileWriteSeq(useChatSessionStore.getState())).toBe(5);
  });

  it("envelope from a different session is ignored", () => {
    useChatSessionStore.getState().setSessionId("A");
    useChatSessionStore
      .getState()
      .appendEnvelope(env("B", 1, "message", { type: "message", role: "assistant", text: "x" }));
    expect(useChatSessionStore.getState().envelopes).toHaveLength(0);
  });

  it("appendEnvelopes is the batched form of appendEnvelope", () => {
    useChatSessionStore.getState().setSessionId("S");
    const batch = [
      env("S", 1, "message", { type: "message", role: "assistant", text: "a" }),
      env("S", 2, "thinking", { type: "thinking", text: "..." }),
      env("S", 3, "lifecycle", { type: "lifecycle", status: "idle" }),
    ];
    useChatSessionStore.getState().appendEnvelopes(batch);
    expect(useChatSessionStore.getState().envelopes).toHaveLength(3);
    expect(useChatSessionStore.getState().runSettledSeq).toBe(3);
  });

  it("appends in-order tail envelopes (fast path) keeping seq order and files", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope(env("S", 1, "message", { type: "message", role: "assistant", text: "a" }));

    s.appendEnvelopes([
      env("S", 2, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 50,
        mimeType: "text/html",
        deletedAt: null,
      }),
      env("S", 3, "tool_use", { type: "tool_use", toolName: "Read", toolUseId: "tu1", input: { path: "x" } }),
      env("S", 4, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);

    const state = useChatSessionStore.getState();
    expect(state.envelopes.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(state.files.get("index.html")?.size).toBe(50);
  });

  it("appendEnvelopes preserves replay dedupe and local message replacement in one batch", () => {
    useChatSessionStore.getState().setSessionId("S");
    const s = useChatSessionStore.getState();
    s.appendEnvelope({
      ...env("S", 1.5, "message", { type: "message", role: "user", text: "local draft" }),
      id: "message-1",
    });
    s.appendEnvelope(env("S", 2, "message", { type: "message", role: "assistant", text: "kept" }));

    s.appendEnvelopes([
      env("other", 1, "message", { type: "message", role: "assistant", text: "ignored" }),
      { ...env("S", 4, "message", { type: "message", role: "user", text: "persisted draft" }), id: "message-1" },
      env("S", 2, "message", { type: "message", role: "assistant", text: "duplicate seq ignored" }),
      env("S", 3, "lifecycle", { type: "lifecycle", status: "idle" }),
    ]);

    expect(useChatSessionStore.getState().envelopes.map((envelope) => envelope.seq)).toEqual([2, 3, 4]);
    expect(
      useChatSessionStore
        .getState()
        .envelopes.map((envelope) =>
          envelope.content.type === "message" ? envelope.content.text : envelope.content.type,
        ),
    ).toEqual(["kept", "lifecycle", "persisted draft"]);
    expect(useChatSessionStore.getState().runSettledSeq).toBe(3);
  });

  it("replaceSessionEnvelopes swaps the transcript and recomputed files for the active session", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelopes([
      env("S", 1, "message", { type: "message", role: "user", text: "keep" }),
      env("S", 2, "message", { type: "message", role: "assistant", text: "drop" }),
      env("S", 3, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 50,
        mimeType: "text/html",
        deletedAt: null,
      }),
    ]);

    store.replaceSessionEnvelopes("S", [env("S", 1, "message", { type: "message", role: "user", text: "keep" })]);

    const state = useChatSessionStore.getState();
    expect(state.envelopes.map((e) => e.seq)).toEqual([1]);
    // The dropped file_write must no longer be derived into the files Map.
    expect(state.files.size).toBe(0);
  });

  it("replaceSessionEnvelopes is a no-op when targeting a non-active session", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(env("A", 1, "message", { type: "message", role: "assistant", text: "A1" }));

    store.replaceSessionEnvelopes("B", [env("B", 1, "message", { type: "message", role: "assistant", text: "B1" })]);

    const state = useChatSessionStore.getState();
    expect(state.sessionId).toBe("A");
    expect(state.envelopes.map((e) => e.content.type === "message" && e.content.text)).toEqual(["A1"]);
  });

  it("replaceSessionEnvelopes writes through the cache so a revisit restores the truncated transcript", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelopes([
      env("S", 1, "message", { type: "message", role: "user", text: "keep" }),
      env("S", 2, "message", { type: "message", role: "assistant", text: "drop" }),
    ]);
    store.replaceSessionEnvelopes("S", [env("S", 1, "message", { type: "message", role: "user", text: "keep" })]);

    store.setSessionId("other"); // leave S
    store.setSessionId("S"); // warm cache hit → restored from the replaced (truncated) state
    expect(useChatSessionStore.getState().envelopes.map((e) => e.seq)).toEqual([1]);
  });

  it("replaceSessionEnvelopes clears a settled run the replaced transcript no longer contains", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "idle" }));
    expect(useChatSessionStore.getState().runSettledSeq).toBe(1);
    store.replaceSessionEnvelopes("S", [env("S", 1, "message", { type: "message", role: "user", text: "keep" })]);
    expect(useChatSessionStore.getState().runSettledSeq).toBe(0);
  });

  it("accumulates deltas, lets the full message supersede them, and does not duplicate text on replay", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    const callbacks = {
      onMessageDelta: store.appendMessageDelta,
      onMessage: store.appendEnvelope,
    };
    const dispatchState = createDispatchState();
    const watermark = openSeqWatermark("chat:S");

    dispatchAgentEvent(
      dispatchState,
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        sessionId: "S",
        messageId: "provider-message-1",
        textDelta: "Hel",
      },
      callbacks,
    );
    dispatchAgentEvent(
      dispatchState,
      {
        type: AGENT_MESSAGE_DELTA_EVENT,
        sessionId: "S",
        messageId: "provider-message-1",
        textDelta: "lo",
      },
      callbacks,
    );
    expect(selectStreamingMessages(useChatSessionStore.getState()).get("provider-message-1")).toBe("Hello");

    const full = {
      ...env("S", 7, "message", {
        type: "message",
        role: "assistant",
        text: "Hello",
        messageId: "provider-message-1",
      }),
      id: "durable-message-1",
    };
    if (watermark.advance(full.seq)) {
      dispatchAgentEvent(dispatchState, full, callbacks);
    }

    expect(selectStreamingMessages(useChatSessionStore.getState()).size).toBe(0);
    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
    expect(useChatSessionStore.getState().envelopes[0]?.content).toMatchObject({ text: "Hello" });

    // Reconnect replay sends the durable envelope again. The seq watermark
    // drops it before dispatch, so neither transcript nor text is duplicated.
    if (watermark.advance(full.seq)) {
      dispatchAgentEvent(dispatchState, full, callbacks);
    }
    expect(useChatSessionStore.getState().envelopes).toHaveLength(1);
    expect(
      useChatSessionStore
        .getState()
        .envelopes.filter((envelope) => envelope.content.type === "message")
        .map((envelope) => (envelope.content.type === "message" ? envelope.content.text : ""))
        .join(""),
    ).toBe("Hello");
  });
});

describe("chat-session-store runSettledSeq (completion-driven refresh trigger)", () => {
  it("stays 0 while the run has never settled", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "queued" }));
    store.appendEnvelope(env("S", 2, "lifecycle", { type: "lifecycle", status: "running" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(0);
  });

  it("advances to the seq of a terminal lifecycle (idle)", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "running" }));
    store.appendEnvelope(
      env("S", 2, "file_write", {
        type: "file_write",
        path: "index.html",
        size: 10,
        mimeType: "text/html",
        deletedAt: null,
      }),
    );
    store.appendEnvelope(env("S", 3, "lifecycle", { type: "lifecycle", status: "idle" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(3);
  });

  it("counts error and interrupted as settled", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "error" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(1);
    store.appendEnvelope(env("S", 2, "lifecycle", { type: "lifecycle", status: "interrupted" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(2);
  });

  it("does NOT settle on awaiting_user (mid-run pause)", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "running" }));
    store.appendEnvelope(env("S", 2, "lifecycle", { type: "lifecycle", status: "awaiting_user" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(0);
  });

  it("re-advances when a follow-up run settles again", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    store.appendEnvelope(env("S", 1, "lifecycle", { type: "lifecycle", status: "idle" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(1);
    // follow-up edit: run goes running then settles idle again at a higher seq
    store.appendEnvelope(env("S", 2, "lifecycle", { type: "lifecycle", status: "running" }));
    store.appendEnvelope(env("S", 3, "lifecycle", { type: "lifecycle", status: "idle" }));
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(3);
  });

  it("is restored from the warm transcript cache on revisit", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(env("A", 1, "lifecycle", { type: "lifecycle", status: "idle" }));
    store.setSessionId("B");
    store.setSessionId("A");
    expect(selectRunSettledSeq(useChatSessionStore.getState())).toBe(1);
  });
});

describe("chat-session-store with a second subscriber of the same chat", () => {
  it("keeps the reply streaming now when an old settled run is replayed", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("S");
    const settled = env("S", 3, "lifecycle", { type: "lifecycle", status: "idle" });
    const running = env("S", 4, "lifecycle", { type: "lifecycle", status: "running" });
    store.appendEnvelopes([settled, running]);
    store.appendMessageDelta({ type: AGENT_MESSAGE_DELTA_EVENT, sessionId: "S", messageId: "m-2", textDelta: "Stre" });
    store.appendMessageDelta({ type: AGENT_MESSAGE_DELTA_EVENT, sessionId: "S", messageId: "m-2", textDelta: "aming" });

    // A twin page's stream replays history from seq 0 into the same store.
    store.appendEnvelopes([settled]);
    store.appendEnvelope(settled);
    store.appendEnvelopes([settled, running]);

    expect(selectStreamingMessages(useChatSessionStore.getState()).get("m-2")).toBe("Streaming");
    // A settle the store had not seen yet still clears it.
    store.appendEnvelope(env("S", 5, "lifecycle", { type: "lifecycle", status: "idle" }));
    expect(selectStreamingMessages(useChatSessionStore.getState()).size).toBe(0);
  });

  it("never turns a live Instant Read back into replay, nor revives a dismissed one", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    const note = env("A", 2, "boot_note", {
      type: "boot_note",
      kind: "instant_read",
      text: "A launch page — got it.",
      turnId: "turn-1",
    });
    store.appendEnvelopes([note]);
    store.recordInstantReadDelivery(note, "live");
    store.recordInstantReadDelivery(note, "replay");
    expect(useChatSessionStore.getState().instantReadDeliveries.get(instantReadKey("A", "turn-1"))).toEqual({
      envelopeId: "e-2",
      origin: "live",
      dismissed: false,
    });

    store.appendMessageDelta({ type: AGENT_MESSAGE_DELTA_EVENT, sessionId: "A", messageId: "m", textDelta: "H" });
    store.recordInstantReadDelivery(note, "live");
    expect(useChatSessionStore.getState().instantReadDeliveries.get(instantReadKey("A", "turn-1"))?.dismissed).toBe(
      true,
    );
  });
});

describe("chat-session-store scopes", () => {
  it("gives each chat its own store and shares one between pages of the same chat", async () => {
    const { parseHTML } = await import("linkedom");
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const seen: Record<string, string | null> = {};
    function Probe({ name }: { name: string }) {
      seen[name] = useChatSessionStore((state) => state.sessionId);
      return null;
    }
    const scoped = (key: string, name: string) =>
      createElement(ChatSessionScope, { key: name, scopeKey: key, children: createElement(Probe, { name }) });
    const root = createRoot(container as unknown as HTMLElement);
    await act(async () => {
      root.render([scoped("task-a", "chat-a"), scoped("task-a", "preview-a"), scoped("task-b", "chat-b")]);
    });
    await act(async () => {
      scopedChatSessionStore("task-a")?.getState().setSessionId("session-a");
      scopedChatSessionStore("task-b")?.getState().setSessionId("session-b");
    });
    expect(seen).toEqual({ "chat-a": "session-a", "preview-a": "session-a", "chat-b": "session-b" });
    expect(useChatSessionStore.getState().sessionId).toBeNull();

    // Access loss for one chat forgets that chat's live state only.
    await act(async () => resetChatSessionStores("task-a"));
    expect(seen).toEqual({ "chat-a": null, "preview-a": null, "chat-b": "session-b" });
    await act(async () => root.unmount());
  });

  it("keeps a hidden chat's store through eviction, and a new page of that chat shares it", async () => {
    const { parseHTML } = await import("linkedom");
    const { act, Activity, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
    Object.assign(globalThis, { document, window, HTMLElement: window.HTMLElement });
    const container = document.getElementById("root");
    if (!container) throw new Error("missing root");
    const stores: Record<string, unknown> = {};
    function Probe({ name }: { name: string }) {
      stores[name] = useChatSessionStoreApi();
      return null;
    }
    const scoped = (key: string, name: string) =>
      createElement(ChatSessionScope, { key: name, scopeKey: key, children: createElement(Probe, { name }) });
    const root = createRoot(container as unknown as HTMLElement);
    const render = (hidden: boolean, others: number, second: boolean) =>
      root.render([
        createElement(Activity, { key: "a", mode: hidden ? "hidden" : "visible" }, scoped("task-kept", "chat")),
        ...Array.from({ length: others }, (_, index) => scoped(`task-other-${index}`, `other-${index}`)),
        ...(second ? [scoped("task-kept", "preview")] : []),
      ]);
    await act(async () => render(false, 0, false));
    const original = stores.chat;
    // Hidden, the chat holds nothing; many other chats come and go past the cache's size.
    await act(async () => render(true, 0, false));
    await act(async () => render(true, 20, false));
    await act(async () => render(true, 0, false));
    await act(async () => render(false, 0, true));
    expect(stores.chat).toBe(original);
    expect(stores.preview).toBe(original);
    expect(scopedChatSessionStore("task-kept")).toBe(original);
    await act(async () => root.unmount());
  });
});

describe("chat-session-store live activity", () => {
  /** A root user message: the turn it starts is named by its id (`e-<seq>`). */
  const userTurn = (sessionId: string, seq: number) =>
    env(sessionId, seq, "message", { type: "message", role: "user", text: `turn ${seq}` });

  it("holds the live phase for the active session only and keeps it across a stream reset", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(userTurn("A", 1));
    store.setLiveActivity({ type: "agent.activity", sessionId: "B", turnId: "e-1", phase: "thinking" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();

    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "thinking" });
    const thinking = selectLiveActivity(useChatSessionStore.getState());
    expect(thinking).toEqual({ phase: "thinking" });
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "thinking" });
    // The same phase again is not a change: the state object is kept.
    expect(selectLiveActivity(useChatSessionStore.getState())).toBe(thinking);

    // A reconnect clears streamed text, never the phase: the broker does not repeat it.
    store.clearMessageDeltas("A");
    expect(selectLiveActivity(useChatSessionStore.getState())).toBe(thinking);
  });

  it("a delayed phase from the previous turn never paints the next turn", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelopes([userTurn("A", 1), env("A", 2, "lifecycle", { type: "lifecycle", status: "idle" })]);
    // Turn 2 starts; then turn 1's broker tee, trailing its finished reply, reports a tool.
    store.appendEnvelopes([userTurn("A", 3), env("A", 4, "lifecycle", { type: "lifecycle", status: "running" })]);
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Bash" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();

    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-3", phase: "thinking" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toEqual({ phase: "thinking" });
  });

  it("a question-resume turn's phases land; an earlier turn's stay out", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    const answer = env("A", 4, "agent_answer", {
      type: "agent_answer",
      questionId: "q-1",
      selectedOptionIds: [],
      selectedOptions: [],
      text: "Blue",
    });
    store.appendEnvelopes([
      userTurn("A", 0),
      env("A", 1, "lifecycle", { type: "lifecycle", status: "idle" }),
      userTurn("A", 2),
      env("A", 3, "lifecycle", { type: "lifecycle", status: "idle" }),
      answer,
      env("A", 5, "lifecycle", { type: "lifecycle", status: "running" }),
    ]);
    // A turn before the asking one is refused outright.
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-0", phase: "thinking" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();
    // The resumed turn runs under the answer's id.
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-4", phase: "thinking" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toEqual({ phase: "thinking" });
  });

  it("an answer taken while the turn is live keeps that turn's phases", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelopes([
      userTurn("A", 1),
      env("A", 2, "lifecycle", { type: "lifecycle", status: "running" }),
      env("A", 3, "agent_answer", {
        type: "agent_answer",
        questionId: "q-1",
        selectedOptionIds: [],
        selectedOptions: [],
        text: "Blue",
      }),
    ]);
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Read" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toMatchObject({ phase: "tool", toolName: "Read" });
  });

  it("keeps a started tool through the thinking row the CLI writes just after it, then clears on the tool row", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelopes([userTurn("A", 1), env("A", 2, "lifecycle", { type: "lifecycle", status: "running" })]);
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Write" });
    store.appendEnvelope(env("A", 3, "thinking", { type: "thinking", text: "Plan the page" }));
    expect(selectLiveActivity(useChatSessionStore.getState())).toMatchObject({ phase: "tool", toolName: "Write" });

    store.appendEnvelope(
      env("A", 4, "tool_use", { type: "tool_use", toolName: "Write", toolUseId: "toolu_1", input: {} }),
    );
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();
  });

  it("text that lands well after a tool started is newer than the tool and clears its phase", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelopes([userTurn("A", 1), env("A", 2, "lifecycle", { type: "lifecycle", status: "running" })]);
    // The tool's start reached this page 5 s ago; its durable rows never came (a cut stream).
    store.setLiveActivity(
      { type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Write" },
      Date.now() - 5_000,
    );
    store.appendEnvelope(env("A", 3, "message", { type: "message", role: "assistant", text: "Done" }));
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();
  });

  it("text written just before a tool, landing right after the tool started, keeps the tool's phase", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelopes([userTurn("A", 1), env("A", 2, "lifecycle", { type: "lifecycle", status: "running" })]);
    store.setLiveActivity(
      { type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Write" },
      Date.now() - 10,
    );
    store.appendEnvelope(
      env("A", 3, "message", { type: "message", role: "assistant", text: "Creating the file now." }),
    );
    expect(selectLiveActivity(useChatSessionStore.getState())).toMatchObject({ phase: "tool", toolName: "Write" });
  });

  it("a second start of the same tool restarts its grace window", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelopes([userTurn("A", 1), env("A", 2, "lifecycle", { type: "lifecycle", status: "running" })]);
    const write = { type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Write" } as const;
    store.setLiveActivity(write, Date.now() - 5_000);
    store.setLiveActivity(write, Date.now() - 10);
    store.appendEnvelope(
      env("A", 3, "message", { type: "message", role: "assistant", text: "Writing the second file." }),
    );
    expect(selectLiveActivity(useChatSessionStore.getState())).toMatchObject({ phase: "tool", toolName: "Write" });
  });

  it("refuses a phase while no turn has started", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "thinking" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();
  });

  it("is settled by newly accepted durable rows: ready on provider init, cleared by the persisted block", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    const init = env("A", 2, "lifecycle", {
      type: "lifecycle",
      status: "running",
      providerInit: { provider: "claude", toolCount: 3, toolNames: [], mcpServerCount: 0, mcpServerNames: [] },
    });
    store.appendEnvelopes([userTurn("A", 1), init]);
    expect(selectLiveActivity(useChatSessionStore.getState())).toEqual({ phase: "ready" });

    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "tool", toolName: "Write" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toMatchObject({ phase: "tool", toolName: "Write" });

    // A replayed row the store already holds settles nothing.
    store.appendEnvelopes([init]);
    expect(selectLiveActivity(useChatSessionStore.getState())).toMatchObject({ phase: "tool", toolName: "Write" });

    store.appendEnvelope(
      env("A", 3, "tool_use", { type: "tool_use", toolName: "Write", toolUseId: "toolu_1", input: {} }),
    );
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();
  });

  it("is never cached: switching sessions and back starts with no live phase", () => {
    const store = useChatSessionStore.getState();
    store.setSessionId("A");
    store.appendEnvelope(userTurn("A", 1));
    store.setLiveActivity({ type: "agent.activity", sessionId: "A", turnId: "e-1", phase: "thinking" });
    expect(selectLiveActivity(useChatSessionStore.getState())).toEqual({ phase: "thinking" });
    store.setSessionId("B");
    store.setSessionId("A");
    expect(selectLiveActivity(useChatSessionStore.getState())).toBeNull();
  });
});
