/**
 * Tests for the AI Video Studio working-state store.
 *
 * Pattern parity (AGENTS.md) — happy path + edge cases in the same
 * commit. The required T-13 test is per-node isolation: updating one node's
 * generation state must not touch another's (AGENTS.md § Conditional gotchas).
 */

import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { ApiError } from "../../api/client";
import * as realVideoCommentsApi from "../../api/video-comments";
import type {
  GraphEdgeInput,
  GraphNodeInput,
  VideoAsset,
  VideoGenerationJob,
  VideoGraphNode,
  VideoProjectFull,
} from "../../api/video-studio";
import * as realVideoStudioApi from "../../api/video-studio";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

// Snapshot the real modules before mock.module() replaces them: Bun's mock.module()
// is process-global with no per-file teardown, so afterAll must reinstall the
// originals or these stubs leak into api/__tests__/video-{studio,comments}.test.ts.
const realVideoStudioApiModule = { ...realVideoStudioApi };
const realVideoCommentsApiModule = { ...realVideoCommentsApi };

const saveGraphCalls: Array<{ id: string; nodeCount: number; edgeCount: number; baseRevision: number }> = [];
const savedGraphs: Array<{ nodes: GraphNodeInput[]; edges: GraphEdgeInput[] }> = [];
const getVideoProjectCalls: string[] = [];
let getVideoProjectResult: VideoProjectFull | null = null;
let getVideoProjectError: Error | null = null;
const cancelJobCalls: Array<{ projectId: string; jobId: string }> = [];
let cancelJobError: Error | null = null;
const swapClipCalls: Array<{ projectId: string; nodeId: string; oldAssetId: string; newAssetId: string }> = [];
let swapClipResult: { clipAssetIds: string[]; exportStale: boolean; currentRevision: number } = {
  clipAssetIds: [],
  exportStale: false,
  currentRevision: 0,
};
const deleteAssetCalls: Array<{ projectId: string; assetId: string }> = [];
mock.module("../../api/video-studio", () => ({
  cancelJob: mock((projectId: string, jobId: string) => {
    cancelJobCalls.push({ projectId, jobId });
    return cancelJobError ? Promise.reject(cancelJobError) : Promise.resolve({ status: "cancelled" });
  }),
  getVideoProject: mock((projectId: string) => {
    getVideoProjectCalls.push(projectId);
    if (getVideoProjectError) return Promise.reject(getVideoProjectError);
    if (!getVideoProjectResult) return Promise.reject(new Error("no conflict reload configured"));
    return Promise.resolve(getVideoProjectResult);
  }),
  saveVideoProjectGraph: mock(
    (
      id: string,
      graph: { nodes: GraphNodeInput[]; edges: GraphEdgeInput[]; baseRevision: number; clientMutationId: string },
    ) => {
      saveGraphCalls.push({
        id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        baseRevision: graph.baseRevision,
      });
      savedGraphs.push({ nodes: graph.nodes, edges: graph.edges });
      return Promise.resolve({
        videoProjectId: id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        currentRevision: graph.baseRevision + 1,
      });
    },
  ),
  swapClip: mock((projectId: string, nodeId: string, input: { oldAssetId: string; newAssetId: string }) => {
    swapClipCalls.push({ projectId, nodeId, ...input });
    return Promise.resolve(swapClipResult);
  }),
  deleteVideoAsset: mock((projectId: string, assetId: string) => {
    deleteAssetCalls.push({ projectId, assetId });
    return Promise.resolve();
  }),
  extractQualityReport: mock(() => null),
  videoGraphConflictRevision: (error: unknown) =>
    error instanceof ApiError &&
    error.status === 409 &&
    error.body !== null &&
    typeof error.body === "object" &&
    "code" in error.body &&
    error.body.code === "VIDEO_GRAPH_CONFLICT" &&
    "currentRevision" in error.body &&
    typeof error.body.currentRevision === "number"
      ? error.body.currentRevision
      : null,
}));

const reviseSceneCalls: Array<{ projectId: string; commentId: string; prompt: string }> = [];
let reviseSceneNodeId = "vid-node";
mock.module("../../api/video-comments", () => ({
  createVideoComment: mock((_projectId: string, input: Record<string, unknown>) =>
    Promise.resolve({ id: "created-comment", ...input }),
  ),
  updateVideoComment: mock((_projectId: string, commentId: string, patch: Record<string, unknown>) =>
    Promise.resolve({ id: commentId, ...patch }),
  ),
  deleteVideoComment: mock(() => Promise.resolve()),
  reviseScene: mock((projectId: string, commentId: string, prompt: string) => {
    reviseSceneCalls.push({ projectId, commentId, prompt });
    return Promise.resolve({ jobId: "job-rev", nodeId: reviseSceneNodeId, status: "queued" });
  }),
}));

const {
  useVideoStudioStore,
  useNodeGeneration: _useNodeGeneration,
  resolveRevisionOldAssetId,
} = await import("../video-studio-store");

function store() {
  return useVideoStudioStore.getState();
}

function makeNode(id: string, nodeType: VideoGraphNode["nodeType"] = "image_generation"): VideoGraphNode {
  return {
    id,
    nodeType,
    position: { x: 0, y: 0 },
    config: {},
    createdAt: "2026-05-19T12:00:00Z",
    updatedAt: "2026-05-19T12:00:00Z",
  };
}

function makeJob(over: Partial<VideoGenerationJob> & Pick<VideoGenerationJob, "id">): VideoGenerationJob {
  return {
    id: over.id,
    nodeId: "nodeId" in over ? (over.nodeId ?? null) : "node-1",
    jobType: over.jobType ?? "image",
    status: over.status ?? "running",
    providerJobId: null,
    model: over.model ?? null,
    costUsd: over.costUsd ?? null,
    input: {},
    resultAssetId: over.resultAssetId ?? null,
    error: over.error ?? null,
    attempts: 1,
    createdAt: "2026-05-19T12:00:00Z",
    updatedAt: "2026-05-19T12:00:00Z",
  };
}

function makeAsset(over: Partial<VideoAsset> & Pick<VideoAsset, "id" | "kind">): VideoAsset {
  return {
    id: over.id,
    nodeId: "nodeId" in over ? (over.nodeId ?? null) : null,
    kind: over.kind,
    variantGroupId: null,
    storagePath: over.storagePath ?? `/${over.id}.bin`,
    mimeType: over.mimeType ?? "application/octet-stream",
    sizeBytes: over.sizeBytes ?? 0,
    width: over.width ?? null,
    height: over.height ?? null,
    durationSeconds: over.durationSeconds ?? null,
    metadata: over.metadata ?? {},
    createdAt: over.createdAt ?? "2026-05-19T12:00:00Z",
  };
}

function makeFull(over: Partial<VideoProjectFull> = {}): VideoProjectFull {
  return {
    videoProject: {
      id: "proj-1",
      teamId: "team-1",
      createdBy: null,
      title: "Test",
      platform: "tiktok",
      aspectRatio: "9:16",
      durationTargetSeconds: 15,
      objective: null,
      brandNotes: null,
      finalExportAssetId: null,
      graphRevision: 0,
      status: "draft",
      schemaVersion: 1,
      createdAt: "2026-05-19T12:00:00Z",
      updatedAt: "2026-05-19T12:00:00Z",
      ...over.videoProject,
    },
    nodes: over.nodes ?? [],
    edges: over.edges ?? [],
    assets: over.assets ?? [],
    activeJobs: over.activeJobs ?? [],
    comments: over.comments ?? [],
  };
}

