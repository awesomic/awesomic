/**
 * AI Video Studio API wrapper — typed `request()` calls for the video-studio
 * backend. Valibot schemas validate every response at the boundary; types are
 * camelCase end-to-end (the wire is snake_case, converted in `client.ts`).
 * The two-phase upload's streaming PUT bypasses `request()` — see
 * `imageStreamUpload`.
 */

import * as v from "valibot";
import { camelToSnake, snakeToCamel } from "./case";
import { ApiError, request } from "./client";
import { VideoCommentSchema } from "./video-comments";

const PlatformSchema = v.picklist([
  "instagram_reels",
  "instagram_feed",
  "tiktok",
  "facebook_feed",
  "youtube_preroll",
  "linkedin",
  "universal",
]);
const AspectRatioSchema = v.picklist(["9:16", "16:9", "1:1", "4:5"]);
const ProjectStatusSchema = v.picklist(["draft", "exporting", "ready"]);
/** Canonical Video Studio node types — single source for the schema below and
 * any consumer that needs to validate a node-type token (e.g. route state). */
export const VIDEO_NODE_TYPES = [
  "text_input",
  "image_input",
  "image_generation",
  "video_generation",
  "clip_sequence",
] as const;
const NodeTypeSchema = v.picklist(VIDEO_NODE_TYPES);
const JobTypeSchema = v.picklist(["image", "video", "export", "review"]);
const JobStatusSchema = v.picklist([
  "queued",
  "running",
  "polling",
  "ambiguous",
  "completed",
  "failed",
  "cancelled",
  "expired",
]);
const AssetKindSchema = v.picklist([
  "uploaded_image",
  "uploaded_video",
  "uploaded_audio",
  "generated_image",
  "generated_clip",
  "final_export",
]);

export type VideoPlatform = v.InferOutput<typeof PlatformSchema>;
export type VideoAspectRatio = v.InferOutput<typeof AspectRatioSchema>;
export type VideoProjectStatus = v.InferOutput<typeof ProjectStatusSchema>;
export type VideoNodeType = v.InferOutput<typeof NodeTypeSchema>;
export type VideoJobType = v.InferOutput<typeof JobTypeSchema>;
export type VideoJobStatus = v.InferOutput<typeof JobStatusSchema>;
export type VideoAssetKind = v.InferOutput<typeof AssetKindSchema>;

