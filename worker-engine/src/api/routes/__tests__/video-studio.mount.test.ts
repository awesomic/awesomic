import { describe, expect, test } from "bun:test";
import { matchRouteEntry, type RouteEntry } from "@/api/route-registry.ts";
import { buildServerRouteEntries } from "@/api/server-route-entries.ts";

function findVideoStudioEntries() {
  const handler = async () => new Response("ok");
  const scope = new Proxy(
    {
      wrappedListVideoProjects: handler,
      wrappedPutProjectVideoComposition: handler,
      wrappedPostProjectVideoExport: handler,
      wrappedPostProjectVideoAsset: handler,
      wrappedCreateVideoProject: handler,
      wrappedGetOrCreateVideoAgentTask: handler,
      wrappedGetVideoProject: handler,
      wrappedUpdateVideoProject: handler,
      wrappedDeleteVideoProject: handler,
      wrappedSaveVideoProjectGraph: handler,
      wrappedDraftStoryboardComposition: handler,
      wrappedPreviewStoryboardComposition: handler,
      wrappedApplyStoryboardComposition: handler,
      wrappedGenerateVideoNode: handler,
      wrappedCancelVideoJob: handler,
      wrappedGetVideoJob: handler,
      wrappedExportVideoProject: handler,
      wrappedVideoProjectEvents: handler,
      wrappedGetVideoAsset: handler,
      wrappedDeleteVideoAsset: handler,
      wrappedVideoImageUploadInit: handler,
      wrappedVideoImageStreamUpload: handler,
      wrappedVideoImageUploadComplete: handler,
      wrappedSwapClip: handler,
      wrappedCreateVideoComment: handler,
      wrappedUpdateVideoComment: handler,
      wrappedDeleteVideoComment: handler,
      wrappedReviseScene: handler,
    },
    { get: (target, key) => (key in target ? (target as Record<string, unknown>)[key as string] : undefined) },
  );
  const entries = buildServerRouteEntries(scope as never).filter(Boolean) as RouteEntry[];
  return entries.filter((entry) => entry.id.startsWith("video.") || entry.id.startsWith("projects.video."));
}

describe("Video Studio route wiring", () => {
  test("buildServerRouteEntries registers the full restored Studio API", () => {
    const entries = findVideoStudioEntries();
    expect(entries.map((entry) => entry.id).sort()).toEqual(
      [
        "projects.video.composition.put",
        "projects.video.export.post",
        "projects.video.asset.post",
        "video.project.asset.delete",
        "video.project.asset.get",
        "video.project.agent-task",
        "video.project.clip-sequence.swap",
        "video.project.comments.create",
        "video.project.comments.delete",
        "video.project.comments.revise",
        "video.project.comments.update",
        "video.project.delete",
        "video.project.events",
        "video.project.export",
        "video.project.get",
        "video.project.graph",
        "video.project.image-upload.complete",
        "video.project.image-upload.init",
        "video.project.image-upload.stream",
        "video.project.job.cancel",
        "video.project.job.get",
        "video.project.node.generate",
        "video.project.storyboard.apply",
        "video.project.storyboard.draft",
        "video.project.storyboard.preview",
        "video.project.update",
        "video.projects.create",
        "video.projects.list",
      ].sort(),
    );
  });

  test("full Studio routes match nested UUID endpoints", () => {
    const entries = findVideoStudioEntries();
    const generate = entries.find((entry) => entry.id === "video.project.node.generate");
    const revise = entries.find((entry) => entry.id === "video.project.comments.revise");
    const streamUpload = entries.find((entry) => entry.id === "video.project.image-upload.stream");
    const agentTask = entries.find((entry) => entry.id === "video.project.agent-task");
    const composition = entries.find((entry) => entry.id === "projects.video.composition.put");
    const exportWrite = entries.find((entry) => entry.id === "projects.video.export.post");
    const assetWrite = entries.find((entry) => entry.id === "projects.video.asset.post");

    expect(
      composition &&
        matchRouteEntry(composition, {
          method: "PUT",
          pathname: "/projects/00000000-0000-4000-8000-000000000001/video/composition",
        })?.params,
    ).toEqual({ projectId: "00000000-0000-4000-8000-000000000001" });
    expect(
      assetWrite &&
        matchRouteEntry(assetWrite, {
          method: "POST",
          pathname: "/projects/00000000-0000-4000-8000-000000000001/video/asset",
        })?.params,
    ).toEqual({ projectId: "00000000-0000-4000-8000-000000000001" });
    expect(
      exportWrite &&
        matchRouteEntry(exportWrite, {
          method: "POST",
          pathname: "/projects/00000000-0000-4000-8000-000000000001/video/export",
        })?.params,
    ).toEqual({ projectId: "00000000-0000-4000-8000-000000000001" });

    expect(
      agentTask &&
        matchRouteEntry(agentTask, {
          method: "POST",
          pathname: "/video-projects/00000000-0000-4000-8000-000000000001/agent-task",
        })?.params,
    ).toEqual({ videoProjectId: "00000000-0000-4000-8000-000000000001" });

    expect(
      generate &&
        matchRouteEntry(generate, {
          method: "POST",
          pathname:
            "/video-projects/00000000-0000-4000-8000-000000000001/nodes/00000000-0000-4000-8000-000000000002/generate",
        })?.params,
    ).toEqual({
      videoProjectId: "00000000-0000-4000-8000-000000000001",
      nodeId: "00000000-0000-4000-8000-000000000002",
    });
    expect(
      revise &&
        matchRouteEntry(revise, {
          method: "POST",
          pathname:
            "/video-projects/00000000-0000-4000-8000-000000000001/comments/00000000-0000-4000-8000-000000000003/revise",
        })?.params,
    ).toEqual({
      videoProjectId: "00000000-0000-4000-8000-000000000001",
      commentId: "00000000-0000-4000-8000-000000000003",
    });
    expect(
      streamUpload &&
        matchRouteEntry(streamUpload, {
          method: "PUT",
          pathname:
            "/video-projects/00000000-0000-4000-8000-000000000001/images/00000000-0000-4000-8000-000000000004/stream-upload",
        })?.params,
    ).toEqual({
      videoProjectId: "00000000-0000-4000-8000-000000000001",
      uploadId: "00000000-0000-4000-8000-000000000004",
    });
  });
});