beforeEach(() => {
  saveGraphCalls.length = 0;
  savedGraphs.length = 0;
  getVideoProjectCalls.length = 0;
  getVideoProjectResult = null;
  getVideoProjectError = null;
  cancelJobCalls.length = 0;
  cancelJobError = null;
  swapClipCalls.length = 0;
  deleteAssetCalls.length = 0;
  reviseSceneCalls.length = 0;
  swapClipResult = { clipAssetIds: [], exportStale: false, currentRevision: 0 };
  reviseSceneNodeId = "vid-node";
  store().reset();
});

afterEach(() => {
  store().reset();
});

afterAll(() => {
  mock.module("../../api/video-studio", () => realVideoStudioApiModule);
  mock.module("../../api/video-comments", () => realVideoCommentsApiModule);
});

describe("video-studio-store — per-node generation isolation (T-13 required)", () => {
  it("updating one node's generation state does not touch another node's", () => {
    store().setNodeGeneration("node-a", { status: "running", jobId: "job-a", jobType: "image" });
    store().setNodeGeneration("node-b", { status: "queued", jobId: "job-b", jobType: "video" });

    store().setNodeGeneration("node-a", { status: "failed", error: "provider refused" });

    const a = store().generationByNode["node-a"];
    const b = store().generationByNode["node-b"];
    expect(a?.status).toBe("failed");
    expect(a?.error).toBe("provider refused");
    expect(b?.status).toBe("queued");
    expect(b?.jobId).toBe("job-b");
    expect(b?.jobType).toBe("video");
  });

  it("upsert merges into the existing node state without dropping prior fields", () => {
    store().setNodeGeneration("node-a", { status: "running", jobId: "job-a", jobType: "video" });
    store().setNodeGeneration("node-a", { status: "completed", resultAssetId: "asset-9" });

    const a = store().generationByNode["node-a"];
    expect(a).toEqual({
      status: "completed",
      jobId: "job-a",
      jobType: "video",
      resultAssetId: "asset-9",
    });
  });

  it("an unknown node defaults to pending via the selector", () => {
    expect(_useNodeGeneration.length).toBe(1); // selector takes one arg
    expect(store().generationByNode["never-seen"]).toBeUndefined();
  });
});

