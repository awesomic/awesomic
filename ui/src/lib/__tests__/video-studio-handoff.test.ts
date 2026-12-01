import { describe, expect, it } from "bun:test";
import {
  buildVideoStudioAgentCanvasHref,
  buildVideoStudioGeneratedPreviewHref,
  buildVideoStudioHandoffHref,
  extractVideoStudioHandoff,
} from "../video-studio-handoff";

const TOOL_NAME = "mcp__video_studio__save_video_studio_composition";

describe("extractVideoStudioHandoff", () => {
  it("extracts a canonical generated shot result", () => {
    expect(
      extractVideoStudioHandoff("mcp__video_studio__video_generate_shot", {
        project_id: "project-1",
        shot_id: "shot-1",
        file_path: "video/assets/shots/shot-1/take-shot-1.mp4",
        file_id: "file-1",
        job_id: "job-1",
      }),
    ).toEqual({
      kind: "generate",
      projectId: "project-1",
      shotId: "shot-1",
      filePath: "video/assets/shots/shot-1/take-shot-1.mp4",
      fileId: "file-1",
      jobId: "job-1",
    });
  });
  it("extracts a saved composition result from an MCP text payload", () => {
    const handoff = extractVideoStudioHandoff(TOOL_NAME, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            video_project_id: "00000000-0000-4000-8000-000000000001",
            node_count: 9,
            edge_count: 8,
            generation_node_ids: ["v1", "v2", "v3", "v4"],
            clip_sequence_node_id: "sequence-1",
            note: "Graph saved.",
          }),
        },
      ],
    });

    expect(handoff).toEqual({
      kind: "composition",
      videoProjectId: "00000000-0000-4000-8000-000000000001",
      nodeCount: 9,
      edgeCount: 8,
      generationNodeIds: ["v1", "v2", "v3", "v4"],
      clipSequenceNodeId: "sequence-1",
      focusShotId: null,
      currentRevision: null,
      appliedOperationCount: null,
      note: "Graph saved.",
    });
  });

  it("extracts a semantic edit result with the shot the panel should focus", () => {
    expect(
      extractVideoStudioHandoff("mcp__video_studio__apply_video_studio_edit", {
        video_project_id: "00000000-0000-4000-8000-000000000001",
        node_count: 5,
        edge_count: 4,
        current_revision: 8,
        applied_operation_count: 2,
        focus_shot_id: "00000000-0000-4000-8000-000000000002",
      }),
    ).toMatchObject({
      kind: "edit",
      currentRevision: 8,
      appliedOperationCount: 2,
      focusShotId: "00000000-0000-4000-8000-000000000002",
    });
  });

  it("returns null for unrelated tools or malformed results", () => {
    expect(extractVideoStudioHandoff("Read", { video_project_id: "p" })).toBeNull();
    expect(extractVideoStudioHandoff(TOOL_NAME, { video_project_id: "p" })).toBeNull();
  });

  it("extracts queued run and export results for task-side handoff", () => {
    expect(
      extractVideoStudioHandoff("mcp__video_studio__run_video_studio_node", {
        video_project_id: "project-1",
        node_id: "shot-2",
        job_id: "job-run",
        job_type: "video",
        status: "queued",
        current_revision: 7,
        idempotent_replay: false,
      }),
    ).toMatchObject({
      kind: "run",
      videoProjectId: "project-1",
      nodeId: "shot-2",
      jobId: "job-run",
      status: "queued",
    });
    expect(
      extractVideoStudioHandoff("mcp__video_studio__export_video_studio_sequence", {
        video_project_id: "project-1",
        job_id: "job-export",
        job_type: "export",
        status: "queued",
        current_revision: 7,
        idempotent_replay: true,
      }),
    ).toMatchObject({ kind: "export", videoProjectId: "project-1", jobId: "job-export", status: "queued" });
  });
});

describe("buildVideoStudioHandoffHref", () => {
  it("points at the project and focuses the generated clip sequence node", () => {
    expect(
      buildVideoStudioHandoffHref({
        kind: "composition",
        videoProjectId: "project-1",
        clipSequenceNodeId: "seq 1",
        nodeCount: 3,
        edgeCount: 2,
        generationNodeIds: ["v1"],
        focusShotId: null,
        currentRevision: 1,
        appliedOperationCount: null,
      }),
    ).toBe("/video-studio/project-1?focus_node=seq+1&handoff=agent");
  });

  it("keeps an agent handoff inside the task right-side Video Studio panel", () => {
    const href = buildVideoStudioHandoffHref(
      {
        kind: "edit",
        videoProjectId: "project-1",
        clipSequenceNodeId: null,
        nodeCount: 3,
        edgeCount: 2,
        generationNodeIds: [],
        focusShotId: "shot-2",
        currentRevision: 4,
        appliedOperationCount: 1,
      },
      "task-1",
    );

    expect(href).toBe("/tasks/task-1?view=video&video=project-1&shot=shot-2&node_type=video_generation&handoff=agent");
  });

  it("focuses a queued run's shot and opens a queued export at project level", () => {
    expect(
      buildVideoStudioHandoffHref(
        {
          kind: "run",
          videoProjectId: "project-1",
          nodeId: "shot-2",
          jobId: "job-run",
          jobType: "video",
          status: "queued",
          currentRevision: 7,
          idempotentReplay: false,
        },
        "task-1",
      ),
    ).toBe("/tasks/task-1?view=video&video=project-1&shot=shot-2&node_type=video_generation&handoff=agent");
    expect(
      buildVideoStudioHandoffHref(
        {
          kind: "export",
          videoProjectId: "project-1",
          nodeId: null,
          jobId: "job-export",
          jobType: "export",
          status: "queued",
          currentRevision: 7,
          idempotentReplay: false,
        },
        "task-1",
      ),
    ).toBe("/tasks/task-1?view=video&video=project-1&handoff=agent");
  });
});

describe("generated shot CTA hrefs", () => {
  const handoff = {
    kind: "generate" as const,
    projectId: "project-1",
    shotId: "shot-1",
    filePath: "video/assets/shots/shot 1/take.mp4",
    fileId: "file-1",
    jobId: "job-1",
  };

  it("routes watching to the exact file preview and editing to the timeline", () => {
    expect(buildVideoStudioGeneratedPreviewHref(handoff, "task-1")).toBe(
      "/tasks/task-1?view=preview&file=video%2Fassets%2Fshots%2Fshot+1%2Ftake.mp4",
    );
    expect(buildVideoStudioHandoffHref(handoff, "task-1")).toBe("/tasks/task-1?view=video");
  });
});

describe("buildVideoStudioAgentCanvasHref", () => {
  it("opens an exact video project in the task-side agent canvas", () => {
    expect(buildVideoStudioAgentCanvasHref("task / 1", "video / 2")).toBe(
      "/tasks/task%20%2F%201?view=video&video=video+%2F+2",
    );
  });
});
