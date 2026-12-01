import { buildAgentV2RouteSearchParams } from "./agent-v2-route-state";

interface VideoStudioGraphHandoff {
  kind: "composition" | "edit";
  videoProjectId: string;
  nodeCount: number;
  edgeCount: number;
  generationNodeIds: string[];
  clipSequenceNodeId: string | null;
  focusShotId: string | null;
  currentRevision: number | null;
  appliedOperationCount: number | null;
  note?: string;
}

interface VideoStudioJobHandoff {
  kind: "run" | "export";
  videoProjectId: string;
  nodeId: string | null;
  jobId: string;
  jobType: "video" | "export";
  status: "queued";
  currentRevision: number;
  idempotentReplay: boolean;
}

interface CanonicalVideoGenerateHandoff {
  kind: "generate";
  projectId: string;
  shotId: string;
  filePath: string;
  fileId: string;
  jobId: string;
}

export type VideoStudioHandoff = VideoStudioGraphHandoff | VideoStudioJobHandoff | CanonicalVideoGenerateHandoff;

const SAVE_COMPOSITION_TOOL = "mcp__video_studio__save_video_studio_composition";
const APPLY_EDIT_TOOL = "mcp__video_studio__apply_video_studio_edit";
const RUN_NODE_TOOL = "mcp__video_studio__run_video_studio_node";
const EXPORT_SEQUENCE_TOOL = "mcp__video_studio__export_video_studio_sequence";
const GENERATE_SHOT_TOOL = "mcp__video_studio__video_generate_shot";

export function extractVideoStudioHandoff(toolName: string, result: unknown): VideoStudioHandoff | null {
  if (
    toolName !== SAVE_COMPOSITION_TOOL &&
    toolName !== APPLY_EDIT_TOOL &&
    toolName !== RUN_NODE_TOOL &&
    toolName !== EXPORT_SEQUENCE_TOOL &&
    toolName !== GENERATE_SHOT_TOOL
  )
    return null;
  const payload = unwrapResultPayload(result);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const obj = payload as Record<string, unknown>;

  if (toolName === GENERATE_SHOT_TOOL) {
    const projectId = stringField(obj, "projectId", "project_id");
    const shotId = stringField(obj, "shotId", "shot_id");
    const filePath = stringField(obj, "filePath", "file_path");
    const fileId = stringField(obj, "fileId", "file_id");
    const jobId = stringField(obj, "jobId", "job_id");
    if (!projectId || !shotId || !filePath || !fileId || !jobId) return null;
    return { kind: "generate", projectId, shotId, filePath, fileId, jobId };
  }

  const videoProjectId = stringField(obj, "videoProjectId", "video_project_id");
  if (!videoProjectId) return null;
  if (toolName === RUN_NODE_TOOL || toolName === EXPORT_SEQUENCE_TOOL) {
    const nodeId = stringField(obj, "nodeId", "node_id");
    const jobId = stringField(obj, "jobId", "job_id");
    const jobType = stringField(obj, "jobType", "job_type");
    const status = stringField(obj, "status");
    const currentRevision = numberField(obj, "currentRevision", "current_revision");
    const idempotentReplay = booleanField(obj, "idempotentReplay", "idempotent_replay");
    const isRun = toolName === RUN_NODE_TOOL;
    if (
      !jobId ||
      status !== "queued" ||
      currentRevision === null ||
      idempotentReplay === null ||
      (isRun ? !nodeId || jobType !== "video" : jobType !== "export")
    )
      return null;
    return {
      kind: isRun ? "run" : "export",
      videoProjectId,
      nodeId: isRun ? nodeId : null,
      jobId,
      jobType: isRun ? "video" : "export",
      status,
      currentRevision,
      idempotentReplay,
    };
  }

  const clipSequenceNodeId = stringField(obj, "clipSequenceNodeId", "clip_sequence_node_id");
  const focusShotId = stringField(obj, "focusShotId", "focus_shot_id");
  const nodeCount = numberField(obj, "nodeCount", "node_count");
  const edgeCount = numberField(obj, "edgeCount", "edge_count");
  const generationNodeIds = stringArrayField(obj, "generationNodeIds", "generation_node_ids") ?? [];
  const currentRevision = numberField(obj, "currentRevision", "current_revision");
  const appliedOperationCount = numberField(obj, "appliedOperationCount", "applied_operation_count");
  if (nodeCount === null || edgeCount === null) return null;
  if (toolName === SAVE_COMPOSITION_TOOL && !clipSequenceNodeId) return null;
  if (toolName === APPLY_EDIT_TOOL && (currentRevision === null || appliedOperationCount === null)) return null;

  const note = stringField(obj, "note");
  return {
    kind: toolName === APPLY_EDIT_TOOL ? "edit" : "composition",
    videoProjectId,
    nodeCount,
    edgeCount,
    generationNodeIds,
    clipSequenceNodeId,
    focusShotId,
    currentRevision,
    appliedOperationCount,
    ...(note ? { note } : {}),
  };
}