describe("video-studio-store — hydrate from full load", () => {
  it("reconstructs per-node generation state from activeJobs", () => {
    const full = makeFull({
      nodes: [makeNode("node-1"), makeNode("node-2", "video_generation")],
      activeJobs: [
        makeJob({ id: "job-1", nodeId: "node-1", status: "running", jobType: "image" }),
        makeJob({ id: "job-2", nodeId: "node-2", status: "polling", jobType: "video" }),
      ],
    });

    store().hydrate(full);

    expect(store().projectId).toBe("proj-1");
    expect(store().graphRevision).toBe(0);
    expect(store().nodes).toHaveLength(2);
    expect(store().generationByNode["node-1"]).toEqual({
      status: "running",
      jobId: "job-1",
      jobType: "image",
      resultAssetId: null,
      error: null,
    });
    expect(store().generationByNode["node-2"]?.status).toBe("polling");
  });

  it("preserves model and cost metadata from durable jobs", () => {
    store().hydrate(
      makeFull({
        nodes: [makeNode("node-1", "video_generation")],
        activeJobs: [
          makeJob({
            id: "job-priced",
            nodeId: "node-1",
            status: "running",
            jobType: "video",
            model: "google/veo-3.1-lite",
            costUsd: "0.42",
          }),
        ],
      }),
    );

    expect(store().generationByNode["node-1"]?.model).toBe("google/veo-3.1-lite");
    expect(store().generationByNode["node-1"]?.costUsd).toBe(0.42);
  });

  it("reconstructs in-flight exports and terminal node jobs", () => {
    const full = makeFull({
      nodes: [makeNode("node-1")],
      activeJobs: [
        makeJob({ id: "exp-1", nodeId: null, jobType: "export", status: "running" }),
        makeJob({ id: "done-1", nodeId: "node-1", status: "completed" }),
      ],
    });

    store().hydrate(full);
    expect(store().generationByNode["node-1"]).toEqual({
      status: "completed",
      jobId: "done-1",
      jobType: "image",
      resultAssetId: null,
      error: null,
    });
    expect(store().exportJob).toEqual({
      status: "running",
      jobId: "exp-1",
      jobType: "export",
      resultAssetId: null,
      error: null,
    });
  });

  it("reconstructs cancelled generation state after a reload", () => {
    store().hydrate(
      makeFull({
        nodes: [makeNode("node-1", "video_generation")],
        activeJobs: [
          makeJob({
            id: "cancelled-1",
            nodeId: "node-1",
            jobType: "video",
            status: "cancelled",
            model: "google/veo-3.1-lite",
            costUsd: "0.12",
          }),
        ],
      }),
    );

    expect(store().generationByNode["node-1"]).toEqual({
      status: "cancelled",
      jobId: "cancelled-1",
      jobType: "video",
      model: "google/veo-3.1-lite",
      costUsd: 0.12,
      resultAssetId: null,
      error: null,
    });
  });

  it("keeps the last playable take when a later retry is cancelled", () => {
    store().hydrate(
      makeFull({
        nodes: [makeNode("node-1", "video_generation")],
        assets: [makeAsset({ id: "take-success", nodeId: "node-1", kind: "generated_clip" })],
        activeJobs: [
          makeJob({
            id: "cancelled-retry",
            nodeId: "node-1",
            jobType: "video",
            status: "cancelled",
            error: null,
            resultAssetId: null,
          }),
        ],
      }),
    );

    expect(store().generationByNode["node-1"]).toEqual(
      expect.objectContaining({ status: "cancelled", jobId: "cancelled-retry", resultAssetId: "take-success" }),
    );
  });

  it("preserves a store-completed node the raced payload has no entry for (non-regressing hydrate)", () => {
    // A node whose completion delta landed while the full-load was in flight:
    // the payload predates the asset commit, so it carries neither an active
    // job nor the asset. Hydrate must keep the store's completed state so the
    // node isn't rolled back to a stale spinner (node jobs have no fallback poll).
    useVideoStudioStore.setState({
      generationByNode: {
        "node-1": { status: "completed", resultAssetId: "asset-fresh", jobType: "video" },
      },
    });
    store().hydrate(makeFull({ nodes: [makeNode("node-1", "video_generation")] }));
    expect(store().generationByNode["node-1"]).toEqual({
      status: "completed",
      resultAssetId: "asset-fresh",
      jobType: "video",
    });
  });

  it("lets a genuine re-queue in the payload win over a store-completed node", () => {
    useVideoStudioStore.setState({
      generationByNode: {
        "node-1": { status: "completed", resultAssetId: "asset-old", jobType: "video" },
      },
    });
    store().hydrate(
      makeFull({
        nodes: [makeNode("node-1", "video_generation")],
        activeJobs: [makeJob({ id: "rejob", nodeId: "node-1", status: "running", jobType: "video" })],
      }),
    );
    expect(store().generationByNode["node-1"]?.status).toBe("running");
  });

  it("does NOT preserve a non-terminal store node the payload dropped", () => {
    useVideoStudioStore.setState({
      generationByNode: { "node-1": { status: "queued", resultAssetId: null, jobType: "video" } },
    });
    store().hydrate(makeFull({ nodes: [makeNode("node-1", "video_generation")] }));
    expect(store().generationByNode["node-1"]).toBeUndefined();
  });

  it("reconstructs failed generation state so retry remains available after reload", () => {
    const full = makeFull({
      nodes: [makeNode("node-1")],
      activeJobs: [makeJob({ id: "failed-1", nodeId: "node-1", status: "failed", error: "provider refused" })],
    });

    store().hydrate(full);

    expect(store().generationByNode["node-1"]).toEqual({
      status: "failed",
      jobId: "failed-1",
      jobType: "image",
      resultAssetId: null,
      error: "provider refused",
    });
  });

  it("keeps a client-side in-flight export through a stale full-load (no export job, no new final)", () => {
    // POST /export set the optimistic job; a full-load fetched BEFORE that
    // POST (connect-time reconcile) must not null it — that disarms the
    // SSE-fallback poll and strands the export UI.
    useVideoStudioStore.setState({
      exportJob: { status: "queued", jobId: "exp-opt", jobType: "export" },
    });
    store().hydrate(makeFull());
    expect(store().exportJob).toEqual({ status: "queued", jobId: "exp-opt", jobType: "export" });
  });

  it("keeps a just-completed final export through a stale full-load (monotonic, no rollback)", () => {
    // The export completed (setFinalExport nulled exportJob and set the asset);
    // a connect-time reconcile whose snapshot predates the commit carries a
    // null final asset. Hydrate must NOT roll the header back to "3 clips ready"
    // or drop the Download link.
    useVideoStudioStore.setState({
      exportJob: null,
      finalExportAssetId: "final-done",
      lastCompletedExportJobId: "exp-done",
    });
    store().hydrate(makeFull());
    expect(store().finalExportAssetId).toBe("final-done");
  });

  it("applies the payload export state when the full-load carries a new final asset", () => {
    useVideoStudioStore.setState({
      exportJob: { status: "queued", jobId: "exp-opt", jobType: "export" },
    });
    store().hydrate(
      makeFull({ videoProject: { finalExportAssetId: "final-new" } as VideoProjectFull["videoProject"] }),
    );
    expect(store().exportJob).toBeNull();
    expect(store().finalExportAssetId).toBe("final-new");
  });

  it("prefers the payload's own in-flight export job over the optimistic one", () => {
    useVideoStudioStore.setState({
      exportJob: { status: "queued", jobId: "exp-opt", jobType: "export" },
    });
    store().hydrate(
      makeFull({ activeJobs: [makeJob({ id: "exp-server", nodeId: null, jobType: "export", status: "running" })] }),
    );
    expect(store().exportJob?.jobId).toBe("exp-server");
  });

  it("drops a stale selectedNodeId when that node no longer exists after hydrate", () => {
    store().selectNode("ghost-node");
    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    expect(store().selectedNodeId).toBeNull();
  });

  it("keeps a still-valid selectedNodeId across hydrate", () => {
    store().selectNode("node-1");
    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    expect(store().selectedNodeId).toBe("node-1");
  });

  it("rebuilds completed state from assets when no in-flight job exists", () => {
    const full = makeFull({
      nodes: [makeNode("node-1", "image_generation"), makeNode("node-2", "video_generation")],
      assets: [
        makeAsset({ id: "asset-img", nodeId: "node-1", kind: "generated_image" }),
        makeAsset({ id: "asset-clip", nodeId: "node-2", kind: "generated_clip" }),
      ],
    });

    store().hydrate(full);

    expect(store().generationByNode["node-1"]).toEqual({
      status: "completed",
      resultAssetId: "asset-img",
      jobType: "image",
    });
    expect(store().generationByNode["node-2"]).toEqual({
      status: "completed",
      resultAssetId: "asset-clip",
      jobType: "video",
    });
  });

  it("in-flight job wins over a completed asset for the same node", () => {
    const full = makeFull({
      nodes: [makeNode("node-1", "image_generation")],
      activeJobs: [makeJob({ id: "job-1", nodeId: "node-1", status: "running", jobType: "image" })],
      assets: [makeAsset({ id: "stale-asset", nodeId: "node-1", kind: "generated_image" })],
    });

    store().hydrate(full);
    expect(store().generationByNode["node-1"]?.status).toBe("running");
    expect(store().generationByNode["node-1"]?.resultAssetId).toBeNull();
  });

  it("latest asset wins when multiple completed assets target one node", () => {
    const full = makeFull({
      nodes: [makeNode("node-1", "image_generation")],
      assets: [
        makeAsset({ id: "older", nodeId: "node-1", kind: "generated_image", createdAt: "2026-05-19T10:00:00Z" }),
        makeAsset({ id: "newer", nodeId: "node-1", kind: "generated_image", createdAt: "2026-05-19T12:00:00Z" }),
      ],
    });

    store().hydrate(full);
    expect(store().generationByNode["node-1"]?.resultAssetId).toBe("newer");
  });

  it("ignores assets pointing at non-generation nodes (uploaded images on image_input)", () => {
    const full = makeFull({
      nodes: [makeNode("node-1", "image_input")],
      assets: [makeAsset({ id: "uploaded", nodeId: "node-1", kind: "uploaded_image" })],
    });

    store().hydrate(full);
    expect(store().generationByNode["node-1"]).toBeUndefined();
  });
});

