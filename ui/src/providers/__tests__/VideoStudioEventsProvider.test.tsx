/**
 * Regression tests for the VideoStudioEventsProvider reconcile race.
 *
 * The provider refetches the durable full-load on every SSE (re)connect. A
 * delta dispatched while that fetch is in flight (e.g. the export-completed
 * event) must NOT be clobbered when the stale response hydrates the store —
 * that regression left the header stuck on "Exporting final MP4" with no
 * Download link and nothing left on the stream to correct it.
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { parseHTML } from "linkedom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { VideoProjectFull } from "../../api/video-studio";
import * as realVideoStudioApi from "../../api/video-studio";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

// Snapshot before mock.module() — Bun's mock.module is process-global, so the
// original module must be reinstalled in afterAll (see video-studio-store.test.ts).
const realVideoStudioApiModule = { ...realVideoStudioApi };

type Deferred = {
  resolve: (full: VideoProjectFull) => void;
  reject: (err: unknown) => void;
};

const pendingLoads: Deferred[] = [];
const getVideoProjectMock = mock(
  () =>
    new Promise<VideoProjectFull>((resolve, reject) => {
      pendingLoads.push({ resolve, reject });
    }),
);

mock.module("../../api/video-studio", () => ({
  ...realVideoStudioApiModule,
  getVideoProject: getVideoProjectMock,
  videoEventsUrl: (id: string) => `/api/video-projects/${id}/events`,
}));

const { useVideoStudioStore } = await import("../../stores/video-studio-store");
const { EVENT_STREAM_BACKGROUND_STALE_MS, VideoStudioEventsProvider } = await import("../VideoStudioEventsProvider");

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  readyState = FakeEventSource.CONNECTING;

  constructor(
    readonly url: string,
    readonly init?: EventSourceInit,
  ) {
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
}

let mountedRoot: Root | null = null;
let visibilityState = "visible";
let originalVisibilityStateDescriptor: PropertyDescriptor | undefined;
const originalDateNow = Date.now;
const DOM_GLOBAL_KEYS = [
  "document",
  "window",
  "HTMLElement",
  "DocumentFragment",
  "Event",
  "MessageEvent",
  "EventSource",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;
const originalDomGlobals = new Map(
  DOM_GLOBAL_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
);

function setupDom(): { root: Root; container: HTMLElement } {
  const { document, window } = parseHTML("<!doctype html><html><body><div id='root'></div></body></html>");
  const ConstructibleDocumentFragment = function DocumentFragment(): DocumentFragment {
    return globalThis.document.createDocumentFragment();
  };
  Object.assign(globalThis, {
    document,
    window,
    HTMLElement: window.HTMLElement,
    DocumentFragment: ConstructibleDocumentFragment,
    Event: window.Event,
    MessageEvent: window.MessageEvent,
    EventSource: FakeEventSource,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  originalVisibilityStateDescriptor = Object.getOwnPropertyDescriptor(document, "visibilityState");
  visibilityState = "visible";
  Object.defineProperty(document, "visibilityState", {
    get: () => visibilityState,
    configurable: true,
  });
  const container = document.getElementById("root");
  if (!container) throw new Error("missing test root");
  const root = createRoot(container);
  mountedRoot = root;
  return { root, container };
}

function fullLoad(over: Partial<VideoProjectFull["videoProject"]> = {}, activeJobs: unknown[] = []): VideoProjectFull {
  return {
    videoProject: {
      id: "proj-1",
      title: "Test",
      status: "draft",
      platform: "universal",
      aspectRatio: "9:16",
      durationTargetSeconds: 15,
      objective: null,
      brandNotes: null,
      finalExportAssetId: null,
      exportStale: false,
      createdAt: "2026-07-17T00:00:00Z",
      updatedAt: "2026-07-17T00:00:00Z",
      ...over,
    },
    nodes: [],
    edges: [],
    assets: [],
    activeJobs,
    comments: [],
  } as unknown as VideoProjectFull;
}

const inFlightExportJob = {
  id: "job-export",
  nodeId: null,
  jobType: "export",
  status: "running",
  providerJobId: null,
  model: null,
  costUsd: null,
  input: {},
  resultAssetId: null,
  error: null,
  attempts: 1,
  createdAt: "2026-07-17T00:00:00Z",
  updatedAt: "2026-07-17T00:00:00Z",
};

function exportCompletedWireEvent(): string {
  return JSON.stringify({
    type: "video_job_completed",
    ts: "2026-07-17T00:00:01Z",
    payload: {
      video_project_id: "proj-1",
      job_id: "job-export",
      node_id: null,
      job_type: "export",
      result_asset_id: "final-asset-42",
    },
  });
}

function completedWireEventFor(projectId: string, assetId: string): string {
  return JSON.stringify({
    type: "video_job_completed",
    ts: "2026-07-17T00:00:01Z",
    payload: {
      video_project_id: projectId,
      job_id: `job-${assetId}`,
      node_id: null,
      job_type: "export",
      result_asset_id: assetId,
    },
  });
}

// A throwaway node-completion delta — advances the provider's delta counter so
// a reconcile's full-load is treated as stale.
function nodeCompletedWireEvent(nodeId: string): string {
  return JSON.stringify({
    type: "video_job_completed",
    ts: "2026-07-17T00:00:01Z",
    payload: {
      video_project_id: "proj-1",
      job_id: `job-${nodeId}`,
      node_id: nodeId,
      job_type: "image",
      result_asset_id: `asset-${nodeId}`,
    },
  });
}

const inFlightNodeJob = {
  id: "job-payload-node",
  nodeId: "payload-node",
  jobType: "image",
  status: "running",
  providerJobId: null,
  model: null,
  costUsd: null,
  input: {},
  resultAssetId: null,
  error: null,
  attempts: 1,
  createdAt: "2026-07-17T00:00:00Z",
  updatedAt: "2026-07-17T00:00:00Z",
};

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error("condition was not met before timeout");
    await new Promise((resolve) => setTimeout(resolve, 20));
    await flushMicrotasks();
  }
}

beforeEach(() => {
  useVideoStudioStore.getState().reset();
  FakeEventSource.instances = [];
  pendingLoads.length = 0;
  getVideoProjectMock.mockClear();
});

afterEach(() => {
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  Date.now = originalDateNow;
  if (originalVisibilityStateDescriptor) {
    Object.defineProperty(document, "visibilityState", originalVisibilityStateDescriptor);
  } else if (typeof document !== "undefined") {
    delete (document as unknown as Record<string, unknown>).visibilityState;
  }
  originalVisibilityStateDescriptor = undefined;
  visibilityState = "visible";
  for (const key of DOM_GLOBAL_KEYS) {
    const descriptor = originalDomGlobals.get(key);
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else delete (globalThis as Record<string, unknown>)[key];
  }
});

afterAll(() => {
  mock.module("../../api/video-studio", () => realVideoStudioApiModule);
});

describe("VideoStudioEventsProvider — reconcile vs live-delta race", () => {
  it("a stale full-load resolving after an export-completed delta does not clobber the store", async () => {
    const { root } = setupDom();
    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1">
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const es = FakeEventSource.instances[0];
    expect(es).toBeDefined();

    // Connect → the provider starts its durable full-load (left pending).
    act(() => es.onopen?.());
    expect(pendingLoads).toHaveLength(1);

    // The export completes while that fetch is in flight.
    act(() => es.onmessage?.({ data: exportCompletedWireEvent() }));
    expect(useVideoStudioStore.getState().finalExportAssetId).toBe("final-asset-42");

    // The stale response (export still "running", no final asset) resolves late.
    pendingLoads[0].resolve(fullLoad({}, [inFlightExportJob]));
    await flushMicrotasks();

    // The fresher stream state must survive; the provider refetches instead.
    expect(useVideoStudioStore.getState().finalExportAssetId).toBe("final-asset-42");
    expect(useVideoStudioStore.getState().exportJob).toBeNull();
    expect(pendingLoads).toHaveLength(2);

    // The retry resolves with the durable truth and hydrates normally.
    pendingLoads[1].resolve(fullLoad({ status: "ready", finalExportAssetId: "final-asset-42" }));
    await flushMicrotasks();
    expect(useVideoStudioStore.getState().finalExportAssetId).toBe("final-asset-42");
  });

  it("hydrates on retry exhaustion so a busy project never permanently skips hydrate", async () => {
    const { root } = setupDom();
    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1">
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const es = FakeEventSource.instances[0];
    act(() => es.onopen?.()); // starts full-load #1

    // Race a delta against each of the first MAX_STALE_RECONCILE_REFRESHES (3)
    // loads so every one is treated as stale and refetches.
    for (let i = 0; i < 3; i++) {
      expect(pendingLoads).toHaveLength(i + 1);
      act(() => es.onmessage?.({ data: nodeCompletedWireEvent(`race-${i}`) }));
      pendingLoads[i].resolve(fullLoad());
      await flushMicrotasks();
    }

    // Load #4 has exhausted retries. Even though a delta also raced it, hydrate
    // runs — proven by the payload's in-flight node job reaching the store.
    expect(pendingLoads).toHaveLength(4);
    act(() => es.onmessage?.({ data: nodeCompletedWireEvent("race-final") }));
    pendingLoads[3].resolve(fullLoad({}, [inFlightNodeJob]));
    await flushMicrotasks();

    expect(useVideoStudioStore.getState().generationByNode["payload-node"]?.status).toBe("running");
    expect(pendingLoads).toHaveLength(4); // no further refetch after exhaustion
  });

  it("a quiet full-load (no racing deltas) hydrates the store", async () => {
    const { root } = setupDom();
    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1">
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const es = FakeEventSource.instances[0];
    act(() => es.onopen?.());
    expect(pendingLoads).toHaveLength(1);

    pendingLoads[0].resolve(fullLoad({ status: "ready", finalExportAssetId: "final-asset-7" }));
    await flushMicrotasks();

    expect(useVideoStudioStore.getState().finalExportAssetId).toBe("final-asset-7");
    expect(pendingLoads).toHaveLength(1);
  });

  it("ignores a queued event from a disposed project stream after switching projects", async () => {
    const { root } = setupDom();
    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-a">
          <div />
        </VideoStudioEventsProvider>,
      );
    });
    const oldStream = FakeEventSource.instances[0];
    expect(oldStream).toBeDefined();

    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-b">
          <div />
        </VideoStudioEventsProvider>,
      );
      useVideoStudioStore.setState({ projectId: "proj-b", finalExportAssetId: null });
    });

    expect(oldStream.closed).toBe(true);
    act(() => oldStream.onmessage?.({ data: completedWireEventFor("proj-a", "asset-from-a") }));
    expect(useVideoStudioStore.getState().projectId).toBe("proj-b");
    expect(useVideoStudioStore.getState().finalExportAssetId).toBeNull();
  });

  it("marks reconciliation degraded, retries a transient GET failure, and returns to connected", async () => {
    const statuses: string[] = [];
    const { root } = setupDom();
    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1" onStatusChange={(status) => statuses.push(status)}>
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const es = FakeEventSource.instances[0];
    act(() => es.onopen?.());
    expect(pendingLoads).toHaveLength(1);
    pendingLoads[0].reject(new Error("temporary network error"));
    await flushMicrotasks();

    expect(statuses).toContain("degraded");
    await waitFor(() => pendingLoads.length === 2);
    pendingLoads[1].resolve(fullLoad({ status: "ready", finalExportAssetId: "recovered-final" }));
    await flushMicrotasks();

    expect(useVideoStudioStore.getState().finalExportAssetId).toBe("recovered-final");
    expect(statuses.at(-1)).toBe("connected");
  });

  it("reconnects an OPEN iOS-zombie stream after a long hidden interval", () => {
    const { root } = setupDom();
    let now = 1_000;
    Date.now = () => now;

    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1">
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const first = FakeEventSource.instances[0];
    expect(first).toBeDefined();
    if (!first) return;
    first.readyState = FakeEventSource.OPEN;
    act(() => {
      visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += EVENT_STREAM_BACKGROUND_STALE_MS + 1;
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(first.closed).toBe(true);
    expect(FakeEventSource.instances).toHaveLength(2);
  });

  it("ignores a queued error from the stream replaced during foreground recovery", () => {
    const { root } = setupDom();
    let now = 1_000;
    Date.now = () => now;

    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1">
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const replaced = FakeEventSource.instances[0];
    expect(replaced).toBeDefined();
    if (!replaced) return;
    replaced.readyState = FakeEventSource.OPEN;

    act(() => {
      visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += EVENT_STREAM_BACKGROUND_STALE_MS + 1;
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });

    const current = FakeEventSource.instances[1];
    expect(current).toBeDefined();
    if (!current) return;
    current.readyState = FakeEventSource.OPEN;

    const originalSetTimeout = globalThis.setTimeout;
    const scheduledCallbacks: TimerHandler[] = [];
    globalThis.setTimeout = ((handler: TimerHandler) => {
      scheduledCallbacks.push(handler);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;

    try {
      // Browsers can deliver an error that was already queued for the source
      // closed by connect(). It must not detach or reconnect the live source.
      act(() => replaced.onerror?.());
      expect(scheduledCallbacks).toHaveLength(0);

      act(() => {
        visibilityState = "hidden";
        document.dispatchEvent(new Event("visibilitychange"));
        now += EVENT_STREAM_BACKGROUND_STALE_MS;
        visibilityState = "visible";
        document.dispatchEvent(new Event("visibilitychange"));
      });

      expect(FakeEventSource.instances).toHaveLength(2);
      expect(current.closed).toBe(false);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  it("does not churn an OPEN video stream after a short hidden interval", () => {
    const { root } = setupDom();
    let now = 1_000;
    Date.now = () => now;

    act(() => {
      root.render(
        <VideoStudioEventsProvider projectId="proj-1">
          <div />
        </VideoStudioEventsProvider>,
      );
    });

    const source = FakeEventSource.instances[0];
    expect(source).toBeDefined();
    if (!source) return;
    source.readyState = FakeEventSource.OPEN;
    act(() => {
      visibilityState = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      now += EVENT_STREAM_BACKGROUND_STALE_MS;
      visibilityState = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(source.closed).toBe(false);
    expect(FakeEventSource.instances).toHaveLength(1);
  });
  it("keeps recovered reconnects off the Sentry-captured console levels, then escalates", async () => {
    // captureConsoleIntegration({ levels: ["error", "warn"] }) files a Sentry
    // Issue for every console.warn, so the sink each reconnect lands on decides
    // whether an ordinary blip becomes a production error report. Guard the
    // threshold itself: a bare console.warn here was the single largest error
    // source in production (SOMIC-PROD-18, 263 events/week).
    const warns: string[] = [];
    const logs: string[] = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    const originalSetTimeout = globalThis.setTimeout;
    console.warn = (first?: unknown) => void warns.push(String(first));
    console.log = (first?: unknown) => void logs.push(String(first));
    // Reconnect backoff runs immediately so each attempt gets its own source;
    // onerror detaches esRef, so a second error on the same closed source is
    // ignored by design.
    const scheduled: TimerHandler[] = [];
    globalThis.setTimeout = ((handler: TimerHandler) => {
      scheduled.push(handler);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;

    try {
      const { root } = setupDom();
      act(() => {
        root.render(
          <VideoStudioEventsProvider projectId="proj-1">
            <div />
          </VideoStudioEventsProvider>,
        );
      });

      const failOnce = (): void => {
        const source = FakeEventSource.instances.at(-1);
        expect(source).toBeDefined();
        act(() => source?.onerror?.());
        const reconnect = scheduled.shift();
        expect(reconnect).toBeDefined();
        if (typeof reconnect === "function") act(() => void reconnect());
      };
      const lostLines = (entries: string[]): string[] => entries.filter((line) => line.includes("Connection lost"));

      failOnce();
      failOnce();
      failOnce();

      // A stream that still recovers stays on console.log: visible in the
      // browser console, no Sentry Issue.
      expect(lostLines(logs)).toHaveLength(3);
      expect(lostLines(warns)).toHaveLength(0);

      // The fourth consecutive failure is the signal worth reporting.
      failOnce();
      expect(lostLines(warns)).toHaveLength(1);
      expect(lostLines(logs)).toHaveLength(3);
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
      globalThis.setTimeout = originalSetTimeout;
    }
  });
});
