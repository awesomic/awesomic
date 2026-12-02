import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";
import {
  AGENT_ACTIVITY_EVENT,
  AGENT_MESSAGE_DELTA_EVENT,
  AGENT_SESSION_KEEPALIVE_EVENT,
  type AgentActivityEvent,
} from "../../api/agent-session";
import { useMessageResultStore } from "../../stores/message-result-store";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";
import {
  AgentSessionProvider,
  EVENT_STREAM_SILENT_STALE_MS,
  MAX_CONSECUTIVE_STREAM_FAILURES,
  SILENT_STREAM_CHECK_INTERVAL_MS,
  STREAM_STATUS_PROBE_TIMEOUT_MS,
  useAgentSession,
} from "../AgentSessionProvider";
import {
  advanceReconnect,
  agentSessionTestState,
  bootNoteEnvelope,
  enableFakeTimers,
  FakeEventSource,
  LiveActivityProbe,
  LONG_AWAY_MS,
  lifecycleEnvelope,
  messageEnvelope,
  ResumeFailureProbe,
  SessionStatusProbe,
  setupDom,
  type TestEnvelope,
} from "./agent-session-provider-test-kit";

// A reconnect reads the stored results back (see `reconcileMessageResults`); every test that reconnects
// gets an empty page unless it installs its own response.
const realFetch = globalThis.fetch;
beforeEach(() => {
  installStoragePolyfills();
  globalThis.fetch = mock(() =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({ messages: [], next_from_seq: null }),
    } as Response),
  ) as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("AgentSessionProvider replay resume", () => {
  test("marks buffered boot notes as replay and post-replay boot notes as live", async () => {
    const { root } = setupDom();
    const origins: string[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onBootNote: (_envelope, _payload, metadata) => origins.push(metadata.origin) }}
          sseUrlBuilder={() => "/events"}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(bootNoteEnvelope(2)),
          lastEventId: "2",
        }),
      );
      source.emit("replay_complete");
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(bootNoteEnvelope(3)),
          lastEventId: "3",
        }),
      );
    });

    expect(origins).toEqual(["replay", "live"]);
  });

  test("applies an Instant Read note that lands below rows already applied, once", async () => {
    const { root } = setupDom();
    const notes: number[] = [];
    const lifecycles: number[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{
            onBootNote: (envelope) => notes.push(envelope.seq),
            onLifecycle: (envelope) => lifecycles.push(envelope.seq),
          }}
          sseUrlBuilder={() => "/events"}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    const emit = (envelope: Record<string, unknown>) =>
      source.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(envelope), lastEventId: String(envelope.seq) }),
      );
    await act(async () => {
      source.emit("replay_complete");
      // The turn's rows start above the slot the worker kept for the note (3).
      emit(lifecycleEnvelope(4, "running"));
      emit(lifecycleEnvelope(5, "running"));
      emit(bootNoteEnvelope(3));
      // The same note again (another delivery) and an old ordinary row stay dropped.
      emit(bootNoteEnvelope(3));
      emit(lifecycleEnvelope(4, "running"));
    });

    expect(lifecycles).toEqual([4, 5]);
    expect(notes).toEqual([3]);
  });

  test("validates and dispatches named message.delta events without a sequence number", async () => {
    const { root } = setupDom();
    const deltas: string[] = [];
    const resets: string[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{
            onMessageDelta: (event) => deltas.push(event.textDelta),
            onMessageDeltaReset: (sessionId) => resets.push(sessionId),
          }}
          sseUrlBuilder={() => "/events"}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    const deltaEvent = new MessageEvent(AGENT_MESSAGE_DELTA_EVENT, {
      data: JSON.stringify({
        type: AGENT_MESSAGE_DELTA_EVENT,
        session_id: "00000000-0000-4000-8000-000000000001",
        message_id: "provider-message-1",
        text_delta: "Hello",
      }),
    });
    await act(async () => {
      source.emit(AGENT_MESSAGE_DELTA_EVENT, deltaEvent);
    });
    expect(deltas).toEqual([]);
    expect(resets).toEqual(["00000000-0000-4000-8000-000000000001"]);

    await act(async () => {
      source.emit("replay_complete");
      source.emit(AGENT_MESSAGE_DELTA_EVENT, deltaEvent);
    });

    expect(deltas).toEqual(["Hello"]);

    await act(async () => {
      source.emit("error");
    });
    expect(resets).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000001"]);
  });

  test("dispatches named agent.activity events only after replay and only for this session", async () => {
    const { root } = setupDom();
    const activity: AgentActivityEvent[] = [];
    const activityEvent = (sessionId: string, phase: string, toolName?: string) =>
      new MessageEvent(AGENT_ACTIVITY_EVENT, {
        data: JSON.stringify({
          type: AGENT_ACTIVITY_EVENT,
          session_id: sessionId,
          turn_id: "turn-1",
          phase,
          ...(toolName ? { tool_name: toolName } : {}),
        }),
      });

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onActivity: (event) => activity.push(event) }}
          sseUrlBuilder={() => "/events"}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit(AGENT_ACTIVITY_EVENT, activityEvent("00000000-0000-4000-8000-000000000001", "thinking"));
      source.emit("replay_complete");
      source.emit(AGENT_ACTIVITY_EVENT, activityEvent("00000000-0000-4000-8000-000000000002", "thinking"));
      source.emit(AGENT_ACTIVITY_EVENT, activityEvent("00000000-0000-4000-8000-000000000001", "writing"));
      source.emit(AGENT_ACTIVITY_EVENT, activityEvent("00000000-0000-4000-8000-000000000001", "tool", "Read"));
    });

    expect(activity).toEqual([
      {
        type: AGENT_ACTIVITY_EVENT,
        sessionId: "00000000-0000-4000-8000-000000000001",
        turnId: "turn-1",
        phase: "tool",
        toolName: "Read",
      },
    ]);
  });

  test("advances live activity only for an accepted message.delta after replay and session guards", async () => {
    const { root } = setupDom();
    const deltas: string[] = [];
    let getLastLiveActivityAt: (() => number) | null = null;
    const deltaEvent = (sessionId: string, textDelta: string) =>
      new MessageEvent(AGENT_MESSAGE_DELTA_EVENT, {
        data: JSON.stringify({
          type: AGENT_MESSAGE_DELTA_EVENT,
          session_id: sessionId,
          message_id: "provider-message-activity",
          text_delta: textDelta,
        }),
      });

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onMessageDelta: (event) => deltas.push(event.textDelta) }}
          sseUrlBuilder={() => "/events"}
        >
          <LiveActivityProbe capture={(getter) => (getLastLiveActivityAt = getter)} />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source || !getLastLiveActivityAt) throw new Error("missing activity test harness");
    expect(getLastLiveActivityAt()).toBe(0);

    await act(async () => {
      source.emit(AGENT_MESSAGE_DELTA_EVENT, deltaEvent("00000000-0000-4000-8000-000000000001", "ignored replay"));
      source.emit("replay_complete");
      source.emit(
        AGENT_MESSAGE_DELTA_EVENT,
        deltaEvent("00000000-0000-4000-8000-000000000002", "ignored wrong session"),
      );
    });

    expect(deltas).toEqual([]);
    expect(getLastLiveActivityAt()).toBe(0);

    const acceptedAfter = Date.now();
    await act(async () => {
      source.emit(AGENT_MESSAGE_DELTA_EVENT, deltaEvent("00000000-0000-4000-8000-000000000001", "accepted"));
    });

    expect(deltas).toEqual(["accepted"]);
    expect(getLastLiveActivityAt()).toBeGreaterThanOrEqual(acceptedAfter);
  });

  test("does not advance reconnect resume point for replay events until replay_complete dispatches them", async () => {
    const { root } = setupDom();
    const afterSeqs: number[] = [];
    const messages: TestEnvelope[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onMessage: (envelope) => messages.push(envelope) }}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => {
            afterSeqs.push(afterSeq);
            return `/events?after_seq=${afterSeq}`;
          }}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    expect(afterSeqs).toEqual([0]);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");

    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(messageEnvelope(7)),
          lastEventId: "7",
        }),
      );
    });

    expect(messages).toEqual([]);

    const timers = enableFakeTimers();
    await act(async () => {
      first.emit("error");
    });
    expect(first.closed).toBe(true);
    await advanceReconnect(timers);

    expect(afterSeqs).toEqual([0, 0]);
  });

  test("resumes from the highest flushed replay seq after replay_complete", async () => {
    const { root } = setupDom();
    const afterSeqs: number[] = [];
    const messages: TestEnvelope[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onMessage: (envelope) => messages.push(envelope) }}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => {
            afterSeqs.push(afterSeq);
            return `/events?after_seq=${afterSeq}`;
          }}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");

    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(messageEnvelope(7)),
          lastEventId: "7",
        }),
      );
      first.emit("replay_complete");
    });

    expect(messages.map((message) => message.seq)).toEqual([7]);

    const timers = enableFakeTimers();
    await act(async () => {
      first.emit("error");
    });
    await advanceReconnect(timers);

    expect(afterSeqs).toEqual([0, 7]);
  });

  test("reconnects an OPEN stream at once after more than 5 s away, from the applied seq, without a status probe", async () => {
    const { root } = setupDom();
    const afterSeqs: number[] = [];
    let probes = 0;
    let now = 1_000;
    Date.now = () => now;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => {
            afterSeqs.push(afterSeq);
            return `/events?after_seq=${afterSeq}`;
          }}
          resumeStatusProbe={() => {
            probes += 1;
            return null;
          }}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    first.readyState = FakeEventSource.OPEN;
    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(messageEnvelope(7)), lastEventId: "7" }),
      );
      first.emit("replay_complete");
      // A trip to the home screen: iOS can still leave this socket zombie-OPEN.
      agentSessionTestState.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += LONG_AWAY_MS;
      agentSessionTestState.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(afterSeqs).toEqual([0, 7]);
    expect(probes).toBe(0);
  });

  test("keeps a streaming reply's text through a return and never splices a gap into it", async () => {
    const { root } = setupDom();
    const deltas: string[] = [];
    const resets: string[] = [];
    const delta = (messageId: string, textDelta: string) =>
      new MessageEvent(AGENT_MESSAGE_DELTA_EVENT, {
        data: JSON.stringify({
          type: AGENT_MESSAGE_DELTA_EVENT,
          session_id: "00000000-0000-4000-8000-000000000001",
          message_id: messageId,
          text_delta: textDelta,
        }),
      });

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{
            onMessageDelta: (event) => deltas.push(`${event.messageId}:${event.textDelta}`),
            onMessageDeltaReset: (sessionId) => resets.push(sessionId),
          }}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit("replay_complete");
      first.emit(AGENT_MESSAGE_DELTA_EVENT, delta("reply-1", "Half a sen"));
      agentSessionTestState.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      agentSessionTestState.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing resumed event source");
    await act(async () => {
      second.emit("replay_complete");
      // Text sent while the stream was being replaced is gone; appending this would read "Half a sen the end".
      second.emit(AGENT_MESSAGE_DELTA_EVENT, delta("reply-1", " the end"));
      second.emit(AGENT_MESSAGE_DELTA_EVENT, delta("reply-2", "Fresh"));
    });

    // Only the first connect cleared previews; the kept text waits for the durable message.
    expect(resets).toHaveLength(1);
    expect(deltas).toEqual(["reply-1:Half a sen", "reply-2:Fresh"]);
  });

  describe("a short trip away", () => {
    const sessionId = "00000000-0000-4000-8000-000000000001";
    const delta = (textDelta: string) =>
      new MessageEvent(AGENT_MESSAGE_DELTA_EVENT, {
        data: JSON.stringify({
          type: AGENT_MESSAGE_DELTA_EVENT,
          session_id: sessionId,
          message_id: "reply-1",
          text_delta: textDelta,
        }),
      });

    async function renderOpenStream(deltas: string[] = []) {
      const { root } = setupDom();
      const clock = { now: 1_000 };
      Date.now = () => clock.now;
      await act(async () => {
        root.render(
          <AgentSessionProvider
            sessionId={sessionId}
            callbacks={{ onMessageDelta: (event) => deltas.push(event.textDelta) }}
            sseUrlBuilder={(_sessionId, _token, afterSeq) => `/events?after_seq=${afterSeq}`}
            resumeStatusProbe={() => null}
          >
            <div />
          </AgentSessionProvider>,
        );
      });
      const first = FakeEventSource.instances[0];
      if (!first) throw new Error("missing first event source");
      first.readyState = FakeEventSource.OPEN;
      await act(async () => {
        first.emit("open");
        first.emit("replay_complete");
      });
      return { clock, first };
    }

    async function flip(clock: { now: number }, awayMs: number, signal: "visibility" | "capacitor" = "visibility") {
      await act(async () => {
        if (signal === "visibility") {
          agentSessionTestState.visibilityState = "hidden";
          document.dispatchEvent(new Event("visibilitychange"));
        } else {
          document.dispatchEvent(new Event("pause"));
        }
        clock.now += awayMs;
        agentSessionTestState.visibilityState = "visible";
        document.dispatchEvent(new Event(signal === "visibility" ? "visibilitychange" : "resume"));
      });
    }

    test("keeps an open stream and its growing reply through a 1 s tab flip", async () => {
      const deltas: string[] = [];
      const { clock, first } = await renderOpenStream(deltas);
      await act(async () => {
        first.emit(AGENT_MESSAGE_DELTA_EVENT, delta("Half a sen"));
      });

      await flip(clock, 1_000);
      await act(async () => {
        first.emit(AGENT_MESSAGE_DELTA_EVENT, delta("tence"));
      });

      expect(FakeEventSource.instances).toHaveLength(1);
      expect(first.closed).toBe(false);
      expect(deltas).toEqual(["Half a sen", "tence"]);
    });

    test("reconnects an open stream after a 2 s trip when its last keepalive is 20 s old", async () => {
      const { clock, first } = await renderOpenStream();
      await act(async () => {
        first.emit(AGENT_SESSION_KEEPALIVE_EVENT);
      });
      clock.now += 18_000;

      await flip(clock, 2_000);

      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
    });

    test("keeps an open stream through a 2 s trip when a keepalive arrived just before it", async () => {
      const { clock, first } = await renderOpenStream();
      clock.now += 9_000;
      await act(async () => {
        first.emit(AGENT_SESSION_KEEPALIVE_EVENT);
      });

      await flip(clock, 2_000, "capacitor");

      expect(FakeEventSource.instances).toHaveLength(1);
    });

    test("reconnects on a Capacitor resume the web view never saw leave, once with its visible signal", async () => {
      const { first } = await renderOpenStream();
      await act(async () => {
        document.dispatchEvent(new Event("resume"));
        agentSessionTestState.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      });

      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
    });
  });

  test("reconnects at once when the network comes back instead of waiting out the backoff", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();
    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const source = FakeEventSource.instances.at(-1);
      await act(async () => {
        source?.emit("error");
      });
      if (attempt < 2) {
        await act(async () => {
          timers.advanceBy(timers.nextDelay() ?? 0);
        });
      }
    }
    expect(FakeEventSource.instances).toHaveLength(3);
    expect(timers.nextDelay()).toBe(12_000);

    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });

    expect(FakeEventSource.instances).toHaveLength(4);
    expect(FakeEventSource.instances[3]?.closed).toBe(false);
    expect(timers.nextDelay()).toBeNull();
  });

  test("reconnects from the applied seq when the page comes back from the back-forward cache", async () => {
    const { root } = setupDom();
    const afterSeqs: number[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => {
            afterSeqs.push(afterSeq);
            return `/events?after_seq=${afterSeq}`;
          }}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    first.readyState = FakeEventSource.OPEN;
    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(messageEnvelope(3)), lastEventId: "3" }),
      );
      first.emit("replay_complete");
      window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
    });

    expect(first.closed).toBe(true);
    expect(afterSeqs).toEqual([0, 3]);
  });

  test("does not open a second stream when an error probe settles after the user came back", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();
    let resolveProbe: (status: number | null) => void = () => {};

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() =>
            new Promise<number | null>((resolve) => {
              resolveProbe = resolve;
            })
          }
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit("error");
      agentSessionTestState.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      agentSessionTestState.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(FakeEventSource.instances).toHaveLength(2);

    await act(async () => {
      resolveProbe(200);
      await Promise.resolve();
      await Promise.resolve();
    });
    await advanceReconnect(timers);

    expect(FakeEventSource.instances).toHaveLength(2);
    expect(FakeEventSource.instances[1]?.closed).toBe(false);
  });

  describe("a visible chat whose open stream goes silent", () => {
    async function renderSilentStreamCase(probe: () => number | null | Promise<number | null> = () => null) {
      const { root } = setupDom();
      const timers = enableFakeTimers();
      const afterSeqs: number[] = [];
      const clock = { now: 1_000 };
      const failures: (string | null)[] = [];
      Date.now = () => clock.now;
      await act(async () => {
        root.render(
          <AgentSessionProvider
            sessionId="00000000-0000-4000-8000-000000000001"
            callbacks={{}}
            sseUrlBuilder={(_sessionId, _token, afterSeq) => {
              afterSeqs.push(afterSeq);
              return `/events?after_seq=${afterSeq}`;
            }}
            resumeStatusProbe={probe}
          >
            <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
          </AgentSessionProvider>,
        );
      });
      const first = FakeEventSource.instances[0];
      if (!first) throw new Error("missing first event source");
      first.readyState = FakeEventSource.OPEN;
      await act(async () => {
        first.emit("open");
        first.emit(
          "message",
          new MessageEvent("message", { data: JSON.stringify(messageEnvelope(7)), lastEventId: "7" }),
        );
        first.emit("replay_complete");
      });
      const wait = async (ms: number): Promise<void> => {
        await act(async () => {
          for (let elapsed = 0; elapsed < ms; elapsed += SILENT_STREAM_CHECK_INTERVAL_MS) {
            clock.now += SILENT_STREAM_CHECK_INTERVAL_MS;
            timers.advanceBy(SILENT_STREAM_CHECK_INTERVAL_MS);
          }
          await Promise.resolve();
        });
      };
      const advance = async (ms: number): Promise<void> => {
        await act(async () => {
          clock.now += ms;
          timers.advanceBy(ms);
          await Promise.resolve();
        });
      };
      return { first, afterSeqs, failures, wait, advance };
    }

    test("reconnects from the last seq once keepalives stop, with no error or visibility change", async () => {
      const { first, afterSeqs, wait } = await renderSilentStreamCase();
      await act(async () => first.emit("keepalive"));

      // A Wi-Fi to cellular handoff: the socket stays OPEN and nothing arrives.
      await wait(EVENT_STREAM_SILENT_STALE_MS + SILENT_STREAM_CHECK_INTERVAL_MS);

      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(afterSeqs).toEqual([0, 7]);
    });

    test("keeps a quiet chat on one stream while keepalives keep arriving", async () => {
      const { first, wait } = await renderSilentStreamCase();
      for (let tick = 0; tick < 6; tick += 1) {
        await act(async () => first.emit("keepalive"));
        await wait(10_000);
      }

      expect(first.closed).toBe(false);
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    test("never reconnects on silence from a server that sends no keepalive event", async () => {
      const { first, wait } = await renderSilentStreamCase();

      await wait(EVENT_STREAM_SILENT_STALE_MS * 3);

      expect(first.closed).toBe(false);
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    test("leaves a hidden chat to the foreground rule", async () => {
      const { first, wait } = await renderSilentStreamCase();
      await act(async () => {
        first.emit("keepalive");
        agentSessionTestState.visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
      });

      await wait(EVENT_STREAM_SILENT_STALE_MS * 2);

      expect(first.closed).toBe(false);
      expect(FakeEventSource.instances).toHaveLength(1);
    });

    test("stops and says why when the silent chat's sign-in expired", async () => {
      const { first, failures, wait } = await renderSilentStreamCase(() => 401);
      await act(async () => first.emit("keepalive"));

      await wait(EVENT_STREAM_SILENT_STALE_MS + SILENT_STREAM_CHECK_INTERVAL_MS);
      const second = FakeEventSource.instances[1];
      if (!second) throw new Error("missing reconnected event source");
      await act(async () => second.emit("error"));

      expect(first.closed).toBe(true);
      expect(second.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(failures.at(-1)).toBe("auth_expired");
    });
  });

  test("reconnects a non-OPEN stream immediately on foreground without double-connecting", async () => {
    const { root } = setupDom();
    let now = 1_000;
    Date.now = () => now;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      agentSessionTestState.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += 1;
      agentSessionTestState.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  test("ignores a delayed error probe after the user switches chats", async () => {
    const { root } = setupDom();
    const failures: Array<string | null> = [];
    let resolveProbe: ((status: number | null) => void) | null = null;
    const resumeStatusProbe = () =>
      new Promise<number | null>((resolve) => {
        resolveProbe = resolve;
      });

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={resumeStatusProbe}
        >
          <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit("error");
    });
    expect(resolveProbe).not.toBeNull();

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000002"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={resumeStatusProbe}
        >
          <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
        </AgentSessionProvider>,
      );
    });

    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing second event source");
    expect(first.closed).toBe(true);

    await act(async () => {
      resolveProbe?.(401);
      await Promise.resolve();
    });

    expect(second.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(2);
    expect(failures.at(-1)).toBeNull();
  });

  test("keeps retrying when an error status probe never settles", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => new Promise<number | null>(() => {})}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit("error");
    });

    expect(FakeEventSource.instances).toHaveLength(1);
    await act(async () => {
      timers.advanceBy(STREAM_STATUS_PROBE_TIMEOUT_MS);
      await Promise.resolve();
    });
    await advanceReconnect(timers);

    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  for (const [status, expectedFailure] of [
    [401, "auth_expired"],
    [404, "chat_ended"],
  ] as const) {
    test(`tells a returning user ${expectedFailure} when the resumed stream is refused with HTTP ${status}`, async () => {
      const { root } = setupDom();
      const failures: Array<string | null> = [];

      await act(async () => {
        root.render(
          <AgentSessionProvider
            sessionId="00000000-0000-4000-8000-000000000001"
            callbacks={{}}
            sseUrlBuilder={() => "/events"}
            resumeStatusProbe={() => status}
          >
            <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
          </AgentSessionProvider>,
        );
      });

      const first = FakeEventSource.instances[0];
      if (!first) throw new Error("missing first event source");
      first.readyState = FakeEventSource.OPEN;
      let now = 1_000;
      Date.now = () => now;
      await act(async () => {
        agentSessionTestState.visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        now += LONG_AWAY_MS;
        agentSessionTestState.visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      });
      const resumed = FakeEventSource.instances[1];
      if (!resumed) throw new Error("missing resumed event source");
      await act(async () => {
        resumed.emit("error");
      });

      expect(first.closed).toBe(true);
      expect(resumed.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(failures.at(-1)).toBe(expectedFailure);
    });
  }

  // Production regression (2026-08): one foreground tab retried an expired
  // session every ~30s for hours behind a spinner that never resolved. The
  // foreground/visibility probe existed but never ran, because the tab was
  // never hidden. These cases MUST NOT dispatch a `visibilitychange` event.
  for (const [status, expectedFailure] of [
    [401, "auth_expired"],
    [403, "auth_expired"],
    [404, "chat_ended"],
  ] as const) {
    test(`stops retrying a foreground stream and reports ${expectedFailure} for HTTP ${status}`, async () => {
      const { root } = setupDom();
      const timers = enableFakeTimers();
      const failures: Array<string | null> = [];

      await act(async () => {
        root.render(
          <AgentSessionProvider
            sessionId="00000000-0000-4000-8000-000000000001"
            callbacks={{}}
            sseUrlBuilder={() => "/events"}
            resumeStatusProbe={() => status}
          >
            <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
          </AgentSessionProvider>,
        );
      });

      const first = FakeEventSource.instances[0];
      if (!first) throw new Error("missing first event source");
      first.readyState = FakeEventSource.OPEN;
      await act(async () => {
        first.emit("error");
      });

      // Far past several max-backoff windows. The unconditional retry this
      // replaces would have opened a new stream on every one of them.
      for (let window = 0; window < 5; window += 1) {
        await act(async () => {
          timers.advanceBy(31_000);
          await Promise.resolve();
        });
      }

      expect(first.closed).toBe(true);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(timers.nextDelay()).toBeNull();
      expect(failures.at(-1)).toBe(expectedFailure);
    });
  }

  test("keeps retrying a status-less stream failure on the existing backoff, then gives up", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();
    const failures: Array<string | null> = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => null}
        >
          <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
        </AgentSessionProvider>,
      );
    });

    const observedDelays: Array<number | null> = [];
    for (let attempt = 1; attempt <= MAX_CONSECUTIVE_STREAM_FAILURES; attempt += 1) {
      const source = FakeEventSource.instances.at(-1);
      if (!source) throw new Error("missing event source");
      await act(async () => {
        source.emit("error");
      });
      observedDelays.push(timers.nextDelay());
      await act(async () => {
        timers.advanceBy(31_000);
        await Promise.resolve();
      });
    }

    // A retryable failure never resets the backoff; it keeps doubling to the cap.
    expect(observedDelays.slice(0, 4)).toEqual([3_000, 6_000, 12_000, 24_000]);
    expect(observedDelays.at(-1)).toBeNull();
    expect(FakeEventSource.instances).toHaveLength(MAX_CONSECUTIVE_STREAM_FAILURES);
    expect(failures.at(-1)).toBe("connection_lost");
  });

  test("clears a recovered failure and the failure budget once a stream opens again", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();
    const failures: Array<string | null> = [];
    let now = 1_000;
    Date.now = () => now;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => null}
        >
          <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
        </AgentSessionProvider>,
      );
    });

    for (let attempt = 1; attempt <= MAX_CONSECUTIVE_STREAM_FAILURES; attempt += 1) {
      const source = FakeEventSource.instances.at(-1);
      if (!source) throw new Error("missing event source");
      await act(async () => {
        source.emit("error");
      });
      await act(async () => {
        timers.advanceBy(31_000);
        await Promise.resolve();
      });
    }
    expect(failures.at(-1)).toBe("connection_lost");

    // Returning to the tab retries once more; a stream that actually opens is
    // proof the chat is live again, so the stale alert must not linger.
    await act(async () => {
      agentSessionTestState.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += LONG_AWAY_MS;
      agentSessionTestState.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    const recovered = FakeEventSource.instances.at(-1);
    if (!recovered) throw new Error("missing recovered event source");
    await act(async () => {
      recovered.emit("open");
    });

    expect(failures.at(-1)).toBeNull();
  });

  test("reports a terminal stream failure without inventing a lifecycle status", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();
    const statuses: Array<string | null> = [];
    const failures: Array<string | null> = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => 401}
        >
          <SessionStatusProbe capture={(status) => statuses.push(status)} />
          <ResumeFailureProbe capture={(failure) => failures.push(failure)} />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(lifecycleEnvelope(1, "running")), lastEventId: "1" }),
      );
      first.emit("replay_complete");
      first.emit("error");
      timers.advanceBy(31_000);
    });

    expect(failures.at(-1)).toBe("auth_expired");
    // The provider stays honest about the wire; the busy spinner is stopped by
    // `resolveAgentSessionDisplayState`'s streamTerminated projection instead.
    expect(statuses.at(-1)).toBe("running");
  });

  test("exposes a replayed terminal lifecycle after foreground recovery", async () => {
    const { root } = setupDom();
    const statuses: Array<string | null> = [];
    let now = 1_000;
    Date.now = () => now;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
          resumeStatusProbe={() => null}
        >
          <SessionStatusProbe capture={(status) => statuses.push(status)} />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    first.readyState = FakeEventSource.OPEN;
    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(lifecycleEnvelope(1, "running")), lastEventId: "1" }),
      );
      first.emit("replay_complete");
      agentSessionTestState.visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += LONG_AWAY_MS;
      agentSessionTestState.visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing recovered event source");
    await act(async () => {
      second.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(lifecycleEnvelope(2, "idle")), lastEventId: "2" }),
      );
      second.emit("replay_complete");
    });

    expect(statuses).toContain("running");
    expect(statuses.at(-1)).toBe("idle");
  });
});