describe("video-studio-store — debounced autosave", () => {
  type TimerCallback = () => void;
  interface FakeTimer {
    id: number;
    callback: TimerCallback;
    fireAt: number;
  }

  let now = 0;
  let nextTimerId = 1;
  let timers: FakeTimer[] = [];
  let originalSetTimeout: typeof setTimeout;
  let originalClearTimeout: typeof clearTimeout;
  let fakeTimersInstalled = false;

  function installFakeTimers(): void {
    now = 0;
    nextTimerId = 1;
    timers = [];
    originalSetTimeout = globalThis.setTimeout;
    originalClearTimeout = globalThis.clearTimeout;
    (globalThis as unknown as { setTimeout: unknown }).setTimeout = ((callback: TimerCallback, ms: number) => {
      const id = nextTimerId++;
      timers.push({ id, callback, fireAt: now + ms });
      return id;
    }) as unknown as typeof setTimeout;
    (globalThis as unknown as { clearTimeout: unknown }).clearTimeout = ((id: number) => {
      timers = timers.filter((timer) => timer.id !== id);
    }) as unknown as typeof clearTimeout;
    fakeTimersInstalled = true;
  }

  afterEach(() => {
    if (!fakeTimersInstalled) return;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
    fakeTimersInstalled = false;
  });

  function advanceTimersBy(ms: number): void {
    now += ms;
    const ready = timers.filter((timer) => timer.fireAt <= now);
    timers = timers.filter((timer) => timer.fireAt > now);
    for (const timer of ready) timer.callback();
  }

  async function settleAutosave(): Promise<void> {
    // `chainSave` deliberately crosses promise boundaries to serialize writes.
    // Drain those microtasks without making the test wait on wall-clock time.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  it("updateNodeConfig skips no-op patches so selected canvas echoes do not autosave", async () => {
    installFakeTimers();
    const node = { ...makeNode("seq", "clip_sequence"), config: { clipAssetIds: ["clip-a", "clip-b"] } };
    store().hydrate(makeFull({ nodes: [node] }));
    const beforeNodes = store().nodes;

    store().updateNodeConfig("seq", { clipAssetIds: ["clip-a", "clip-b"] });

    expect(store().nodes).toBe(beforeNodes);
    advanceTimersBy(950);
    await settleAutosave();
    expect(saveGraphCalls).toHaveLength(0);
  });

  it("setGraph schedules a debounced save that invokes saveVideoProjectGraph", async () => {
    installFakeTimers();
    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("node-1"), makeNode("node-2")], []);

    expect(saveGraphCalls).toHaveLength(0);

    advanceTimersBy(950);
    await settleAutosave();
    expect(saveGraphCalls).toHaveLength(1);
    expect(saveGraphCalls[0]).toEqual({ id: "proj-1", nodeCount: 2, edgeCount: 0, baseRevision: 0 });
    expect(store().graphRevision).toBe(1);
  });

  it("rapid edits coalesce into a single save", async () => {
    installFakeTimers();
    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    store().setGraph([makeNode("a"), makeNode("b")], []);
    store().setGraph([makeNode("a"), makeNode("b"), makeNode("c")], []);

    advanceTimersBy(950);
    await settleAutosave();
    expect(saveGraphCalls).toHaveLength(1);
    expect(saveGraphCalls[0]?.nodeCount).toBe(3);
  });

  it("flush() persists the pending edit immediately, before the debounce elapses", async () => {
    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a"), makeNode("b")], []);
    expect(saveGraphCalls).toHaveLength(0);

    await store().flush();
    expect(saveGraphCalls).toHaveLength(1);
    expect(saveGraphCalls[0]?.nodeCount).toBe(2);
  });

  it("flush() with no pending edit is a no-op", async () => {
    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    await store().flush();
    expect(saveGraphCalls).toHaveLength(0);
  });

  it("flush() rethrows when the underlying save fails — callers gate Run/Export on it", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const original = saveVideoProjectGraph as unknown as { mockImplementationOnce: (fn: () => unknown) => void };
    original.mockImplementationOnce(() => Promise.reject(new Error("network down")));

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    await expect(store().flush()).rejects.toThrow(/network down/);
  });

  it("flush() serializes behind an in-flight autosave instead of racing a second PUT", async () => {
    installFakeTimers();
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (id: string, g: { nodes: unknown[]; edges: unknown[]; baseRevision: number }) => unknown,
      ) => void;
    };
    let releaseFirst: () => void = () => {};
    m.mockImplementationOnce((id, graph) => {
      saveGraphCalls.push({
        id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        baseRevision: graph.baseRevision,
      });
      return new Promise<{ videoProjectId: string; nodeCount: number; edgeCount: number; currentRevision: number }>(
        (resolve) => {
          releaseFirst = () =>
            resolve({
              videoProjectId: id,
              nodeCount: graph.nodes.length,
              edgeCount: graph.edges.length,
              currentRevision: graph.baseRevision + 1,
            });
        },
      );
    });

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []); // state A
    advanceTimersBy(950); // debounce fires PUT #1, blocks
    await settleAutosave();
    expect(saveGraphCalls).toHaveLength(1); // state A in-flight

    store().setGraph([makeNode("a"), makeNode("b")], []); // state B (newer)
    const flushP = store().flush();
    await settleAutosave();
    // Serialized: PUT #2 must not have started while PUT #1 is in-flight.
    expect(saveGraphCalls).toHaveLength(1);

    releaseFirst(); // PUT #1 resolves → chained PUT #2 runs with latest state
    await flushP;
    expect(saveGraphCalls).toHaveLength(2);
    expect(saveGraphCalls[1]?.nodeCount).toBe(2); // newest snapshot won
    expect(saveGraphCalls[1]?.baseRevision).toBe(1);
    expect(store().graphRevision).toBe(2);
  });

  it("flush() drains an edit made while its first save is in flight", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (
          id: string,
          graph: { nodes: unknown[]; edges: unknown[]; baseRevision: number },
        ) => Promise<{ videoProjectId: string; nodeCount: number; edgeCount: number; currentRevision: number }>,
      ) => void;
    };
    let releaseFirst: () => void = () => {};
    let markFirstStarted: () => void = () => {};
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    m.mockImplementationOnce(
      (id, graph) =>
        new Promise((resolve) => {
          markFirstStarted();
          releaseFirst = () =>
            resolve({
              videoProjectId: id,
              nodeCount: graph.nodes.length,
              edgeCount: graph.edges.length,
              currentRevision: graph.baseRevision + 1,
            });
        }),
    );

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    const flushP = store().flush();
    await firstStarted;

    store().setGraph([makeNode("a"), makeNode("b")], []);
    releaseFirst();
    await flushP;

    expect(saveGraphCalls).toHaveLength(2);
    expect(saveGraphCalls[1]?.nodeCount).toBe(2);
    expect(store().graphDirty).toBe(false);
    expect(store().graphRevision).toBe((saveGraphCalls[1]?.baseRevision ?? -1) + 1);
  });

  it("a still-failing save keeps flush() rejecting, so Run/Export never fire against a stale graph", async () => {
    installFakeTimers();
    // The original guard's intent (commit 9a40bdfb2), preserved: while the
    // server genuinely does not have the graph, flush() must reject so the
    // Run/Export callers bail. The difference from the old behaviour is that
    // flush() now proves it by ATTEMPTING the save rather than trusting a
    // latched flag — note the second saveVideoProjectGraph call below.
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as { mockImplementationOnce: (fn: () => unknown) => void };
    m.mockImplementationOnce(() => Promise.reject(new Error("network down")));
    m.mockImplementationOnce(() => Promise.reject(new Error("network still down")));

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    advanceTimersBy(950); // debounce fires the (failing) PUT
    await settleAutosave();

    expect(store().saveError).toBe(true);
    // Rejecting with the SECOND attempt's error proves flush() actually issued
    // another save instead of short-circuiting on the latched flag (which threw
    // a generic "video graph autosave failed" without touching the network).
    await expect(store().flush()).rejects.toThrow(/network still down/);
    expect(store().saveError).toBe(true);
  });

  it("recovers Run/Export after ONE transient save failure, with no page reload", async () => {
    // Regression: this is the production block. Seconds after a failed autosave
    // the resting state is saveError=true, graphDirty=true, autosaveTimer=null,
    // pendingSave=null — and flush() threw on the latch having issued NO request
    // at all, so Run and Export were dead until a full page reload. A user who
    // stopped editing had no way out: the reload affordance only renders for a
    // conflict (graphConflictRevision !== null), which this state is not.
    installFakeTimers();
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as { mockImplementationOnce: (fn: () => unknown) => void };
    m.mockImplementationOnce(() => Promise.reject(new Error("network blip")));

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    advanceTimersBy(950); // debounce fires the (failing) PUT
    await settleAutosave();

    expect(store().saveError).toBe(true);
    expect(store().graphDirty).toBe(true);
    const callsBefore = saveGraphCalls.length;

    // What pressing Run does. Must retry the save and succeed — no reload.
    await store().flush();

    expect(saveGraphCalls.length).toBe(callsBefore + 1);
    expect(store().saveError).toBe(false);
    expect(store().graphDirty).toBe(false);
  });

  it("our own graph echo arriving BEFORE the PUT resolves raises no conflict", async () => {
    // Production ordering: the graph-save route publishes video_graph_updated
    // after COMMIT but BEFORE writing the HTTP response, so a client's own echo
    // reliably beats its own response back. At that instant graphRevision is
    // still the pre-save value and graphDirty is true — precisely the shape
    // conflict detection keys on, which is how a client's own successful save
    // used to surface as "the canvas changed elsewhere".
    const { dispatchVideoEvent } = await import("../../providers/video-studio-event-dispatch");
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (
          id: string,
          graph: { nodes: unknown[]; edges: unknown[]; baseRevision: number; clientMutationId: string },
        ) => Promise<{ videoProjectId: string; nodeCount: number; edgeCount: number; currentRevision: number }>,
      ) => void;
    };
    let release: () => void = () => {};
    let markStarted: () => void = () => {};
    let issuedMutationId = "";
    let issuedBaseRevision = 0;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    m.mockImplementationOnce(
      (id, graph) =>
        new Promise((resolve) => {
          issuedMutationId = graph.clientMutationId;
          issuedBaseRevision = graph.baseRevision;
          markStarted();
          release = () =>
            resolve({
              videoProjectId: id,
              nodeCount: graph.nodes.length,
              edgeCount: graph.edges.length,
              currentRevision: graph.baseRevision + 1,
            });
        }),
    );

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    const flushP = store().flush();
    await started;

    expect(store().graphDirty).toBe(true); // the conflict-detection precondition
    dispatchVideoEvent(
      {
        type: "video_graph_updated",
        ts: "2026-07-30T12:00:00Z",
        payload: {
          videoProjectId: "proj-1",
          currentRevision: Math.max(store().graphRevision, issuedBaseRevision) + 1,
          focusShotId: null,
          originClientMutationId: issuedMutationId,
        },
      },
      "proj-1",
    );

    expect(store().graphConflictRevision).toBeNull();
    expect(store().saveError).toBe(false);

    release();
    await flushP;
    expect(store().graphConflictRevision).toBeNull();
    expect(store().saveError).toBe(false);
  });

  it("a graph event from someone else still marks a conflict", async () => {
    // The guarantee the self-echo fix must not weaken: a genuine second writer
    // (agent MCP write, another tab) still gets the reload prompt.
    const { dispatchVideoEvent } = await import("../../providers/video-studio-event-dispatch");
    const { hasIssuedMutation } = await import("../video-graph-self-echo");

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []); // dirty; debounce has NOT fired, so nothing is in flight

    const remoteRevision = store().graphRevision + 500; // clear of any acknowledged watermark
    expect(hasIssuedMutation("a-mutation-this-client-never-issued")).toBe(false);

    dispatchVideoEvent(
      {
        type: "video_graph_updated",
        ts: "2026-07-30T12:00:00Z",
        payload: {
          videoProjectId: "proj-1",
          currentRevision: remoteRevision,
          focusShotId: null,
          originClientMutationId: "a-mutation-this-client-never-issued",
        },
      },
      "proj-1",
    );

    expect(store().graphConflictRevision).toBe(remoteRevision);
    expect(store().saveError).toBe(true);
  });

  it("records the mutation id it actually sent, so the echo is recognisable", async () => {
    // The policy itself is unit-tested in video-graph-self-echo.test.ts; this
    // pins the wiring — the store must register the SAME id it puts on the wire.
    const { hasIssuedMutation } = await import("../video-graph-self-echo");
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (
          id: string,
          graph: { nodes: unknown[]; edges: unknown[]; baseRevision: number; clientMutationId: string },
        ) => Promise<{ videoProjectId: string; nodeCount: number; edgeCount: number; currentRevision: number }>,
      ) => void;
    };
    let issued = "";
    m.mockImplementationOnce((id, graph) => {
      issued = graph.clientMutationId;
      return Promise.resolve({
        videoProjectId: id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        currentRevision: graph.baseRevision + 1,
      });
    });

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    await store().flush();

    expect(issued).toBeTruthy();
    expect(hasIssuedMutation(issued)).toBe(true);
    expect(hasIssuedMutation("never-issued")).toBe(false);
  });

  it("a subsequent successful save clears saveError and flush() resolves", async () => {
    installFakeTimers();
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as { mockImplementationOnce: (fn: () => unknown) => void };
    m.mockImplementationOnce(() => Promise.reject(new Error("network down")));

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("a")], []);
    advanceTimersBy(950);
    await settleAutosave();
    expect(store().saveError).toBe(true);

    // Next edit's save succeeds (mock reverts to the default resolving impl).
    store().setGraph([makeNode("a"), makeNode("b")], []);
    await store().flush();
    expect(store().saveError).toBe(false);
  });

  it("keeps local edits dirty and exposes the authoritative revision after a graph conflict", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as { mockImplementationOnce: (fn: () => unknown) => void };
    m.mockImplementationOnce(() =>
      Promise.reject(
        new ApiError({
          status: 409,
          body: { code: "VIDEO_GRAPH_CONFLICT", currentRevision: 4 },
        }),
      ),
    );

    store().hydrate(makeFull({ nodes: [makeNode("node-1")] }));
    store().setGraph([makeNode("local-edit")], []);

    await expect(store().flush()).rejects.toThrow(/API error 409/);
    expect(store().graphDirty).toBe(true);
    expect(store().graphConflictRevision).toBe(4);
  });

  it("replays a non-overlapping local node change over the latest server graph and retries once", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (id: string, graph: { nodes: GraphNodeInput[]; edges: GraphEdgeInput[]; baseRevision: number }) => unknown,
      ) => void;
    };
    m.mockImplementationOnce((id, graph) => {
      saveGraphCalls.push({
        id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        baseRevision: graph.baseRevision,
      });
      savedGraphs.push({ nodes: graph.nodes, edges: graph.edges });
      return Promise.reject(
        new ApiError({
          status: 409,
          body: { code: "VIDEO_GRAPH_CONFLICT", currentRevision: 2 },
        }),
      );
    });
    const nodeA = { ...makeNode("node-a"), config: { prompt: "base a" } };
    const nodeB = { ...makeNode("node-b"), config: { prompt: "base b" } };
    store().hydrate(makeFull({ nodes: [nodeA, nodeB] }));
    getVideoProjectResult = makeFull({
      videoProject: { graphRevision: 2 } as VideoProjectFull["videoProject"],
      nodes: [nodeA, { ...nodeB, config: { prompt: "agent b" } }],
    });

    store().updateNodeConfig("node-a", { prompt: "local a" });
    await store().flush();

    expect(getVideoProjectCalls).toEqual(["proj-1"]);
    expect(saveGraphCalls.map((call) => call.baseRevision)).toEqual([0, 2]);
    const retriedNodes = savedGraphs[1]?.nodes ?? [];
    expect(retriedNodes.find((node) => node.id === "node-a")?.config).toEqual({ prompt: "local a" });
    expect(retriedNodes.find((node) => node.id === "node-b")?.config).toEqual({ prompt: "agent b" });
    expect(store().graphRevision).toBe(3);
    expect(store().graphDirty).toBe(false);
    expect(store().graphConflictRevision).toBeNull();
  });

  it("keeps the local graph and stops before retry when both writers change the same config field", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (id: string, graph: { nodes: GraphNodeInput[]; edges: GraphEdgeInput[]; baseRevision: number }) => unknown,
      ) => void;
    };
    m.mockImplementationOnce((id, graph) => {
      saveGraphCalls.push({
        id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        baseRevision: graph.baseRevision,
      });
      savedGraphs.push({ nodes: graph.nodes, edges: graph.edges });
      return Promise.reject(
        new ApiError({
          status: 409,
          body: { code: "VIDEO_GRAPH_CONFLICT", currentRevision: 2 },
        }),
      );
    });
    const baseNode = { ...makeNode("node-a"), config: { prompt: "base" } };
    store().hydrate(makeFull({ nodes: [baseNode] }));
    getVideoProjectResult = makeFull({
      videoProject: { graphRevision: 2 } as VideoProjectFull["videoProject"],
      nodes: [{ ...baseNode, config: { prompt: "agent" } }],
    });

    store().updateNodeConfig("node-a", { prompt: "local" });
    await expect(store().flush()).rejects.toThrow(/conflict/i);

    expect(saveGraphCalls).toHaveLength(1);
    expect(store().nodes[0]?.config).toEqual({ prompt: "local" });
    expect(store().graphDirty).toBe(true);
    expect(store().graphConflictRevision).toBe(2);
  });

  it("surfaces a save error and preserves the local graph when the conflict-reload fetch fails", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (id: string, graph: { nodes: GraphNodeInput[]; edges: GraphEdgeInput[]; baseRevision: number }) => unknown,
      ) => void;
    };
    m.mockImplementationOnce((id, graph) => {
      saveGraphCalls.push({
        id,
        nodeCount: graph.nodes.length,
        edgeCount: graph.edges.length,
        baseRevision: graph.baseRevision,
      });
      return Promise.reject(
        new ApiError({
          status: 409,
          body: { code: "VIDEO_GRAPH_CONFLICT", currentRevision: 2 },
        }),
      );
    });
    const baseNode = { ...makeNode("node-a"), config: { prompt: "base" } };
    store().hydrate(makeFull({ nodes: [baseNode] }));
    // The conflict reload (getVideoProject) itself fails, so the store can't merge.
    getVideoProjectError = new Error("reload failed");

    store().updateNodeConfig("node-a", { prompt: "local" });
    // The reload failed, so the store re-throws the original 409 conflict error
    // (not a merge-conflict error) after flagging saveError.
    await expect(store().flush()).rejects.toThrow(/409/);

    expect(getVideoProjectCalls).toHaveLength(1);
    expect(store().saveError).toBe(true);
    expect(store().graphConflictRevision).toBe(2);
    expect(store().graphDirty).toBe(true);
    expect(store().nodes[0]?.config).toEqual({ prompt: "local" });
  });

  it("marks an external conflict without replacing the user's unsaved graph", () => {
    store().hydrate(makeFull({ nodes: [makeNode("server-node")] }));
    store().setGraph([makeNode("local-node")], []);

    store().markGraphConflict(7);

    expect(store().nodes.map((node) => node.id)).toEqual(["local-node"]);
    expect(store().graphDirty).toBe(true);
    expect(store().saveError).toBe(true);
    expect(store().graphConflictRevision).toBe(7);
  });

  it("ignores an old project's save result after switching to another project", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (
          id: string,
          graph: { nodes: unknown[]; edges: unknown[]; baseRevision: number },
        ) => Promise<{ videoProjectId: string; nodeCount: number; edgeCount: number; currentRevision: number }>,
      ) => void;
    };
    let releaseOldSave: () => void = () => {};
    m.mockImplementationOnce(
      (id, graph) =>
        new Promise((resolve) => {
          releaseOldSave = () =>
            resolve({
              videoProjectId: id,
              nodeCount: graph.nodes.length,
              edgeCount: graph.edges.length,
              currentRevision: 3,
            });
        }),
    );

    store().hydrate(makeFull({ videoProject: { id: "project-a", graphRevision: 2 } as never }));
    store().setGraph([makeNode("a-local")], []);
    const oldFlush = store().flush();
    await new Promise((resolve) => setTimeout(resolve, 0));

    store().reset();
    store().hydrate(makeFull({ videoProject: { id: "project-b", graphRevision: 11 } as never }));
    releaseOldSave();
    await oldFlush;

    expect(store().projectId).toBe("project-b");
    expect(store().graphRevision).toBe(11);
    expect(store().saveError).toBe(false);
  });

  it("keeps a queued project A snapshot bound to A when project B hydrates", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (
        fn: (
          id: string,
          graph: { nodes: GraphNodeInput[]; edges: GraphEdgeInput[]; baseRevision: number },
        ) => Promise<{ videoProjectId: string; nodeCount: number; edgeCount: number; currentRevision: number }>,
      ) => void;
    };
    let releaseFirstSave: () => void = () => {};
    m.mockImplementationOnce(
      (id, graph) =>
        new Promise((resolve) => {
          saveGraphCalls.push({
            id,
            nodeCount: graph.nodes.length,
            edgeCount: graph.edges.length,
            baseRevision: graph.baseRevision,
          });
          savedGraphs.push({ nodes: graph.nodes, edges: graph.edges });
          releaseFirstSave = () =>
            resolve({
              videoProjectId: id,
              nodeCount: graph.nodes.length,
              edgeCount: graph.edges.length,
              currentRevision: 3,
            });
        }),
    );

    store().hydrate(makeFull({ videoProject: { id: "project-a", graphRevision: 2 } as never }));
    store().setGraph([makeNode("a-1")], []);
    const firstFlush = store().flush();
    await new Promise((resolve) => setTimeout(resolve, 0));

    store().setGraph([makeNode("a-2")], []);
    const secondFlush = store().flush();
    store().hydrate(makeFull({ videoProject: { id: "project-b", graphRevision: 11 } as never }));
    releaseFirstSave();
    await Promise.all([firstFlush, secondFlush]);

    expect(saveGraphCalls).toHaveLength(2);
    expect(saveGraphCalls[1]).toMatchObject({ id: "project-a", baseRevision: 3 });
    expect(savedGraphs[1]?.nodes.map((node) => node.id)).toEqual(["a-2"]);
    expect(store().projectId).toBe("project-b");
    expect(store().graphRevision).toBe(11);
  });

  it("replaceFromServer invalidates an in-flight stale save and clears a conflict", async () => {
    const { saveVideoProjectGraph } = await import("../../api/video-studio");
    const m = saveVideoProjectGraph as unknown as {
      mockImplementationOnce: (fn: () => Promise<never>) => void;
    };
    let rejectOldSave: (error: Error) => void = () => {};
    m.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectOldSave = reject;
        }),
    );

    store().hydrate(makeFull({ videoProject: { id: "proj-1", graphRevision: 2 } as never }));
    store().setGraph([makeNode("local")], []);
    const oldFlush = store().flush();
    await new Promise((resolve) => setTimeout(resolve, 0));

    store().markGraphConflict(7);
    store().replaceFromServer(
      makeFull({
        videoProject: { id: "proj-1", graphRevision: 7 } as never,
        nodes: [makeNode("server")],
      }),
    );
    rejectOldSave(new Error("stale request"));
    await expect(oldFlush).rejects.toThrow(/stale request/);

    expect(store().nodes.map((node) => node.id)).toEqual(["server"]);
    expect(store().graphRevision).toBe(7);
    expect(store().graphDirty).toBe(false);
    expect(store().graphConflictRevision).toBeNull();
    expect(store().saveError).toBe(false);
  });
});

