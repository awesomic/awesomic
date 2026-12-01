import { describe, expect, test } from "bun:test";
import { act } from "react";
import { AgentSessionProvider, type useAgentSession } from "../AgentSessionProvider";
import {
  advanceReconnect,
  compactBoundaryEnvelope,
  deferredErrorEnvelope,
  enableFakeTimers,
  FakeEventSource,
  lifecycleEnvelope,
  messageEnvelope,
  SessionStateProbe,
  SessionStatusProbe,
  setupDom,
  type TestEnvelope,
} from "./agent-session-provider-test-kit";

describe("AgentSessionProvider compaction replay isolation", () => {
  test("keeps the REST compacting claim only through first replay and never resurrects it after completion", async () => {
    const { root } = setupDom();
    let status: ReturnType<typeof useAgentSession>["sessionStatus"] = null;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          initialStatus="compacting"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
        >
          <SessionStatusProbe capture={(nextStatus) => (status = nextStatus)} />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(lifecycleEnvelope(3, "idle")),
          lastEventId: "3",
        }),
      );
      source.emit("replay_complete");
    });

    expect(status).toBe("compacting");

    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(compactBoundaryEnvelope(7)),
          lastEventId: "7",
        }),
      );
    });
    expect(status).toBe("idle");

    const timers = enableFakeTimers();
    await act(async () => {
      source.emit("error");
    });
    await advanceReconnect(timers);
    const reconnected = FakeEventSource.instances[1];
    if (!reconnected) throw new Error("missing reconnect event source");
    await act(async () => {
      reconnected.emit("replay_complete");
    });

    expect(status).toBe("idle");
  });

  test("a manual compact boundary settles a REST-seeded compacting claim", async () => {
    const { root } = setupDom();
    let status: ReturnType<typeof useAgentSession>["sessionStatus"] = null;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          initialStatus="compacting"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
        >
          <SessionStatusProbe capture={(nextStatus) => (status = nextStatus)} />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit("replay_complete");
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(compactBoundaryEnvelope(7)),
          lastEventId: "7",
        }),
      );
    });

    expect(status).toBe("idle");
  });

  test("a replay busy lifecycle outranks the REST compacting seed", async () => {
    const { root } = setupDom();
    let status: ReturnType<typeof useAgentSession>["sessionStatus"] = null;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          initialStatus="compacting"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
        >
          <SessionStatusProbe capture={(nextStatus) => (status = nextStatus)} />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(lifecycleEnvelope(4, "running")),
          lastEventId: "4",
        }),
      );
      source.emit("replay_complete");
    });

    expect(status).toBe("running");
  });

  test("a new provider session receives its own first-replay compaction protection", async () => {
    const { root } = setupDom();
    const firstSessionId = "00000000-0000-4000-8000-000000000001";
    const secondSessionId = "00000000-0000-4000-8000-000000000002";
    let status: ReturnType<typeof useAgentSession>["sessionStatus"] = null;
    const probe = <SessionStatusProbe capture={(nextStatus) => (status = nextStatus)} />;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId={firstSessionId}
          initialStatus="compacting"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
        >
          {probe}
        </AgentSessionProvider>,
      );
    });
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    await act(async () => {
      first.emit("replay_complete");
    });
    expect(status).toBe("compacting");

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId={secondSessionId}
          initialStatus="compacting"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
        >
          {probe}
        </AgentSessionProvider>,
      );
    });
    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing second event source");
    await act(async () => {
      second.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(lifecycleEnvelope(2, "idle", secondSessionId)),
          lastEventId: "2",
        }),
      );
      second.emit("replay_complete");
    });

    expect(status).toBe("compacting");
  });

  test("increments live status revision for every accepted live lifecycle, including same-status progress", async () => {
    const { root } = setupDom();
    let state: Pick<ReturnType<typeof useAgentSession>, "sessionStatus" | "liveStatusRevision"> = {
      sessionStatus: null,
      liveStatusRevision: -1,
    };

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{}}
          sseUrlBuilder={() => "/events"}
        >
          <SessionStateProbe capture={(nextState) => (state = nextState)} />
        </AgentSessionProvider>,
      );
    });
    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(lifecycleEnvelope(2, "running")),
          lastEventId: "2",
        }),
      );
      source.emit("replay_complete");
    });
    expect(state).toEqual({ sessionStatus: "running", liveStatusRevision: 0 });

    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(lifecycleEnvelope(3, "running")),
          lastEventId: "3",
        }),
      );
    });
    expect(state).toEqual({ sessionStatus: "running", liveStatusRevision: 1 });

    await act(async () => {
      source.emit(
        "message",
        new MessageEvent("message", {
          data: JSON.stringify(lifecycleEnvelope(4, "running")),
          lastEventId: "4",
        }),
      );
    });
    expect(state).toEqual({ sessionStatus: "running", liveStatusRevision: 2 });
  });

  test("advances status revision for repeated identical-status seeds in the same session", async () => {
    const { root } = setupDom();
    const sessionId = "00000000-0000-4000-8000-000000000001";
    let state: Pick<ReturnType<typeof useAgentSession>, "sessionStatus" | "liveStatusRevision"> = {
      sessionStatus: null,
      liveStatusRevision: -1,
    };
    const probe = <SessionStateProbe capture={(nextState) => (state = nextState)} />;
    const sseUrlBuilder = () => "/events";

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId={sessionId}
          initialStatus="queued"
          initialStatusEpoch={0}
          callbacks={{}}
          sseUrlBuilder={sseUrlBuilder}
        >
          {probe}
        </AgentSessionProvider>,
      );
    });
    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing initial event source");
    await act(async () => {
      first.emit("replay_complete");
    });
    expect(state).toEqual({ sessionStatus: "queued", liveStatusRevision: 0 });

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId={sessionId}
          initialStatus="queued"
          initialStatusEpoch={1}
          callbacks={{}}
          sseUrlBuilder={sseUrlBuilder}
        >
          {probe}
        </AgentSessionProvider>,
      );
    });

    expect(state).toEqual({ sessionStatus: "queued", liveStatusRevision: 1 });
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(first.closed).toBe(false);

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId={sessionId}
          initialStatus="queued"
          initialStatusEpoch={2}
          callbacks={{}}
          sseUrlBuilder={sseUrlBuilder}
        >
          {probe}
        </AgentSessionProvider>,
      );
    });

    expect(state).toEqual({ sessionStatus: "queued", liveStatusRevision: 2 });
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(first.closed).toBe(false);
  });

  test("routes compact boundaries through replay and live delivery exactly once", async () => {
    const { root } = setupDom();
    const boundaries: number[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{ onCompactBoundary: (envelope) => boundaries.push(envelope.seq) }}
          sseUrlBuilder={() => "/events"}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    if (!source) throw new Error("missing event source");
    const event = (seq: number) =>
      new MessageEvent("message", {
        data: JSON.stringify(compactBoundaryEnvelope(seq)),
        lastEventId: String(seq),
      });

    await act(async () => {
      source.emit("message", event(7));
      source.emit("replay_complete");
      source.emit("message", event(7));
      source.emit("message", event(8));
    });

    expect(boundaries).toEqual([7, 8]);
  });

  test("routes correlated deferred success and failure through replay/live exactly once across reconnect", async () => {
    const { root } = setupDom();
    const requestId = "2026-07-27T08:09:10.123456Z";
    const outcomes: string[] = [];

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{
            onCompactBoundary: (_envelope, payload) => outcomes.push(`success:${payload.requestId}`),
            onError: (_envelope, payload) => outcomes.push(`error:${payload.requestId}`),
          }}
          sseUrlBuilder={() => "/events"}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing first event source");
    const event = (value: unknown, seq: number) =>
      new MessageEvent("message", { data: JSON.stringify(value), lastEventId: String(seq) });

    const timers = enableFakeTimers();
    await act(async () => {
      first.emit("message", event(deferredErrorEnvelope(7, requestId), 7));
      first.emit("replay_complete");
      first.emit("message", event(deferredErrorEnvelope(7, requestId), 7));
      first.emit("message", event(compactBoundaryEnvelope(8, requestId), 8));
      first.emit("error");
    });
    await advanceReconnect(timers);

    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing reconnect event source");
    await act(async () => {
      second.emit("message", event(deferredErrorEnvelope(7, requestId), 7));
      second.emit("message", event(compactBoundaryEnvelope(8, requestId), 8));
      second.emit("replay_complete");
    });

    expect(outcomes).toEqual([`error:${requestId}`, `success:${requestId}`]);
  });

  test("replays a failed boundary and its later tail exactly once before advancing the reconnect watermark", async () => {
    const { root } = setupDom();
    const afterSeqs: number[] = [];
    const boundaries: number[] = [];
    const messages: number[] = [];
    let failBoundaryOnce = true;

    await act(async () => {
      root.render(
        <AgentSessionProvider
          sessionId="00000000-0000-4000-8000-000000000001"
          callbacks={{
            onCompactBoundary: (envelope) => {
              if (failBoundaryOnce) {
                failBoundaryOnce = false;
                throw new Error("store unavailable");
              }
              boundaries.push(envelope.seq);
            },
            onMessage: (envelope) => messages.push(envelope.seq),
          }}
          sseUrlBuilder={(_sessionId, _token, afterSeq) => {
            afterSeqs.push(afterSeq);
            return `/events?after_seq=${afterSeq}`;
          }}
        >
          <div />
        </AgentSessionProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    if (!first) throw new Error("missing event source");
    const event = (envelope: TestEnvelope | ReturnType<typeof compactBoundaryEnvelope>) =>
      new MessageEvent("message", {
        data: JSON.stringify(envelope),
        lastEventId: String(envelope.seq),
      });

    const timers = enableFakeTimers();
    await act(async () => {
      first.emit("replay_complete");
      first.emit("message", event(compactBoundaryEnvelope(7)));
      // A stale queued event from the now-closed source must not jump the
      // max-based watermark over the failed boundary.
      first.emit("message", event(messageEnvelope(8)));
    });
    await advanceReconnect(timers);

    expect(afterSeqs).toEqual([0, 0]);
    expect(boundaries).toEqual([]);
    expect(messages).toEqual([]);

    const second = FakeEventSource.instances[1];
    if (!second) throw new Error("missing reconnect event source");
    await act(async () => {
      second.emit("message", event(compactBoundaryEnvelope(7)));
      second.emit("message", event(messageEnvelope(8)));
      second.emit("replay_complete");
      second.emit("message", event(compactBoundaryEnvelope(7)));
      second.emit("message", event(messageEnvelope(8)));
    });

    expect(boundaries).toEqual([7]);
    expect(messages).toEqual([8]);
  });
});