describe("AgentSessionProvider mounted twice for one session", () => {
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const live = (envelope: { seq: number }) =>
    new MessageEvent("message", { data: JSON.stringify(envelope), lastEventId: String(envelope.seq) });

  /** Two providers for the same session side by side, as a chat tab and its view tab mount them. */
  async function renderTwin(root: Root, afterSeqs: number[][]) {
    const statuses: (string | null)[] = [null, null];
    const messages: number[][] = [[], []];
    // Stable per provider, as a page memoizes them: a new identity reopens the stream.
    const props = [0, 1].map((index) => ({
      callbacks: { onMessage: (envelope: { seq: number }) => messages[index]?.push(envelope.seq) },
      sseUrlBuilder: (_id: string, _token: string | null, afterSeq: number) => {
        afterSeqs[index]?.push(afterSeq);
        return `/events/${index}`;
      },
    }));
    const probe = () => null;
    const twin = (index: number) => (
      <AgentSessionProvider
        sessionId={sessionId}
        callbacks={props[index]?.callbacks ?? {}}
        sseUrlBuilder={props[index]?.sseUrlBuilder}
        resumeStatusProbe={probe}
      >
        <SessionStatusProbe
          capture={(status) => {
            statuses[index] = status;
          }}
        />
      </AgentSessionProvider>
    );
    const render = (both: boolean) =>
      act(async () => {
        root.render(
          <>
            {twin(0)}
            {both ? twin(1) : null}
          </>,
        );
      });
    await render(true);
    const [first, second] = FakeEventSource.instances;
    if (!first || !second) throw new Error("missing event sources");
    await act(async () => {
      first.emit("replay_complete");
      second.emit("replay_complete");
    });
    return { first, second, statuses, messages, unmountSecond: () => render(false) };
  }

  test("each provider applies every live event, whichever stream hears it first", async () => {
    const { root } = setupDom();
    const { first, second, statuses, messages } = await renderTwin(root, [[], []]);

    await act(async () => {
      first.emit("message", live(lifecycleEnvelope(3, "running")));
      second.emit("message", live(lifecycleEnvelope(3, "running")));
    });
    expect(statuses).toEqual(["running", "running"]);

    await act(async () => {
      second.emit("message", live(lifecycleEnvelope(4, "idle")));
      first.emit("message", live(lifecycleEnvelope(4, "idle")));
      second.emit("message", live(messageEnvelope(5)));
      first.emit("message", live(messageEnvelope(5)));
    });
    expect(statuses).toEqual(["idle", "idle"]);
    expect(messages).toEqual([[5], [5]]);
  });

  test("each provider still drops its own duplicate and resumes from what it applied", async () => {
    const { root } = setupDom();
    const timers = enableFakeTimers();
    const afterSeqs: number[][] = [[], []];
    const { first, second, messages, unmountSecond } = await renderTwin(root, afterSeqs);

    await act(async () => {
      first.emit("message", live(messageEnvelope(3)));
      first.emit("message", live(messageEnvelope(3)));
      first.emit("message", live(messageEnvelope(4)));
      second.emit("message", live(messageEnvelope(3)));
    });
    expect(messages).toEqual([[3, 4], [3]]);

    // The view tab closing must not rewind the chat tab's resume point.
    await unmountSecond();
    await act(async () => first.emit("error"));
    await advanceReconnect(timers);
    expect(afterSeqs[0]).toEqual([0, 4]);
    expect(second.closed).toBe(true);
  });
});