describe("resolveRevisionOldAssetId (Req 11.5)", () => {
  function seqNode(clipAssetIds: string[]): VideoGraphNode {
    return { ...makeNode("seq", "clip_sequence"), config: { clipAssetIds } };
  }

  it("uses the comment's anchored clip when it is in a clip_sequence", () => {
    const old = resolveRevisionOldAssetId({
      commentAssetId: "clip-orig",
      nodeResultAssetId: "node-latest",
      nodes: [seqNode(["clip-orig", "clip-2"])],
    });
    expect(old).toBe("clip-orig");
  });

  it("falls back to the producing node's current clip when the anchor is not sequenced", () => {
    const old = resolveRevisionOldAssetId({
      commentAssetId: "final-export-asset",
      nodeResultAssetId: "node-clip",
      nodes: [seqNode(["node-clip"])],
    });
    expect(old).toBe("node-clip");
  });

  it("returns null when neither the anchor is sequenced nor the node has a clip", () => {
    expect(
      resolveRevisionOldAssetId({ commentAssetId: "x", nodeResultAssetId: null, nodes: [seqNode(["y"])] }),
    ).toBeNull();
  });
});

describe("video-studio-store — scene revision accept (Bonus 11)", () => {
  function comment(over: Record<string, unknown> = {}) {
    return {
      id: "c1",
      videoProjectId: "proj-1",
      videoAssetId: "clip-orig",
      frameX: 0.2,
      frameY: 0.3,
      timecodeSeconds: 4,
      text: "too blue",
      status: "open" as const,
      authorId: null,
      authorName: null,
      createdAt: "2026-05-19T12:00:00Z",
      resolvedAt: null,
      updatedAt: "2026-05-19T12:00:00Z",
      ...over,
    };
  }

  it("reviseScene captures the sequenced clip as the swap target and marks the revision generating", async () => {
    store().hydrate(
      makeFull({
        videoProject: { id: "proj-1" } as never,
        nodes: [{ ...makeNode("seq", "clip_sequence"), config: { clipAssetIds: ["clip-orig"] } }],
        comments: [comment()] as never,
      }),
    );
    reviseSceneNodeId = "vid-node";

    const { nodeId } = await store().reviseScene("c1", "tighter cut");
    expect(nodeId).toBe("vid-node");
    expect(reviseSceneCalls).toEqual([{ projectId: "proj-1", commentId: "c1", prompt: "tighter cut" }]);

    const rev = store().revisionReadyByComment.c1;
    expect(rev?.status).toBe("generating");
    expect(rev?.nodeId).toBe("vid-node");
    expect(rev?.oldAssetId).toBe("clip-orig");
    expect(rev?.newAssetId).toBeNull();
    expect(store().generationByNode["vid-node"]?.status).toBe("queued");
  });

  it("reviseScene keeps only one active targeted scene revision and marks an existing export stale", async () => {
    store().hydrate(
      makeFull({
        videoProject: { id: "proj-1", finalExportAssetId: "final-1", exportStale: false } as never,
        nodes: [
          { ...makeNode("seq", "clip_sequence"), config: { clipAssetIds: ["clip-one", "clip-two"] } },
          makeNode("video-one", "video_generation"),
          makeNode("video-two", "video_generation"),
        ],
        comments: [
          comment({ id: "c1", videoAssetId: "clip-one" }),
          comment({ id: "c2", videoAssetId: "clip-two" }),
        ] as never,
      }),
    );

    reviseSceneNodeId = "video-one";
    await store().reviseScene("c1", "note");
    expect(Object.keys(store().revisionReadyByComment)).toEqual(["c1"]);

    reviseSceneNodeId = "video-two";
    await store().reviseScene("c2", "note");

    expect(Object.keys(store().revisionReadyByComment)).toEqual(["c2"]);
    expect(store().revisionReadyByComment.c2?.nodeId).toBe("video-two");
    expect(store().generationByNode["video-two"]?.status).toBe("queued");
    expect(store().exportStale).toBe(true);
  });

  it("markRevisionReady ignores stale completion from a superseded targeted revision", async () => {
    store().hydrate(
      makeFull({
        videoProject: { id: "proj-1" } as never,
        nodes: [{ ...makeNode("seq", "clip_sequence"), config: { clipAssetIds: ["clip-one", "clip-two"] } }],
        comments: [
          comment({ id: "c1", videoAssetId: "clip-one" }),
          comment({ id: "c2", videoAssetId: "clip-two" }),
        ] as never,
      }),
    );

    reviseSceneNodeId = "video-one";
    await store().reviseScene("c1", "note");
    reviseSceneNodeId = "video-two";
    await store().reviseScene("c2", "note");

    store().markRevisionReady("c1", { nodeId: "video-one", newAssetId: "clip-one-revised" });
    expect(store().revisionReadyByComment.c1).toBeUndefined();
    expect(store().revisionReadyByComment.c2?.status).toBe("generating");

    store().markRevisionReady("c2", { nodeId: "video-two", newAssetId: "clip-two-revised" });
    expect(store().revisionReadyByComment.c2?.status).toBe("ready");
    expect(store().revisionReadyByComment.c2?.newAssetId).toBe("clip-two-revised");
  });

  it("acceptRevision swaps via the resolved clip_sequence node, flips export-stale, and clears the pending revision", async () => {
    store().hydrate(
      makeFull({
        videoProject: { id: "proj-1" } as never,
        nodes: [{ ...makeNode("seq-node", "clip_sequence"), config: { clipAssetIds: ["clip-orig"] } }],
      }),
    );
    useVideoStudioStore.setState({
      revisionReadyByComment: {
        c1: { nodeId: "vid-node", oldAssetId: "clip-orig", newAssetId: "clip-revised", status: "ready" },
      },
    });
    swapClipResult = { clipAssetIds: ["clip-revised"], exportStale: true, currentRevision: 6 };

    await store().acceptRevision("c1");

    expect(swapClipCalls).toEqual([
      { projectId: "proj-1", nodeId: "seq-node", oldAssetId: "clip-orig", newAssetId: "clip-revised" },
    ]);
    expect(store().exportStale).toBe(true);
    expect(store().graphRevision).toBe(6);
    expect(store().revisionReadyByComment.c1).toBeUndefined();
  });

  it("acceptRevision throws (no swap) when no ready revision exists for the comment", async () => {
    store().hydrate(makeFull({ videoProject: { id: "proj-1" } as never }));
    await expect(store().acceptRevision("missing")).rejects.toThrow(/no revised clip is ready/);
    expect(swapClipCalls).toHaveLength(0);
  });

  it("dismissRevision drops the pending revision without calling swap", () => {
    useVideoStudioStore.setState({
      revisionReadyByComment: {
        c1: { nodeId: "vid-node", oldAssetId: "clip-orig", newAssetId: "clip-revised", status: "ready" },
      },
    });
    store().dismissRevision("c1");
    expect(store().revisionReadyByComment.c1).toBeUndefined();
    expect(swapClipCalls).toHaveLength(0);
  });

  it("setFinalExport records the fresh cut and clears export-stale (SSE parity with the worker tx)", () => {
    useVideoStudioStore.setState({
      exportStale: true,
      finalExportAssetId: "old-final",
      exportJob: { status: "running", jobId: "job-export", jobType: "export" },
    });
    store().setFinalExport("new-final");
    expect(store().finalExportAssetId).toBe("new-final");
    expect(store().exportStale).toBe(false);
    expect(store().exportJob).toBeNull();
  });

  it("setExportJob refuses to resurrect an export job the SSE stream already completed", () => {
    store().setFinalExport("final-asset", "job-export");
    store().setExportJob({ status: "queued", jobId: "job-export", jobType: "export" });
    expect(store().exportJob).toBeNull();
    expect(store().finalExportAssetId).toBe("final-asset");

    store().setExportJob({ status: "queued", jobId: "job-export-next", jobType: "export" });
    expect(store().exportJob?.status).toBe("queued");
  });

  it("setExportStale flips the flag so an aspect change can prompt a re-export (§11)", () => {
    useVideoStudioStore.setState({ exportStale: false });
    store().setExportStale(true);
    expect(store().exportStale).toBe(true);
    store().setExportStale(false);
    expect(store().exportStale).toBe(false);
  });
});

