/**
 * Tests for the video-studio SSE event dispatch.
 *
 * Pattern parity (AGENTS.md) — each event type routes to the correct
 * node, a malformed event is rejected by the Valibot schema, and an event
 * for an unknown node is handled gracefully.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as v from "valibot";
import { installStoragePolyfills } from "../../test-utils/storage-polyfill";

installStoragePolyfills();

const { useVideoStudioStore } = await import("../../stores/video-studio-store");
const { dispatchVideoEvent, VideoStudioEventSchema } = await import("../video-studio-event-dispatch");

const PROJECT_ID = "proj-1";

function dispatch(event: Parameters<typeof dispatchVideoEvent>[0], projectId = PROJECT_ID): void {
  dispatchVideoEvent(event, projectId);
}

function store() {
  return useVideoStudioStore.getState();
}

function completedEvent(
  over: {
    jobId?: string;
    nodeId?: string | null;
    resultAssetId?: string;
    jobType?: "image" | "video" | "export" | "review";
    sourceVideoCommentId?: string;
  } = {},
) {
  return {
    type: "video_job_completed",
    ts: "2026-05-19T12:00:00Z",
    payload: {
      videoProjectId: "proj-1",
      jobId: over.jobId ?? "job-1",
      nodeId: over.nodeId === undefined ? "node-1" : over.nodeId,
      jobType: over.jobType ?? "image",
      resultAssetId: over.resultAssetId ?? "asset-9",
      ...(over.sourceVideoCommentId ? { sourceVideoCommentId: over.sourceVideoCommentId } : {}),
    },
  };
}

function failedEvent(
  over: { jobId?: string; nodeId?: string | null; error?: string; status?: "failed" | "expired" } = {},
) {
  return {
    type: "video_job_failed",
    ts: "2026-05-19T12:00:00Z",
    payload: {
      videoProjectId: "proj-1",
      jobId: over.jobId ?? "job-1",
      nodeId: over.nodeId === undefined ? "node-1" : over.nodeId,
      jobType: "video",
      ...(over.status ? { status: over.status } : {}),
      error: over.error ?? "provider returned failed",
    },
  };
}

beforeEach(() => {
  store().reset();
  useVideoStudioStore.setState({ projectId: PROJECT_ID });
});

afterEach(() => {
  store().reset();
});

describe("VideoStudioEventSchema", () => {
  it("accepts a well-formed completed envelope", () => {
    expect(v.safeParse(VideoStudioEventSchema, completedEvent()).success).toBe(true);
  });

  it("rejects an envelope missing `type`", () => {
    const { type: _drop, ...noType } = completedEvent();
    expect(v.safeParse(VideoStudioEventSchema, noType).success).toBe(false);
  });

  it("rejects an envelope whose payload is not an object", () => {
    expect(v.safeParse(VideoStudioEventSchema, { type: "video_job_completed", ts: "t", payload: "oops" }).success).toBe(
      false,
    );
  });
});

describe("dispatchVideoEvent — routing", () => {
  it("video_job_completed sets the targeted node to completed with the result asset", () => {
    dispatch(completedEvent({ nodeId: "node-1", resultAssetId: "asset-42" }));

    const gen = store().generationByNode["node-1"];
    expect(gen?.status).toBe("completed");
    expect(gen?.resultAssetId).toBe("asset-42");
    expect(gen?.jobId).toBe("job-1");
    expect(gen?.error).toBeNull();
  });

  it("video_job_failed sets the targeted node to failed with the error", () => {
    dispatch(failedEvent({ nodeId: "node-1", error: "content was empty" }));

    const gen = store().generationByNode["node-1"];
    expect(gen?.status).toBe("failed");
    expect(gen?.error).toBe("content was empty");
    expect(gen?.jobType).toBe("video");
  });

  it("video_job_failed can carry an expired terminal status", () => {
    dispatch(failedEvent({ nodeId: "node-1", error: "provider TTL elapsed", status: "expired" }));

    const gen = store().generationByNode["node-1"];
    expect(gen?.status).toBe("expired");
    expect(gen?.error).toBe("provider TTL elapsed");
  });

  it("an event routes only to its own node — siblings are untouched", () => {
    store().setNodeGeneration("node-other", { status: "running", jobId: "job-x", jobType: "image" });
    dispatch(completedEvent({ nodeId: "node-1" }));

    expect(store().generationByNode["node-1"]?.status).toBe("completed");
    // The unrelated node keeps its running state.
    expect(store().generationByNode["node-other"]?.status).toBe("running");
    expect(store().generationByNode["node-other"]?.jobId).toBe("job-x");
  });

  it("video_graph_updated preserves dirty local nodes and exposes the newer server revision", () => {
    useVideoStudioStore.setState({
      projectId: "proj-1",
      graphRevision: 2,
      graphDirty: true,
      nodes: [{ id: "local-node" }] as never,
    });

    dispatch({
      type: "video_graph_updated",
      ts: "t",
      payload: { videoProjectId: "proj-1", currentRevision: 3, focusShotId: "shot-2" },
    });

    expect(store().nodes).toEqual([{ id: "local-node" }]);
    expect(store().graphConflictRevision).toBe(3);
    expect(store().saveError).toBe(true);
  });

  it("a failed event after a running state flips that node to failed", () => {
    store().setNodeGeneration("node-1", { status: "running", jobId: "job-1", jobType: "video" });
    dispatch(failedEvent({ nodeId: "node-1", jobId: "job-1" }));
    expect(store().generationByNode["node-1"]?.status).toBe("failed");
  });

  it("a cancellation event converges another tab and preserves job model/cost", () => {
    store().setNodeGeneration("node-1", { status: "polling", jobId: "job-1", jobType: "video" });

    dispatch({
      type: "video_job_cancelled",
      ts: "t",
      payload: {
        videoProjectId: PROJECT_ID,
        jobId: "job-1",
        nodeId: "node-1",
        jobType: "video",
        model: "google/veo-3.1-lite",
        costUsd: null,
      },
    });

    expect(store().generationByNode["node-1"]).toMatchObject({
      status: "cancelled",
      jobId: "job-1",
      jobType: "video",
      model: "google/veo-3.1-lite",
      costUsd: null,
      error: null,
    });
  });

  it("an ambiguous provider submission blocks retry and remains visible", () => {
    const store = useVideoStudioStore.getState();
    store.setNodeGeneration("node-a", { status: "running", jobId: "job-a", jobType: "video" });

    dispatchVideoEvent(
      {
        type: "video_job_ambiguous",
        ts: "2026-05-19T12:00:00Z",
        payload: {
          videoProjectId: PROJECT_ID,
          jobId: "job-a",
          nodeId: "node-a",
          jobType: "video",
          model: "google/veo-3.1-lite",
          costUsd: null,
          error: "Provider accepted the request but its job id is unknown.",
        },
      },
      PROJECT_ID,
    );

    expect(useVideoStudioStore.getState().generationByNode["node-a"]).toEqual({
      status: "ambiguous",
      jobId: "job-a",
      jobType: "video",
      model: "google/veo-3.1-lite",
      costUsd: null,
      error: "Provider accepted the request but its job id is unknown.",
    });
  });

  it("completion preserves the provider model and actual cost", () => {
    dispatch({
      ...completedEvent({ nodeId: "node-1", resultAssetId: "asset-1" }),
      payload: {
        ...completedEvent({ nodeId: "node-1", resultAssetId: "asset-1" }).payload,
        model: "google/veo-3.1-lite",
        costUsd: 0.42,
      },
    });

    expect(store().generationByNode["node-1"]).toMatchObject({
      status: "completed",
      model: "google/veo-3.1-lite",
      costUsd: 0.42,
    });
  });
});

describe("dispatchVideoEvent — graceful handling", () => {
  it("ignores every event family when its stream project is no longer active", () => {
    store().setNodeGeneration("node-1", { status: "running", jobId: "job-1", jobType: "video" });
    store().upsertComment({
      id: "c1",
      videoProjectId: PROJECT_ID,
      videoAssetId: "asset-9",
      frameX: 0.25,
      frameY: 0.75,
      timecodeSeconds: 2,
      text: "keep",
      status: "open",
      authorId: "u1",
      authorName: "User",
      authorDetachedReason: null,
      createdAt: "2026-05-19T12:00:00Z",
      resolvedAt: null,
      updatedAt: "2026-05-19T12:00:00Z",
    });
    useVideoStudioStore.setState({ projectId: "proj-2" });

    dispatch(completedEvent({ nodeId: "node-1", resultAssetId: "wrong-asset" }), PROJECT_ID);
    dispatch(failedEvent({ nodeId: "node-1", error: "wrong error" }), PROJECT_ID);
    dispatch(
      {
        type: "video_comment_deleted",
        ts: "t",
        payload: { commentId: "c1", videoAssetId: "asset-9" },
      },
      PROJECT_ID,
    );
    dispatch(
      {
        type: "video_review_completed",
        ts: "t",
        payload: {
          videoProjectId: PROJECT_ID,
          jobId: "review-1",
          assetId: "asset-9",
          report: {
            hook: { status: "OK", rationale: "fine" },
            messageClarity: { status: "OK", rationale: "fine" },
            visualConsistency: { status: "OK", rationale: "fine" },
            cta: { status: "OK", rationale: "fine" },
            platformCompliance: { status: "OK", rationale: "fine" },
            safeZones: { status: "OK", rationale: "fine" },
            overallVerdict: "PASS",
            summary: "wrong project",
          },
        },
      },
      PROJECT_ID,
    );

    expect(store().generationByNode["node-1"]?.status).toBe("running");
    expect(store().generationByNode["node-1"]?.resultAssetId).toBeUndefined();
    expect(store().comments.map((comment) => comment.id)).toEqual(["c1"]);
    expect(store().qualityReports["asset-9"]).toBeUndefined();
  });

  it("rejects an event whose payload project disagrees with its stream project", () => {
    dispatch(
      {
        ...completedEvent({ nodeId: "node-1" }),
        payload: { ...completedEvent({ nodeId: "node-1" }).payload, videoProjectId: "proj-2" },
      },
      PROJECT_ID,
    );
    expect(store().generationByNode["node-1"]).toBeUndefined();
  });

  it("ignores a completed event whose payload is malformed (no resultAssetId)", () => {
    dispatch({
      type: "video_job_completed",
      ts: "t",
      payload: { videoProjectId: "proj-1", jobId: "job-1", nodeId: "node-1", jobType: "image" },
    });
    expect(store().generationByNode["node-1"]).toBeUndefined();
  });

  it("an export-complete event (null nodeId, jobType=export) updates finalExportAssetId, not generationByNode", () => {
    expect(store().finalExportAssetId).toBeNull();
    useVideoStudioStore.setState({ exportJob: { status: "running", jobId: "job-export", jobType: "export" } });
    dispatch({
      type: "video_job_completed",
      ts: "t",
      payload: {
        videoProjectId: "proj-1",
        jobId: "job-export",
        nodeId: null,
        jobType: "export",
        resultAssetId: "final-asset-42",
      },
    });
    expect(store().finalExportAssetId).toBe("final-asset-42");
    expect(store().exportJob).toBeNull();
    expect(Object.keys(store().generationByNode)).toHaveLength(0);
  });

  it("a POST /export response that lost the race cannot resurrect a completed export job", () => {
    // The completion event can arrive before the POST /export response
    // resolves; the late setExportJob must not flip the job back to queued
    // (that would pin the header on "Exporting final MP4" forever).
    dispatch({
      type: "video_job_completed",
      ts: "t",
      payload: {
        videoProjectId: "proj-1",
        jobId: "job-export",
        nodeId: null,
        jobType: "export",
        resultAssetId: "final-asset-42",
      },
    });
    store().setExportJob({ status: "queued", jobId: "job-export", jobType: "export" });
    expect(store().exportJob).toBeNull();
    expect(store().finalExportAssetId).toBe("final-asset-42");

    // A genuinely new export job is unaffected by the guard.
    store().setExportJob({ status: "queued", jobId: "job-export-2", jobType: "export" });
    expect(store().exportJob?.status).toBe("queued");
  });

  it("an export-failed event (null nodeId, jobType=export) records the export error", () => {
    dispatch({
      type: "video_job_failed",
      ts: "t",
      payload: {
        videoProjectId: "proj-1",
        jobId: "job-export",
        nodeId: null,
        jobType: "export",
        error: "ffmpeg missing",
      },
    });

    expect(store().exportJob).toEqual({
      status: "failed",
      jobId: "job-export",
      jobType: "export",
      error: "ffmpeg missing",
    });
    expect(Object.keys(store().generationByNode)).toHaveLength(0);
  });

  it("ignores a completed event with a null nodeId that is not an export job", () => {
    dispatch(completedEvent({ nodeId: null }));
    expect(Object.keys(store().generationByNode)).toHaveLength(0);
    expect(store().finalExportAssetId).toBeNull();
  });

  it("an event for an unknown node still records that node's state (graph may lag SSE)", () => {
    dispatch(completedEvent({ nodeId: "node-ghost" }));
    expect(store().generationByNode["node-ghost"]?.status).toBe("completed");
    expect(store().nodes).toHaveLength(0);
  });

  it("ignores an unknown event type without throwing", () => {
    expect(() => dispatch({ type: "video_job_progress", ts: "t", payload: { nodeId: "node-1" } })).not.toThrow();
    expect(store().generationByNode["node-1"]).toBeUndefined();
  });
});

describe("dispatchVideoEvent — scene revision (Bonus 11)", () => {
  function wireSequence(originalClipId = "clip-orig") {
    store().setGraph(
      [
        {
          id: "vid-node",
          nodeType: "video_generation",
          position: { x: 0, y: 0 },
          config: {},
          createdAt: "t",
          updatedAt: "t",
        },
        {
          id: "seq-node",
          nodeType: "clip_sequence",
          position: { x: 1, y: 0 },
          config: { clipAssetIds: [originalClipId] },
          createdAt: "t",
          updatedAt: "t",
        },
      ] as never,
      [
        {
          id: "e1",
          sourceNodeId: "vid-node",
          sourceHandle: "out",
          targetNodeId: "seq-node",
          targetHandle: "clip",
        },
      ] as never,
    );
    useVideoStudioStore.setState({ graphDirty: false, graphConflictRevision: null, saveError: false });
  }

  function seqClipIds(): string[] {
    const seq = store().nodes.find((n) => n.id === "seq-node");
    const ids = (seq?.config as Record<string, unknown>)?.clipAssetIds;
    return Array.isArray(ids) ? (ids as string[]) : [];
  }

  it("a normal video completion leaves server-owned sequence membership clean for graph reconcile", () => {
    wireSequence("clip-orig");
    dispatch(completedEvent({ nodeId: "vid-node", jobType: "video", resultAssetId: "clip-new" }));
    expect(seqClipIds()).toEqual(["clip-orig"]);
    expect(store().generationByNode["vid-node"]?.resultAssetId).toBe("clip-new");
    expect(store().selectedNodeId).toBe("vid-node");
    expect(store().graphDirty).toBe(false);
    expect(store().graphConflictRevision).toBeNull();
  });

  it("a queued re-run keeps the prior take so the next completion replaces scene-keyed (F1 regression)", () => {
    // handleRun marks a re-run queued WITHOUT nulling resultAssetId; the prior
    // take must survive so the completion dispatch finds and REPLACES it.
    wireSequence("clip-orig");
    store().setNodeGeneration("vid-node", {
      status: "completed",
      jobId: "job-0",
      jobType: "video",
      resultAssetId: "clip-orig",
    });
    // Simulate handleRun's re-run patch (status only — the fixed shape).
    store().setNodeGeneration("vid-node", { status: "queued", error: null });
    expect(store().generationByNode["vid-node"]?.resultAssetId).toBe("clip-orig");

    dispatch(completedEvent({ nodeId: "vid-node", jobType: "video", resultAssetId: "clip-new" }));
    expect(store().generationByNode["vid-node"]?.resultAssetId).toBe("clip-new");
    expect(seqClipIds()).toEqual(["clip-orig"]);
    expect(store().graphDirty).toBe(false);
  });

  it("a revision completion does NOT append to the sequence — it records a ready revision", () => {
    wireSequence("clip-orig");
    dispatch(
      completedEvent({
        nodeId: "vid-node",
        jobType: "video",
        resultAssetId: "clip-revised",
        sourceVideoCommentId: "c1",
      }),
    );
    expect(seqClipIds()).toEqual(["clip-orig"]);
    expect(store().generationByNode["vid-node"]?.status).toBe("completed");
    expect(store().generationByNode["vid-node"]?.resultAssetId).toBe("clip-revised");
    const rev = store().revisionReadyByComment["c1"];
    expect(rev?.status).toBe("ready");
    expect(rev?.nodeId).toBe("vid-node");
    expect(rev?.newAssetId).toBe("clip-revised");
  });

  it("markRevisionReady preserves the oldAssetId captured at revise time", () => {
    store().markRevisionReady("c1", { nodeId: "vid-node", newAssetId: "clip-revised" });
    const seeded = store().revisionReadyByComment["c1"];
    expect(seeded?.oldAssetId).toBeNull(); // no prior capture → null fallback

    useVideoStudioStore.setState((s) => ({
      revisionReadyByComment: {
        ...s.revisionReadyByComment,
        c2: { nodeId: "vid-node", oldAssetId: "clip-orig", newAssetId: null, status: "generating" as const },
      },
    }));
    dispatch(
      completedEvent({
        nodeId: "vid-node",
        jobType: "video",
        resultAssetId: "clip-revised-2",
        sourceVideoCommentId: "c2",
      }),
    );
    const rev = store().revisionReadyByComment["c2"];
    expect(rev?.status).toBe("ready");
    expect(rev?.oldAssetId).toBe("clip-orig"); // survived the SSE (which only knows the new clip)
    expect(rev?.newAssetId).toBe("clip-revised-2");
  });
});

describe("dispatchVideoEvent — comments", () => {
  function comment(over: Record<string, unknown> = {}) {
    return {
      id: "c1",
      videoProjectId: "proj-1",
      videoAssetId: "asset-9",
      frameX: 0.25,
      frameY: 0.75,
      timecodeSeconds: 2,
      text: "too blue",
      status: "open",
      authorId: "u1",
      authorName: "User",
      authorDetachedReason: null,
      createdAt: "2026-05-19T12:00:00Z",
      resolvedAt: null,
      updatedAt: "2026-05-19T12:00:00Z",
      ...over,
    };
  }

  it("video_comment_created upserts the comment into the store", () => {
    dispatch({ type: "video_comment_created", ts: "t", payload: { comment: comment() } });
    expect(store().comments).toHaveLength(1);
    expect(store().comments[0]?.id).toBe("c1");
  });

  it("video_comment_resolved replaces the existing comment by id (no duplicate)", () => {
    dispatch({ type: "video_comment_created", ts: "t", payload: { comment: comment() } });
    dispatch({
      type: "video_comment_resolved",
      ts: "t",
      payload: { comment: comment({ status: "resolved", resolvedAt: "2026-05-19T13:00:00Z" }) },
    });
    expect(store().comments).toHaveLength(1);
    expect(store().comments[0]?.status).toBe("resolved");
  });

  it("video_comment_deleted removes the comment by id", () => {
    dispatch({ type: "video_comment_created", ts: "t", payload: { comment: comment() } });
    dispatch({
      type: "video_comment_deleted",
      ts: "t",
      payload: { commentId: "c1", videoAssetId: "asset-9" },
    });
    expect(store().comments).toHaveLength(0);
  });

  it("ignores a malformed comment payload (unknown status)", () => {
    dispatch({ type: "video_comment_created", ts: "t", payload: { comment: comment({ status: "bogus" }) } });
    expect(store().comments).toHaveLength(0);
  });
});

describe("dispatchVideoEvent — quality review", () => {
  function report(over: Record<string, unknown> = {}) {
    const ok = { status: "OK", rationale: "fine" };
    return {
      hook: ok,
      messageClarity: ok,
      visualConsistency: ok,
      cta: ok,
      platformCompliance: ok,
      safeZones: ok,
      overallVerdict: "PASS",
      summary: "looks good",
      ...over,
    };
  }

  it("video_review_completed stores the report keyed by asset id", () => {
    dispatch({
      type: "video_review_completed",
      ts: "t",
      payload: { videoProjectId: "proj-1", jobId: "rev-1", assetId: "final-1", report: report() },
    });
    expect(store().qualityReports["final-1"]?.overallVerdict).toBe("PASS");
    expect(store().qualityReports["final-1"]?.hook.status).toBe("OK");
  });

  it("ignores a malformed review report (missing a criterion)", () => {
    const bad = report() as Record<string, unknown>;
    delete bad.cta;
    dispatch({
      type: "video_review_completed",
      ts: "t",
      payload: { videoProjectId: "proj-1", jobId: "rev-1", assetId: "final-1", report: bad },
    });
    expect(store().qualityReports["final-1"]).toBeUndefined();
  });
});