export const VideoProjectSchema = v.object({
  id: v.string(),
  teamId: v.string(),
  createdBy: v.nullable(v.string()),
  title: v.string(),
  platform: PlatformSchema,
  aspectRatio: AspectRatioSchema,
  durationTargetSeconds: v.number(),
  objective: v.nullable(v.string()),
  brandNotes: v.nullable(v.string()),
  excludedVideoModels: v.array(v.string()),
  finalExportAssetId: v.nullable(v.string()),
  exportStale: v.boolean(),
  graphRevision: v.number(),
  status: ProjectStatusSchema,
  schemaVersion: v.number(),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const VideoGraphNodeSchema = v.object({
  id: v.string(),
  nodeType: NodeTypeSchema,
  position: v.record(v.string(), v.unknown()),
  config: v.record(v.string(), v.unknown()),
  createdAt: v.string(),
  updatedAt: v.string(),
});

export const VideoGraphEdgeSchema = v.object({
  id: v.string(),
  sourceNodeId: v.string(),
  sourceHandle: v.string(),
  targetNodeId: v.string(),
  targetHandle: v.string(),
});

export const VideoAssetSchema = v.object({
  id: v.string(),
  nodeId: v.nullable(v.string()),
  kind: AssetKindSchema,
  variantGroupId: v.nullable(v.string()),
  storagePath: v.string(),
  mimeType: v.string(),
  sizeBytes: v.union([v.number(), v.string()]),
  width: v.nullable(v.number()),
  height: v.nullable(v.number()),
  // NUMERIC comes back from pg as a string (like sizeBytes) — accept both so a
  // clip with a probed duration doesn't fail the full-load schema (was always
  // NULL before duration probing, which masked this).
  durationSeconds: v.nullable(v.union([v.number(), v.string()])),
  metadata: v.record(v.string(), v.unknown()),
  createdAt: v.string(),
});

const QualityFindingSchema = v.object({
  // `OK` is retained for reports persisted before the explicit PASS contract.
  status: v.picklist(["PASS", "OK", "NEEDS_WORK", "UNVERIFIED"]),
  rationale: v.pipe(v.string(), v.minLength(1)),
});
const VideoReviewEvidenceFrameSchema = v.object({ atSeconds: v.pipe(v.number(), v.minValue(0)) });
const LEGACY_REQUIRED_CONTENT = {
  status: "UNVERIFIED" as const,
  rationale: "This stored report predates explicit requested-content verification.",
};
const LEGACY_REQUESTED_MOTION = {
  status: "UNVERIFIED" as const,
  rationale: "This stored report predates explicit motion verification.",
};
const LEGACY_CONTINUITY = {
  status: "UNVERIFIED" as const,
  rationale: "This stored report predates explicit continuity verification.",
};
export const MIN_VISUAL_EVIDENCE_FRAMES = 5;
export const MIN_VISUAL_PASS_CONFIDENCE = 0.7;

const RawVideoQualityReportSchema = v.object({
  hook: QualityFindingSchema,
  messageClarity: QualityFindingSchema,
  visualConsistency: QualityFindingSchema,
  cta: QualityFindingSchema,
  platformCompliance: QualityFindingSchema,
  safeZones: QualityFindingSchema,
  requiredContent: v.optional(QualityFindingSchema, LEGACY_REQUIRED_CONTENT),
  requestedMotion: v.optional(QualityFindingSchema, LEGACY_REQUESTED_MOTION),
  continuity: v.optional(QualityFindingSchema, LEGACY_CONTINUITY),
  confidence: v.optional(v.pipe(v.number(), v.minValue(0), v.maxValue(1)), 0),
  overallVerdict: v.picklist(["PASS", "NEEDS_WORK", "FAILED"]),
  summary: v.string(),
  reviewMode: v.optional(v.picklist(["metadata", "visual", "unverified"]), "metadata"),
  evidenceFrames: v.optional(v.array(VideoReviewEvidenceFrameSchema), []),
});

type RawVideoQualityReport = v.InferOutput<typeof RawVideoQualityReportSchema>;

function normalizeVideoQualityReport(report: RawVideoQualityReport): RawVideoQualityReport {
  if (report.reviewMode === "metadata") return report;
  if (report.reviewMode === "unverified") return { ...report, overallVerdict: "FAILED" };

  const findings = [
    report.hook,
    report.messageClarity,
    report.visualConsistency,
    report.cta,
    report.platformCompliance,
    report.safeZones,
    report.requiredContent,
    report.requestedMotion,
    report.continuity,
  ];
  const evidenceCount = new Set(report.evidenceFrames.map((frame) => frame.atSeconds)).size;
  if (
    evidenceCount < MIN_VISUAL_EVIDENCE_FRAMES ||
    findings.some((finding) => finding.status === "UNVERIFIED") ||
    report.confidence < MIN_VISUAL_PASS_CONFIDENCE
  ) {
    return { ...report, overallVerdict: "FAILED" };
  }
  if (findings.some((finding) => finding.status === "NEEDS_WORK")) {
    return { ...report, overallVerdict: report.overallVerdict === "FAILED" ? "FAILED" : "NEEDS_WORK" };
  }
  return report;
}

export const VideoQualityReportSchema = v.pipe(RawVideoQualityReportSchema, v.transform(normalizeVideoQualityReport));
export type QualityFinding = v.InferOutput<typeof QualityFindingSchema>;
export type VideoQualityReport = v.InferOutput<typeof VideoQualityReportSchema>;

export function extractQualityReport(metadata: Record<string, unknown> | undefined): VideoQualityReport | null {
  const raw = metadata?.qualityReport;
  if (raw == null) return null;
  const parsed = v.safeParse(VideoQualityReportSchema, raw);
  return parsed.success ? parsed.output : null;
}

export const VideoGenerationJobSchema = v.object({
  id: v.string(),
  nodeId: v.nullable(v.string()),
  jobType: JobTypeSchema,
  status: JobStatusSchema,
  providerJobId: v.nullable(v.string()),
  model: v.nullable(v.string()),
  costUsd: v.nullable(v.union([v.number(), v.string()])),
  input: v.record(v.string(), v.unknown()),
  resultAssetId: v.nullable(v.string()),
  error: v.nullable(v.string()),
  attempts: v.number(),
  createdAt: v.string(),
  updatedAt: v.string(),
});

const VideoProjectSingleSchema = v.object({ videoProject: VideoProjectSchema });
const VideoProjectListSchema = v.object({ videoProjects: v.array(VideoProjectSchema) });
const VideoProjectFullSchema = v.object({
  videoProject: VideoProjectSchema,
  nodes: v.array(VideoGraphNodeSchema),
  edges: v.array(VideoGraphEdgeSchema),
  assets: v.array(VideoAssetSchema),
  activeJobs: v.array(VideoGenerationJobSchema),
  comments: v.array(VideoCommentSchema),
});
const GraphSaveResultSchema = v.object({
  videoProjectId: v.string(),
  nodeCount: v.number(),
  edgeCount: v.number(),
  currentRevision: v.number(),
});
const JobAcceptedSchema = v.object({
  jobId: v.string(),
  status: JobStatusSchema,
  jobType: JobTypeSchema,
});
const JobStatusResultSchema = v.object({ jobId: v.string(), status: JobStatusSchema });
const VideoJobSingleSchema = v.object({ job: VideoGenerationJobSchema });
const ImageUploadInitSchema = v.object({
  uploadId: v.string(),
  storagePath: v.string(),
  putUrl: v.string(),
});
const ImageUploadCompleteSchema = v.object({ asset: VideoAssetSchema });
const VideoAgentTaskSchema = v.object({ taskId: v.string(), created: v.boolean() });

export type VideoProject = v.InferOutput<typeof VideoProjectSchema>;
export type VideoGraphNode = v.InferOutput<typeof VideoGraphNodeSchema>;
export type VideoGraphEdge = v.InferOutput<typeof VideoGraphEdgeSchema>;
export type VideoAsset = v.InferOutput<typeof VideoAssetSchema>;
export type VideoGenerationJob = v.InferOutput<typeof VideoGenerationJobSchema>;
export type VideoProjectFull = v.InferOutput<typeof VideoProjectFullSchema>;
export type GraphSaveResult = v.InferOutput<typeof GraphSaveResultSchema>;
export type JobAccepted = v.InferOutput<typeof JobAcceptedSchema>;
export type JobStatusResult = v.InferOutput<typeof JobStatusResultSchema>;
export type ImageUploadInitResult = v.InferOutput<typeof ImageUploadInitSchema>;
export type VideoAgentTask = v.InferOutput<typeof VideoAgentTaskSchema>;

export interface CreateVideoProjectInput {
  title?: string;
  platform?: VideoPlatform;
  aspectRatio?: VideoAspectRatio;
  durationTargetSeconds?: number;
  objective?: string | null;
  brandNotes?: string | null;
  excludedVideoModels?: string[];
}

export interface UpdateVideoProjectInput {
  title?: string;
  platform?: VideoPlatform;
  aspectRatio?: VideoAspectRatio;
  durationTargetSeconds?: number;
  objective?: string | null;
  brandNotes?: string | null;
  excludedVideoModels?: string[];
}

export interface GraphNodeInput {
  id: string;
  nodeType: VideoNodeType;
  position: Record<string, unknown>;
  config: Record<string, unknown>;
}

export interface GraphEdgeInput {
  id?: string;
  sourceNodeId: string;
  sourceHandle: string;
  targetNodeId: string;
  targetHandle: string;
}

export interface SaveGraphInput {
  baseRevision: number;
  clientMutationId: string;
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
}

const StoryboardFrameModeSchema = v.picklist(["keyframes", "reference", "keyframes_and_reference"]);
const StoryboardGraphSummarySchema = v.object({
  shotCount: v.number(),
  nodeCount: v.number(),
  edgeCount: v.number(),
  keyframeCount: v.number(),
  referenceCount: v.number(),
  compatibilityNotes: v.array(v.string()),
});
const StoryboardCompositionSchema = v.object({
  nodes: v.array(v.record(v.string(), v.unknown())),
  edges: v.array(v.record(v.string(), v.unknown())),
});
const StoryboardPreviewSchema = v.object({
  composition: StoryboardCompositionSchema,
  summary: StoryboardGraphSummarySchema,
  generationNodeIds: v.array(v.string()),
  note: v.string(),
});
const StoryboardApplySchema = v.object({
  videoProjectId: v.string(),
  currentRevision: v.number(),
  summary: StoryboardGraphSummarySchema,
  nodeCount: v.number(),
  edgeCount: v.number(),
  generationNodeIds: v.array(v.string()),
  sequenceNodeId: v.string(),
  note: v.string(),
});
const StoryboardDraftShotSchema = v.object({
  title: v.string(),
  prompt: v.string(),
  firstKeyframePrompt: v.optional(v.string()),
  lastKeyframePrompt: v.optional(v.string()),
  referencePrompt: v.optional(v.string()),
  model: v.optional(v.string()),
  seconds: v.optional(v.number()),
});
const StoryboardDraftSchema = v.object({
  model: v.string(),
  shots: v.array(StoryboardDraftShotSchema),
  note: v.string(),
});

export type VideoStoryboardFrameMode = v.InferOutput<typeof StoryboardFrameModeSchema>;
export type VideoStoryboardGraphSummary = v.InferOutput<typeof StoryboardGraphSummarySchema>;
export type VideoStoryboardPreview = v.InferOutput<typeof StoryboardPreviewSchema>;
export type VideoStoryboardApplyResult = v.InferOutput<typeof StoryboardApplySchema>;
export type VideoStoryboardDraftResult = v.InferOutput<typeof StoryboardDraftSchema>;

export interface VideoStoryboardShotInput {
  id: string;
  title: string;
  prompt: string;
  firstKeyframePrompt: string;
  lastKeyframePrompt: string;
  referencePrompt: string;
  model: string;
  seconds?: number;
}

export interface VideoStoryboardInput {
  title: string;
  objective: string;
  platform: VideoPlatform;
  durationSeconds: number;
  shotCount: number;
  defaultModel: string;
  frameMode: VideoStoryboardFrameMode;
  shots: VideoStoryboardShotInput[];
}

function storyboardRequestBody(
  input: VideoStoryboardInput,
  options: { confirmReplaceGraph?: boolean; baseRevision?: number; clientMutationId?: string } = {},
): Record<string, unknown> {
  return {
    ...(options.confirmReplaceGraph ? { confirmReplaceGraph: true } : {}),
    ...(options.baseRevision !== undefined ? { baseRevision: options.baseRevision } : {}),
    ...(options.clientMutationId ? { clientMutationId: options.clientMutationId } : {}),
    model: input.defaultModel || undefined,
    shots: input.shots.map((shot) => ({
      title: shot.title || undefined,
      prompt: shot.prompt,
      model: shot.model || input.defaultModel || undefined,
      seconds: shot.seconds,
      firstKeyframePrompt:
        input.frameMode === "keyframes" || input.frameMode === "keyframes_and_reference"
          ? shot.firstKeyframePrompt || undefined
          : undefined,
      lastKeyframePrompt:
        input.frameMode === "keyframes" || input.frameMode === "keyframes_and_reference"
          ? shot.lastKeyframePrompt || undefined
          : undefined,
      referencePrompt:
        input.frameMode === "reference" || input.frameMode === "keyframes_and_reference"
          ? shot.referencePrompt || undefined
          : undefined,
    })),
  };
}

function storyboardDraftRequestBody(input: VideoStoryboardInput): Record<string, unknown> {
  return {
    title: input.title,
    objective: input.objective,
    platform: input.platform,
    durationSeconds: input.durationSeconds,
    shotCount: input.shotCount,
    defaultModel: input.defaultModel || undefined,
    frameMode: input.frameMode,
  };
}

export interface ImageUploadInitInput {
  mimeType: string;
  sizeBytes: number;
  fileName?: string;
}

export interface ImageUploadCompleteInput {
  uploadId: string;
  mimeType: string;
}

export async function createVideoProject(input: CreateVideoProjectInput = {}): Promise<VideoProject> {
  const { videoProject } = await request<{ videoProject: VideoProject }>("/video-projects", {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: VideoProjectSingleSchema,
  });
  return videoProject;
}

export async function listVideoProjects(): Promise<VideoProject[]> {
  const { videoProjects } = await request<{ videoProjects: VideoProject[] }>("/video-projects", {
    schema: VideoProjectListSchema,
  });
  return videoProjects;
}

export async function getVideoProject(id: string): Promise<VideoProjectFull> {
  return await request<VideoProjectFull>(`/video-projects/${id}`, { schema: VideoProjectFullSchema });
}

export async function updateVideoProject(id: string, patch: UpdateVideoProjectInput): Promise<VideoProject> {
  const { videoProject } = await request<{ videoProject: VideoProject }>(`/video-projects/${id}`, {
    method: "PATCH",
    body: patch as unknown as Record<string, unknown>,
    schema: VideoProjectSingleSchema,
  });
  return videoProject;
}

export async function deleteVideoProject(id: string): Promise<void> {
  await request<void>(`/video-projects/${id}`, { method: "DELETE" });
}

export async function deleteVideoAsset(projectId: string, assetId: string): Promise<void> {
  await request<void>(`/video-projects/${projectId}/assets/${assetId}`, { method: "DELETE" });
}

/**
 * Node `config` is opaque domain data (`{assetId}`, `{clipAssetIds}`, prompts,
 * model ids) that the worker reads as camelCase — the storyboard/MCP rails write
 * it camelCase too. The generic `camelToSnake` request converter recurses into
 * it and mangles `assetId` → `asset_id`, silently dropping image inputs from
 * generation (§4 #21: boundary conversion is wrong for opaque payloads). So this
 * one boundary hand-builds the snake_case ENVELOPE (node_type / source_node_id /
 * …) with every `config` kept verbatim, then pre-stringifies: `client.ts` passes
 * a string body through untouched, while the RESPONSE is still snake→camel
 * converted so `GraphSaveResultSchema` parses normally.
 */
export async function saveVideoProjectGraph(id: string, graph: SaveGraphInput): Promise<GraphSaveResult> {
  const wireBody = {
    base_revision: graph.baseRevision,
    client_mutation_id: graph.clientMutationId,
    nodes: graph.nodes.map((n) => ({
      id: n.id,
      node_type: n.nodeType,
      position: n.position,
      config: n.config,
    })),
    edges: graph.edges.map((e) => ({
      ...(e.id ? { id: e.id } : {}),
      source_node_id: e.sourceNodeId,
      source_handle: e.sourceHandle,
      target_node_id: e.targetNodeId,
      target_handle: e.targetHandle,
    })),
  };
  return await request<GraphSaveResult>(`/video-projects/${id}/graph`, {
    method: "PUT",
    body: JSON.stringify(wireBody),
    schema: GraphSaveResultSchema,
  });
}

export async function previewVideoStoryboard(
  projectId: string,
  input: VideoStoryboardInput,
): Promise<VideoStoryboardPreview> {
  return await request<VideoStoryboardPreview>(`/video-projects/${projectId}/storyboard/preview`, {
    method: "POST",
    body: storyboardRequestBody(input),
    schema: StoryboardPreviewSchema,
  });
}

export async function draftVideoStoryboard(
  projectId: string,
  input: VideoStoryboardInput,
): Promise<VideoStoryboardDraftResult> {
  return await request<VideoStoryboardDraftResult>(`/video-projects/${projectId}/storyboard/draft`, {
    method: "POST",
    body: storyboardDraftRequestBody(input),
    schema: StoryboardDraftSchema,
  });
}

export async function applyVideoStoryboard(
  projectId: string,
  input: VideoStoryboardInput,
  mutation: { baseRevision: number; clientMutationId: string },
): Promise<VideoStoryboardApplyResult> {
  return await request<VideoStoryboardApplyResult>(`/video-projects/${projectId}/storyboard/apply`, {
    method: "POST",
    body: storyboardRequestBody(input, { confirmReplaceGraph: true, ...mutation }),
    schema: StoryboardApplySchema,
  });
}

export async function imageUploadInit(projectId: string, input: ImageUploadInitInput): Promise<ImageUploadInitResult> {
  return await request<ImageUploadInitResult>(`/video-projects/${projectId}/images/upload-init`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ImageUploadInitSchema,
  });
}

export async function imageStreamUpload(
  putUrl: string,
  blob: Blob,
  options?: { signal?: AbortSignal },
): Promise<{ uploadId: string; etag: string }> {
  assertSameOriginPutUrl(putUrl);
  const res = await fetch(putUrl, {
    method: "PUT",
    body: blob,
    credentials: "include",
    headers: { "Content-Type": blob.type || "application/octet-stream" },
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  if (!res.ok) {
    throw new ApiError({ status: res.status, body: await res.json().catch(() => null) });
  }
  const json = (await res.json().catch(() => ({}))) as { upload_id?: string; etag?: string };
  return { uploadId: json.upload_id ?? "", etag: json.etag ?? "" };
}

export async function imageUploadComplete(projectId: string, input: ImageUploadCompleteInput): Promise<VideoAsset> {
  const { asset } = await request<{ asset: VideoAsset }>(`/video-projects/${projectId}/images/upload-complete`, {
    method: "POST",
    body: input as unknown as Record<string, unknown>,
    schema: ImageUploadCompleteSchema,
  });
  return asset;
}

export async function generateNode(projectId: string, nodeId: string): Promise<JobAccepted> {
  return await request<JobAccepted>(`/video-projects/${projectId}/nodes/${nodeId}/generate`, {
    method: "POST",
    schema: JobAcceptedSchema,
  });
}

export async function cancelJob(projectId: string, jobId: string): Promise<JobStatusResult> {
  return await request<JobStatusResult>(`/video-projects/${projectId}/jobs/${jobId}/cancel`, {
    method: "POST",
    schema: JobStatusResultSchema,
  });
}

export async function getJob(projectId: string, jobId: string): Promise<VideoGenerationJob> {
  const { job } = await request<{ job: VideoGenerationJob }>(`/video-projects/${projectId}/jobs/${jobId}`, {
    schema: VideoJobSingleSchema,
  });
  return job;
}

export async function exportProject(id: string): Promise<JobAccepted> {
  return await request<JobAccepted>(`/video-projects/${id}/export`, {
    method: "POST",
    schema: JobAcceptedSchema,
  });
}

export async function getOrCreateVideoAgentTask(projectId: string): Promise<VideoAgentTask> {
  return await request<VideoAgentTask>(`/video-projects/${projectId}/agent-task`, {
    method: "POST",
    schema: VideoAgentTaskSchema,
  });
}

const ProjectVideoCompositionWriteSchema = v.object({ fileId: v.string(), versionId: v.string() });
export type ProjectVideoCompositionWrite = v.InferOutput<typeof ProjectVideoCompositionWriteSchema>;

export async function saveProjectVideoComposition(
  projectId: string,
  content: string,
  expectedVersionId: string | null,
): Promise<ProjectVideoCompositionWrite> {
  return await request<ProjectVideoCompositionWrite>(`/projects/${projectId}/video/composition`, {
    method: "PUT",
    body: { content, expectedVersionId },
    schema: ProjectVideoCompositionWriteSchema,
    retry: false,
  });
}

const VideoSourceReceiptSchema = v.object({
  compositionVersionId: v.pipe(v.string(), v.minLength(1)),
  assets: v.array(
    v.object({ fileId: v.pipe(v.string(), v.minLength(1)), versionId: v.pipe(v.string(), v.minLength(1)) }),
  ),
});
export type VideoSourceReceipt = v.InferOutput<typeof VideoSourceReceiptSchema>;
export type VideoExportSourceReceipt = VideoSourceReceipt & { expectedVersionId: string | null };
export const VIDEO_SOURCE_RECEIPT_HEADER = "X-Video-Source-Receipt";

/** Metadata is a serialized wire receipt, so decode and validate it at this API boundary. */
export function parseVideoSourceReceipt(value: unknown): VideoSourceReceipt | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = v.safeParse(VideoSourceReceiptSchema, snakeToCamel(JSON.parse(value)));
    return parsed.success ? parsed.output : null;
  } catch {
    return null;
  }
}

const ProjectVideoExportWriteSchema = v.object({ fileId: v.string(), versionId: v.string(), path: v.string() });
export type ProjectVideoExportWrite = v.InferOutput<typeof ProjectVideoExportWriteSchema>;

export async function uploadProjectVideoExport(
  projectId: string,
  blob: Blob,
  sourceReceipt: VideoExportSourceReceipt,
): Promise<ProjectVideoExportWrite> {
  return await request<ProjectVideoExportWrite>(`/projects/${projectId}/video/export`, {
    method: "POST",
    headers: {
      "Content-Type": "video/mp4",
      [VIDEO_SOURCE_RECEIPT_HEADER]: JSON.stringify(camelToSnake(sourceReceipt)),
    },
    body: blob,
    schema: ProjectVideoExportWriteSchema,
    retry: false,
    timeout: 0,
  });
}

const ProjectVideoAssetWriteSchema = v.object({
  fileId: v.string(),
  versionId: v.string(),
  path: v.string(),
  storagePath: v.optional(v.nullable(v.string())),
});
export type ProjectVideoAssetWrite = v.InferOutput<typeof ProjectVideoAssetWriteSchema>;

export async function uploadProjectVideoAsset(
  projectId: string,
  blob: Blob,
  filename: string,
  mimeType: string,
): Promise<ProjectVideoAssetWrite> {
  return await request<ProjectVideoAssetWrite>(
    `/projects/${projectId}/video/asset?filename=${encodeURIComponent(filename)}`,
    {
      method: "POST",
      headers: { "Content-Type": mimeType },
      body: blob,
      schema: ProjectVideoAssetWriteSchema,
      retry: false,
      timeout: 0,
    },
  );
}

const SwapClipResultSchema = v.object({
  clipAssetIds: v.array(v.string()),
  exportStale: v.boolean(),
  currentRevision: v.number(),
});
export type SwapClipResult = v.InferOutput<typeof SwapClipResultSchema>;

export async function swapClip(
  projectId: string,
  nodeId: string,
  input: { oldAssetId: string; newAssetId: string },
): Promise<SwapClipResult> {
  return await request<SwapClipResult>(`/video-projects/${projectId}/clip-sequence/${nodeId}/swap`, {
    method: "POST",
    body: input,
    schema: SwapClipResultSchema,
  });
}

export function videoAssetUrl(projectId: string, assetId: string): string {
  return `/api/video-projects/${projectId}/assets/${assetId}`;
}

export function videoEventsUrl(projectId: string): string {
  return `/api/video-projects/${projectId}/events`;
}

/**
 * Reject any upload target that is not a same-origin root-relative path.
 * A bare `startsWith("/")` is insufficient — `//host/x` and `/\host/x`
 * are protocol/scheme-relative forms `fetch()` resolves against another
 * origin before the Video Studio image upload begins.
 */
export function assertSameOriginPutUrl(putUrl: unknown): asserts putUrl is string {
  if (typeof putUrl !== "string" || putUrl.length === 0) {
    throw new Error("upload_url_untrusted: missing putUrl");
  }
  try {
    const parsed = new URL(putUrl);
    throw new Error(`upload_url_untrusted: absolute URL not allowed: ${parsed.origin}`);
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("upload_url_untrusted")) throw err;
  }
  if (putUrl.startsWith("//") || putUrl.startsWith("/\\")) {
    throw new Error(`upload_url_untrusted: protocol-relative URL is not allowed: ${putUrl}`);
  }
  if (!putUrl.startsWith("/")) {
    throw new Error(`upload_url_untrusted: expected a root-relative path, got: ${putUrl}`);
  }
  if (/[\r\n]/.test(putUrl)) {
    throw new Error("upload_url_untrusted: CR/LF in putUrl");
  }
}

export function isJobAlreadyInFlightError(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { code?: string } | null;
  return body?.code === "JOB_ALREADY_IN_FLIGHT";
}

export function isExportAlreadyInFlightError(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { code?: string } | null;
  return body?.code === "EXPORT_ALREADY_IN_FLIGHT";
}

export function isVideoGraphConflictError(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { code?: string } | null;
  return body?.code === "VIDEO_GRAPH_CONFLICT";
}

export function isVideoCompositionVersionConflictError(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.status !== 409) return false;
  const body = err.body as { code?: string } | null;
  return body?.code === "VIDEO_COMPOSITION_VERSION_CONFLICT";
}

export function videoGraphConflictRevision(err: unknown): number | null {
  if (!isVideoGraphConflictError(err)) return null;
  const body = err.body as { current_revision?: unknown; currentRevision?: unknown };
  const revision = body.current_revision ?? body.currentRevision;
  return typeof revision === "number" && Number.isInteger(revision) && revision >= 0 ? revision : null;
}

export function isProjectWorkspaceWriteBusy(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    (error.body as { code?: unknown } | null)?.code === "PROJECT_WORKSPACE_WRITE_BUSY"
  );
}