describe("video-studio-store — delete asset (scene take)", () => {
  it("calls the API with the active projectId and makes no store mutation (assets are page-owned)", async () => {
    store().hydrate(makeFull());
    await store().deleteAsset("asset-7");
    expect(deleteAssetCalls).toEqual([{ projectId: "proj-1", assetId: "asset-7" }]);
  });

  it("throws without touching the API when there is no active project", async () => {
    await expect(store().deleteAsset("asset-7")).rejects.toThrow(/no active video project/);
    expect(deleteAssetCalls).toHaveLength(0);
  });

  it("propagates an API rejection so the page can keep the take and toast the refusal", async () => {
    store().hydrate(makeFull());
    const { deleteVideoAsset } = await import("../../api/video-studio");
    (deleteVideoAsset as unknown as { mockImplementationOnce: (fn: () => unknown) => void }).mockImplementationOnce(
      () => Promise.reject(new Error("this take is in the sequence")),
    );
    await expect(store().deleteAsset("asset-7")).rejects.toThrow(/in the sequence/);
  });
});

describe("video-studio-store — cancellation rollback", () => {
  it("does not call the cancel API for ambiguous provider outcomes", async () => {
    store().hydrate(
      makeFull({
        videoProject: { id: "proj-1" } as never,
        nodes: [makeNode("node-1", "video_generation")],
        activeJobs: [
          {
            id: "job-1",
            nodeId: "node-1",
            jobType: "video",
            status: "ambiguous",
            resultAssetId: null,
            error: "Provider outcome is unknown",
          } as never,
        ],
      }),
    );

    await store().cancelNodeJob("node-1");

    expect(cancelJobCalls).toEqual([]);
    expect(store().generationByNode["node-1"]?.status).toBe("ambiguous");
  });

  it("restores the in-flight state and records an error when cancellation fails", async () => {
    store().hydrate(
      makeFull({
        nodes: [makeNode("node-1", "video_generation")],
        activeJobs: [makeJob({ id: "job-1", nodeId: "node-1", jobType: "video", status: "polling" })],
      }),
    );
    cancelJobError = new Error("cancel endpoint unavailable");

    await store().cancelNodeJob("node-1");

    expect(cancelJobCalls).toEqual([{ projectId: "proj-1", jobId: "job-1" }]);
    expect(store().generationByNode["node-1"]?.status).toBe("polling");
    expect(store().generationByNode["node-1"]?.error).toMatch(/cancel endpoint unavailable/);
  });

  it("keeps the optimistic cancelled state when the API confirms cancellation", async () => {
    store().hydrate(
      makeFull({
        nodes: [makeNode("node-1", "video_generation")],
        activeJobs: [makeJob({ id: "job-1", nodeId: "node-1", jobType: "video", status: "running" })],
      }),
    );

    await store().cancelNodeJob("node-1");

    expect(store().generationByNode["node-1"]?.status).toBe("cancelled");
    expect(store().generationByNode["node-1"]?.error).toBeNull();
  });
});