describe("AgentSessionProvider for a view tab beside its chat", () => {
  const sessionId = "00000000-0000-4000-8000-000000000001";
  const live = (envelope: { seq: number }) =>
    new MessageEvent("message", { data: JSON.stringify(envelope), lastEventId: String(envelope.seq) });
  const delta = (textDelta: string) =>
    new MessageEvent(AGENT_MESSAGE_DELTA_EVENT, {
      data: JSON.stringify({
        type: AGENT_MESSAGE_DELTA_EVENT,
        session_id: sessionId,
        message_id: "m",
        text_delta: textDelta,
      }),
    });

  function FollowingProbe({ capture }: { capture: (state: ReturnType<typeof useAgentSession>) => void }): null {
    capture(useAgentSession());
    return null;
  }

  test("the view tab opens no stream of its own and shows the chat's live state until the chat leaves", async () => {
    const { root } = setupDom();
    const states: Array<ReturnType<typeof useAgentSession> | null> = [null, null];
    const deltas: string[][] = [[], []];
    const messages: number[][] = [[], []];
    const callbacks = [0, 1].map((index) => ({
      onMessage: (envelope: { seq: number }) => messages[index]?.push(envelope.seq),
      onMessageDelta: (event: { textDelta: string }) => deltas[index]?.push(event.textDelta),
    }));
    const urlBuilders = [0, 1].map(
      (index) => (_id: string, _token: string | null, afterSeq: number) => `/events/${index}?after_seq=${afterSeq}`,
    );
    const probe = () => null;
    const page = (index: number, follow: boolean) => (
      <AgentSessionProvider
        key={index}
        sessionId={sessionId}
        callbacks={callbacks[index] ?? {}}
        sseUrlBuilder={urlBuilders[index]}
        resumeStatusProbe={probe}
        shareKey="task-1"
        follow={follow}
      >
        <FollowingProbe
          capture={(state) => {
            states[index] = state;
          }}
        />
      </AgentSessionProvider>
    );
    const render = (pages: Array<{ index: number; follow: boolean }>) =>
      act(async () => {
        root.render(pages.map(({ index, follow }) => page(index, follow)));
      });

    await render([
      { index: 0, follow: false },
      { index: 1, follow: true },
    ]);
    expect(FakeEventSource.instances.map((source) => source.url)).toEqual(["/events/0?after_seq=0"]);
    const [chat] = FakeEventSource.instances;
    if (!chat) throw new Error("missing chat stream");
    await act(async () => {
      chat.emit("replay_complete");
      chat.emit("message", live(lifecycleEnvelope(3, "running")));
      chat.emit(AGENT_MESSAGE_DELTA_EVENT, delta("Hel"));
      chat.emit(AGENT_MESSAGE_DELTA_EVENT, delta("lo"));
      chat.emit("message", live(messageEnvelope(4)));
    });
    // Every event is applied once, by the chat.
    expect(deltas).toEqual([["Hel", "lo"], []]);
    expect(messages).toEqual([[4], []]);
    expect(states[1]).toMatchObject({ sessionStatus: "running", isReplayComplete: true, following: true });
    expect(states[0]?.following).toBe(false);

    await act(async () => chat.emit("message", live(lifecycleEnvelope(5, "idle"))));
    expect(states[1]?.sessionStatus).toBe("idle");

    // The chat leaves the screen: the view tab streams on its own.
    await render([{ index: 1, follow: false }]);
    expect(chat.closed).toBe(true);
    expect(FakeEventSource.instances.map((source) => source.url)).toEqual([
      "/events/0?after_seq=0",
      "/events/1?after_seq=0",
    ]);
    expect(states[1]?.following).toBe(false);
  });

  test("a view tab that stops following opens its own stream at the loaded head, not from the start", async () => {
    const { root } = setupDom();
    const page = (index: number, follow: boolean) => (
      <AgentSessionProvider
        key={index}
        sessionId={sessionId}
        resumeAfterSeq={12}
        callbacks={{}}
        sseUrlBuilder={(_id, _token, afterSeq) => `/events/${index}?after_seq=${afterSeq}`}
        resumeStatusProbe={() => null}
        shareKey="task-1"
        follow={follow}
      >
        <div />
      </AgentSessionProvider>
    );

    await act(async () => {
      root.render([page(0, false), page(1, true)]);
    });
    await act(async () => {
      root.render([page(1, false)]);
    });

    expect(FakeEventSource.instances.map((source) => source.url)).toEqual([
      "/events/0?after_seq=12",
      "/events/1?after_seq=12",
    ]);
  });
});