export function buildVideoStudioHandoffHref(handoff: VideoStudioHandoff, taskId?: string): string {
  if (handoff.kind === "generate" && taskId) {
    const query = buildAgentV2RouteSearchParams(new URLSearchParams(), { mode: "video" });
    return `/tasks/${encodeURIComponent(taskId)}?${query.toString()}`;
  }
  let focusNodeId: string | null;
  let focusNodeType: "video_generation" | null;
  if (handoff.kind === "generate") {
    focusNodeId = handoff.shotId;
    focusNodeType = "video_generation";
  } else if (handoff.kind === "run") {
    focusNodeId = handoff.nodeId;
    focusNodeType = "video_generation";
  } else if (handoff.kind === "export") {
    focusNodeId = null;
    focusNodeType = null;
  } else if (handoff.kind === "composition" || handoff.kind === "edit") {
    focusNodeId = handoff.focusShotId ?? handoff.clipSequenceNodeId;
    focusNodeType = handoff.focusShotId ? "video_generation" : null;
  } else {
    focusNodeId = null;
    focusNodeType = null;
  }
  if (taskId) {
    const query = buildAgentV2RouteSearchParams(new URLSearchParams(), {
      mode: "video",
      videoProjectId: handoff.kind === "generate" ? handoff.projectId : handoff.videoProjectId,
      videoShotId: focusNodeId,
      videoNodeType: focusNodeType,
      videoAssetId: null,
    });
    query.set("handoff", "agent");
    return `/tasks/${encodeURIComponent(taskId)}?${query.toString()}`;
  }
  const qs = new URLSearchParams();
  if (focusNodeId) qs.set("focus_node", focusNodeId);
  qs.set("handoff", "agent");
  return `/video-studio/${encodeURIComponent(handoff.kind === "generate" ? handoff.projectId : handoff.videoProjectId)}?${qs.toString()}`;
}

export function buildVideoStudioGeneratedPreviewHref(handoff: CanonicalVideoGenerateHandoff, taskId: string): string {
  const query = buildAgentV2RouteSearchParams(new URLSearchParams(), {
    mode: "preview",
    filePath: handoff.filePath,
  });
  return `/tasks/${encodeURIComponent(taskId)}?${query.toString()}`;
}

/** Route a draft chat directly into the agent-controlled view of one Video Studio project. */
export function buildVideoStudioAgentCanvasHref(taskId: string, videoProjectId: string): string {
  const query = buildAgentV2RouteSearchParams(new URLSearchParams(), {
    mode: "video",
    videoProjectId,
    videoShotId: null,
    videoNodeType: null,
    videoAssetId: null,
  });
  return `/tasks/${encodeURIComponent(taskId)}?${query.toString()}`;
}

function unwrapResultPayload(value: unknown): unknown {
  const parsed = parseJsonString(value);
  if (parsed !== undefined) return parsed;
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;

  const obj = value as Record<string, unknown>;
  const content = obj.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const text = (item as Record<string, unknown>).text;
      const parsedText = parseJsonString(text);
      if (parsedText !== undefined) return parsedText;
    }
  }
  return value;
}

function parseJsonString(value: unknown): unknown | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function stringField(obj: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function numberField(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return null;
}

function booleanField(obj: Record<string, unknown>, ...keys: string[]): boolean | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "boolean") return value;
  }
  return null;
}

function stringArrayField(obj: Record<string, unknown>, ...keys: string[]): string[] | null {
  for (const key of keys) {
    const value = obj[key];
    if (Array.isArray(value) && value.every((item): item is string => typeof item === "string")) return value;
  }
  return null;
}