describe("video-studio-store — node deletion + undo (delete X button)", () => {
  const edge = (id: string, source: string, target: string): VideoGraphEdge => ({
    id,
    sourceNodeId: source,
    sourceHandle: "out",
    targetNodeId: target,
    targetHandle: "in",
  });

  it("deleteNode removes the node and every edge touching it, returning a snapshot for undo", () => {
    store().setGraph([makeNode("a"), makeNode("b"), makeNode("c")], [edge("e-ab", "a", "b"), edge("e-bc", "b", "c")]);

    const snapshot = store().deleteNode("b");

    expect(store().nodes.map((n) => n.id)).toEqual(["a", "c"]);
    expect(store().edges).toEqual([]);
    expect(snapshot?.node.id).toBe("b");
    expect(snapshot?.edges.map((e) => e.id).sort()).toEqual(["e-ab", "e-bc"]);
  });

  it("deleteNode clears the selection only when the deleted node was the selected one", () => {
    store().setGraph([makeNode("a"), makeNode("b")], []);
    store().selectNode("a");

    store().deleteNode("b");
    expect(store().selectedNodeId).toBe("a"); // unrelated selection survives

    store().deleteNode("a");
    expect(store().selectedNodeId).toBeNull(); // the selected node's deletion clears it
  });

  it("deleteNode is a no-op returning null for an unknown id", () => {
    store().setGraph([makeNode("a")], []);
    expect(store().deleteNode("missing")).toBeNull();
    expect(store().nodes.map((n) => n.id)).toEqual(["a"]);
  });

  it("restoreNode re-inserts the node + its edges and re-selects it (undo)", () => {
    store().setGraph([makeNode("a"), makeNode("b")], [edge("e-ab", "a", "b")]);
    const snap = store().deleteNode("b");
    if (!snap) throw new Error("expected a delete snapshot");

    store().restoreNode(snap.node, snap.edges);

    expect(
      store()
        .nodes.map((n) => n.id)
        .sort(),
    ).toEqual(["a", "b"]);
    expect(store().edges.map((e) => e.id)).toEqual(["e-ab"]);
    expect(store().selectedNodeId).toBe("b");
  });

  it("restoreNode is idempotent — a double undo never duplicates the node or its edges", () => {
    store().setGraph([makeNode("a"), makeNode("b")], [edge("e-ab", "a", "b")]);
    const snap = store().deleteNode("b");
    if (!snap) throw new Error("expected a delete snapshot");

    store().restoreNode(snap.node, snap.edges);
    store().restoreNode(snap.node, snap.edges);

    expect(store().nodes.filter((n) => n.id === "b")).toHaveLength(1);
    expect(store().edges.filter((e) => e.id === "e-ab")).toHaveLength(1);
  });

  it("deleteNode persists the reduced graph on flush (wired end-to-end, not just local state)", async () => {
    useVideoStudioStore.setState({ projectId: "proj-1" }); // autosave no-ops without an active project
    store().setGraph([makeNode("a"), makeNode("b")], []);
    saveGraphCalls.length = 0;
    store().deleteNode("b");
    await store().flush();
    expect(saveGraphCalls.at(-1)?.nodeCount).toBe(1);
  });
});

describe("video-studio-store — comment selection (scrubber ↔ frame overlay)", () => {
  it("selectComment opens and closes the active comment", () => {
    expect(store().selectedCommentId).toBeNull();
    store().selectComment("c-1");
    expect(store().selectedCommentId).toBe("c-1");
    store().selectComment(null);
    expect(store().selectedCommentId).toBeNull();
  });

  it("reset clears the open comment", () => {
    store().selectComment("c-1");
    store().reset();
    expect(store().selectedCommentId).toBeNull();
  });
});