describe("AgentSessionProvider resume seed", () => {
  const SESSION = "00000000-0000-4000-8000-000000000001";
  const event = (seq: number) =>
    new MessageEvent("message", { data: JSON.stringify(messageEnvelope(seq)), lastEventId: String(seq) });

  async function renderSeeded(resumeAfterSeq: number, accessToken = "token-a") {
    const { root } = setupDom();
    const afterSeqs: number[] = [];
    const messages: number[] = [];
    const sseUrlBuilder = (_sessionId: string, _token: string | null, afterSeq: number) => {
      afterSeqs.push(afterSeq);
      return `/events?after_seq=${afterSeq}`;
    };
    const resumeStatusProbe = () => null;
    const render = async (seed: number, token: string) => {
      await act(async () => {
        root.render(
          <AgentSessionProvider
            sessionId={SESSION}
            resumeAfterSeq={seed}
            accessToken={token}
            callbacks={{ onMessage: (envelope) => messages.push(envelope.seq) }}
            sseUrlBuilder={sseUrlBuilder}
            resumeStatusProbe={resumeStatusProbe}
          >
            <div />
          </AgentSessionProvider>,
        );
      });
    };
    await render(resumeAfterSeq, accessToken);
    return { afterSeqs, messages, render };
  }

  test("opens the first stream after the loaded head and drops replayed rows it already holds", async () => {
    const { afterSeqs, messages } = await renderSeeded(12);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing event source");

    await act(async () => {
      first.emit("message", event(11));
      first.emit("message", event(12));
      first.emit("message", event(13));
      first.emit("replay_complete");
    });

    expect(afterSeqs).toEqual([12]);
    expect(messages).toEqual([13]);
  });

  test("reconnects mid-turn from the newer of the seed and the last dispatched row, with no gap or duplicate", async () => {
    const { afterSeqs, messages } = await renderSeeded(12);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing event source");
    const timers = enableFakeTimers();

    // Dropped before anything dispatched: the resume point stays at the seed, not 0.
    await act(async () => {
      first.emit("error");
    });
    await advanceReconnect(timers);
    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing reconnect event source");
    await act(async () => {
      second.emit("open");
      second.emit("message", event(13));
      second.emit("replay_complete");
      second.emit("message", event(14));
      second.emit("error");
    });
    await advanceReconnect(timers);
    const third = FakeEventSource.instances[2];
    if (!third) throw new Error("missing second reconnect event source");
    await act(async () => {
      third.emit("message", event(14));
      third.emit("message", event(15));
      third.emit("replay_complete");
    });

    expect(afterSeqs).toEqual([12, 12, 14]);
    expect(messages).toEqual([13, 14, 15]);
  });

  test("re-seeds when the session effect runs again", async () => {
    const { afterSeqs, render } = await renderSeeded(12);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing event source");
    await act(async () => {
      first.emit("replay_complete");
      first.emit("message", event(20));
    });

    await render(12, "token-b");

    expect(first.closed).toBe(true);
    expect(afterSeqs).toEqual([12, 12]);
  });

  test("opens nothing while the controller holds the session back, then opens once at the seed it hands over", async () => {
    const { root } = setupDom();
    const afterSeqs: number[] = [];
    const sseUrlBuilder = (_sessionId: string, _token: string | null, afterSeq: number) => {
      afterSeqs.push(afterSeq);
      return `/events?after_seq=${afterSeq}`;
    };
    const resumeStatusProbe = () => null;
    const render = async (sessionId: string | null, seed: number) => {
      await act(async () => {
        root.render(
          <AgentSessionProvider
            sessionId={sessionId}
            resumeAfterSeq={seed}
            accessToken="token-a"
            callbacks={{}}
            sseUrlBuilder={sseUrlBuilder}
            resumeStatusProbe={resumeStatusProbe}
          >
            <div />
          </AgentSessionProvider>,
        );
      });
    };

    // Discovery resolved, page still loading: the controller passes no session yet.
    await render(null, 0);
    expect(FakeEventSource.instances).toHaveLength(0);

    await render(SESSION, 12);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(afterSeqs).toEqual([12]);
  });

  test("keeps a stream that already opened at 0 when the seed arrives later, and seeds the next connect", async () => {
    const { afterSeqs, messages, render } = await renderSeeded(0);
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing event source");

    await render(12, "token-a");
    await act(async () => {
      first.emit("message", event(3));
      first.emit("replay_complete");
    });

    expect(first.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(messages).toEqual([3]);

    await render(12, "token-b");

    expect(afterSeqs).toEqual([0, 12]);
  });
});

describe("AgentSessionProvider result reconcile", () => {
  afterEach(() => {
    useMessageResultStore.setState({ byMessageId: {}, slotsByTask: {} });
  });

  test("a stream that drops after the reply but before the result event still ends up with the card", async () => {
    const { root } = setupDom();
    const captures: string[] = [];
    const storedResult = {
      v: 1,
      kind: "website",
      main: { path: "index.html" },
      files: ["index.html"],
      extraFiles: 0,
    };
    globalThis.fetch = mock((url: string) => {
      captures.push(url);
      const reply = { ...messageEnvelope(7), content: { ...messageEnvelope(7).content, result: storedResult } };
      const wire = {
        id: reply.id,
        session_id: reply.sessionId,
        seq: reply.seq,
        role: reply.role,
        parent_id: null,
        subagent_id: null,
        created_at: reply.createdAt,
        message_type: reply.messageType,
        content: reply.content,
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ messages: [wire], next_from_seq: null }),
      } as Response);
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => `/events?after_seq=${afterSeq}`}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(messageEnvelope(7)), lastEventId: "7" }),
      );
      first.emit("replay_complete");
    });
    // First connect: nothing was missed yet, so nothing is read back.
    expect(captures).toHaveLength(0);

    const timers = enableFakeTimers();
    await act(async () => {
      first.emit("error");
    });
    await advanceReconnect(timers);
    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing reconnected event source");
    // The result event was emitted while the stream was down: no message_result reaches the new one.
    await act(async () => {
      second.emit("replay_complete");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(captures).toHaveLength(1);
    expect(captures[0]).toContain("/agent/sessions/00000000-0000-4000-8000-000000000001/messages");
    expect(captures[0]).toContain("to_seq=7");
    expect(useMessageResultStore.getState().byMessageId["msg-7"]).toMatchObject({ kind: "website" });
  });

  test("an Instant Read note that landed below the resume point while the stream was down arrives on reconnect", async () => {
    const { root } = setupDom();
    const notes: number[] = [];
    globalThis.fetch = mock(() => {
      const note = bootNoteEnvelope(3) as Record<string, unknown>;
      const wire = {
        id: note.id,
        session_id: note.sessionId,
        seq: note.seq,
        role: note.role,
        parent_id: null,
        subagent_id: null,
        created_at: note.createdAt,
        message_type: note.messageType,
        content: { kind: "instant_read", text: "A launch page — got it.", turn_id: "turn-1" },
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ messages: [wire], next_from_seq: null }),
      } as Response);
    }) as unknown as typeof fetch;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onBootNote: (envelope) => notes.push(envelope.seq) }}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => `/events?after_seq=${afterSeq}`}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit("replay_complete");
      // The turn's rows start above the slot kept for the note.
      first.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(messageEnvelope(5)), lastEventId: "5" }),
      );
    });

    const timers = enableFakeTimers();
    await act(async () => {
      first.emit("error");
    });
    // The note is persisted at seq 3 while the stream is down; the reconnect resumes after 5.
    await advanceReconnect(timers);
    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing reconnected event source");
    await act(async () => {
      second.emit("replay_complete");
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(notes).toEqual([3]);
  });

  test("an Instant Read note replayed below the watermark is kept, not dropped with the replay's old rows", async () => {
    const { root } = setupDom();
    const notes: number[] = [];
    const messages: number[] = [];
    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{
            onBootNote: (envelope) => notes.push(envelope.seq),
            onMessage: (envelope) => messages.push(envelope.seq),
          }}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => `/events?after_seq=${afterSeq}`}
          resumeAfterSeq={5}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(messageEnvelope(4)), lastEventId: "4" }),
      );
      source.emit(
        "message",
        new MessageEvent("message", { data: JSON.stringify(bootNoteEnvelope(3)), lastEventId: "3" }),
      );
      source.emit("replay_complete");
    });

    expect(messages).toEqual([]);
    expect(notes).toEqual([3]);
  });

  test("a first connection seeded from loaded history reads back a result stored before the stream attached", async () => {
    const { root } = setupDom();
    const captures: string[] = [];
    const storedResult = {
      v: 1,
      kind: "website",
      main: { path: "index.html" },
      files: ["index.html"],
      extraFiles: 0,
    };
    globalThis.fetch = mock((url: string) => {
      captures.push(url);
      const reply = { ...messageEnvelope(7), content: { ...messageEnvelope(7).content, result: storedResult } };
      const wire = {
        id: reply.id,
        session_id: reply.sessionId,
        seq: reply.seq,
        role: reply.role,
        parent_id: null,
        subagent_id: null,
        created_at: reply.createdAt,
        message_type: reply.messageType,
        content: reply.content,
      };
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ messages: [wire], next_from_seq: null }),
      } as Response);
    }) as unknown as typeof fetch;

    // The page loaded history through seq 7 (the reply had no result yet), then the worker stored the
    // result and published it before this first stream attached: replay skips the seeded reply and the
    // live result event is gone, so only the catch-up read can bring the card in.
    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          resumeAfterSeq={7}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => `/events?after_seq=${afterSeq}`}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit("replay_complete");
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(captures).toHaveLength(1);
    expect(captures[0]).toContain("to_seq=7");
    expect(useMessageResultStore.getState().byMessageId["msg-7"]).toMatchObject({ kind: "website" });
  });

  test("reads results back up to where replay ended, not only to the resume point", async () => {
    const { root } = setupDom();
    const captures: string[] = [];
    globalThis.fetch = mock((url: string) => {
      captures.push(url);
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ messages: [], next_from_seq: null }),
      } as Response);
    }) as unknown as typeof fetch;

    // Resumed at 7; the server replayed the reply at 9, whose result landed after the row was read but
    // before side events started. Only the catch-up to the replay boundary can bring that result in.
    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          resumeAfterSeq={7}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => `/events?after_seq=${afterSeq}`}
          resumeStatusProbe={() => null}
        >
          <div />
        </AgentSessionProvider>,
      );
    });
    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit("replay_complete", new MessageEvent("replay_complete", { data: JSON.stringify({ after_seq: 9 }) }));
    });
    await act(async () => {
      await Promise.resolve();
    });

    // The window behind the resume point, then the rows replay added after it.
    expect(captures).toHaveLength(2);
    expect(captures[0]).toContain("from_seq=0");
    expect(captures[0]).toContain("to_seq=7");
    expect(captures[1]).toContain("from_seq=8");
    expect(captures[1]).toContain("to_seq=9");
  });
});
