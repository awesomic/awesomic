import type { PoolClient } from "pg";
import {
  loadTeamMediaPolicy,
  resolveMediaModelDenial,
  teamMediaRefusalMessage,
} from "../agent/model-capabilities/team-media-allowlist.ts";
import { loadConfigSafe } from "../shared/config.ts";
import { NotFoundError, ValidationError, WorkerError } from "../shared/index.ts";
import {
  isSupportedVideoModel,
  supportsVideoDuration,
  supportsVideoInputMode,
  VIDEO_MODEL_CAPABILITY_IDS,
} from "../tools/imagegen/video-model-capabilities.ts";
import {
  normalizeVideoStudioNodeConfig,
  readVideoStudioPromptConfig,
  type VideoStudioNodeType,
} from "./agent-mutations.ts";

export type VideoStudioQueuedJobType = "image" | "video" | "export";

export interface VideoStudioQueuedJob {
  jobId: string;
  status: "queued";
  jobType: VideoStudioQueuedJobType;
}

export async function enqueueCanonicalVideoGeneration(
  db: VideoStudioJobDb,
  input: {
    projectId: string;
    shotId: string;
    prompt: string;
    model?: string;
    aspectRatio?: string;
    seconds?: number;
    taskId?: string | null;
    sessionId?: string | null;
  },
): Promise<VideoStudioQueuedJob> {
  const resolvedModel = input.model?.trim() || loadConfigSafe().videoGenModel || "";
  assertVideoModelSupported(resolvedModel);
  const jobInput = {
    prompt: input.prompt,
    shotId: input.shotId,
    filename: `take-${input.shotId}.mp4`,
    ...(input.aspectRatio ? { aspect_ratio: input.aspectRatio } : {}),
    ...(input.seconds !== undefined ? { seconds: input.seconds } : {}),
  };
  assertResolvedVideoInputSupported(resolvedModel, jobInput);
  assertResolvedVideoDurationSupported(resolvedModel, jobInput.seconds);
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO video_generation_jobs (project_id, job_type, status, model, task_id, session_id, input)
     VALUES ($1, 'video', 'queued', $2, $3, $4, $5::jsonb) RETURNING id`,
    [input.projectId, resolvedModel, input.taskId ?? null, input.sessionId ?? null, JSON.stringify(jobInput)],
  );
  const jobId = inserted.rows[0]?.id;
  if (!jobId) throw new NotFoundError("video_generation_job", "create_failed");
  return { jobId, status: "queued", jobType: "video" };
}

export const VIDEO_MODEL_EXCLUDED_CODE = "VIDEO_MODEL_EXCLUDED" as const;
export const VIDEO_MODEL_UNSUPPORTED_CODE = "VIDEO_MODEL_UNSUPPORTED" as const;

type VideoStudioJobDb = Pick<PoolClient, "query">;

const NODE_JOB_TYPE: Readonly<Record<string, "image" | "video">> = {
  image_generation: "image",
  video_generation: "video",
};

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function stringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((value): value is string => typeof value === "string" && value.length > 0);
}

/**
 * Reject a resolved model that is not one of our curated, OpenRouter-verified
 * video models BEFORE a job is queued and paid for. Empty = "use the project /
 * worker default", resolved at run time, so it is deferred here. This turns an
 * agent-hallucinated id (e.g. "bytedance/seedance-1-pro") into an actionable
 * error listing the valid models, instead of a provider 400 surfacing only after
 * the user has waited on a queued job.
 */
export function assertVideoModelSupported(model: string): void {
  if (!model || isSupportedVideoModel(model)) return;
  throw new WorkerError(
    `${model} is not a supported video model. Choose one of: ${VIDEO_MODEL_CAPABILITY_IDS.join(", ")}.`,
    VIDEO_MODEL_UNSUPPORTED_CODE,
    400,
  );
}

/** Enforce the durable project policy against the model that will reach the provider. */
export function assertVideoModelAllowed(model: string, excludedVideoModels: readonly string[]): void {
  if (!excludedVideoModels.includes(model)) return;
  throw new WorkerError(
    `${model} is excluded for this video project. Choose an allowed model or update the project model policy.`,
    VIDEO_MODEL_EXCLUDED_CODE,
    400,
  );
}

/**
 * The model a revision job should inherit from the clip it revises. A prior job
 * row is history: its model may have since left the curated catalog, or the
 * project may have added it to `excluded_video_models`. Either way the id must
 * not be replayed into a new queued job, so it degrades to null — the "resolve
 * the project / workspace default at run time" sentinel the enqueue path
 * already understands.
 */
export function resolveRevisionModel(priorModel: string | null, excludedVideoModels: readonly string[]): string | null {
  if (!priorModel) return null;
  if (!isSupportedVideoModel(priorModel)) return null;
  if (excludedVideoModels.includes(priorModel)) return null;
  return priorModel;
}

function applyUpstreamImageAsset(
  input: Record<string, unknown>,
  targetNodeType: string,
  targetHandle: string,
  assetId: string,
): void {
  if (targetNodeType !== "video_generation") {
    input.imageAssetId = assetId;
    return;
  }
  if (targetHandle === "reference") {
    input.referenceImageAssetIds = [...stringArray(input.referenceImageAssetIds), assetId];
  } else if (targetHandle === "last_frame") {
    input.lastFrameAssetId = assetId;
  } else if (targetHandle === "first_frame") {
    input.firstFrameAssetId = assetId;
  } else {
    input.imageAssetId = assetId;
  }
}

/** Shared queue path for both the manual Run route and confirmed agent action. */
export async function enqueueVideoStudioNodeGeneration(
  db: VideoStudioJobDb,
  input: { videoProjectId: string; nodeId: string },
): Promise<VideoStudioQueuedJob> {
  const node = await db.query<{ node_type: string; config: unknown }>(
    `SELECT node_type, config FROM video_graph_nodes WHERE id = $1 AND video_project_id = $2`,
    [input.nodeId, input.videoProjectId],
  );
  const row = node.rows[0];
  if (!row) throw new NotFoundError("video_graph_node", input.nodeId);
  const jobType = NODE_JOB_TYPE[row.node_type];
  if (!jobType) throw new ValidationError(`node type '${row.node_type}' cannot generate`);
  const jobInput = normalizeVideoStudioNodeConfig(row.node_type as VideoStudioNodeType, parseJsonObject(row.config));
  const embeddedPrompt = readVideoStudioPromptConfig(row.node_type as VideoStudioNodeType, jobInput);
  if (embeddedPrompt) jobInput.prompt = embeddedPrompt;

  const upstream = await db.query<{
    source_node_id: string;
    target_handle: string;
    source_node_type: string;
    source_config: unknown;
  }>(
    `SELECT e.source_node_id, e.target_handle, n.node_type AS source_node_type, n.config AS source_config
       FROM video_graph_edges e
       JOIN video_graph_nodes n ON n.id = e.source_node_id
      WHERE e.target_node_id = $1 AND e.video_project_id = $2`,
    [input.nodeId, input.videoProjectId],
  );
  for (const source of upstream.rows) {
    const config = normalizeVideoStudioNodeConfig(
      source.source_node_type as VideoStudioNodeType,
      parseJsonObject(source.source_config),
    );
    if (source.target_handle === "prompt" && source.source_node_type === "text_input") {
      const prompt = readVideoStudioPromptConfig("text_input", config) ?? "";
      if (prompt) jobInput.prompt = prompt;
      continue;
    }
    if (!["image", "first_frame", "last_frame", "reference"].includes(source.target_handle)) continue;
    if (source.source_node_type === "image_input") {
      const assetId = typeof config.assetId === "string" ? config.assetId : null;
      if (assetId) applyUpstreamImageAsset(jobInput, row.node_type, source.target_handle, assetId);
      continue;
    }
    if (source.source_node_type !== "image_generation") continue;
    const generated = await db.query<{ id: string }>(
      `SELECT id FROM video_assets
        WHERE video_project_id = $1 AND node_id = $2 AND kind = 'generated_image'
        ORDER BY created_at DESC LIMIT 1`,
      [input.videoProjectId, source.source_node_id],
    );
    const generatedId = generated.rows[0]?.id;
    if (!generatedId) {
      throw new WorkerError("generate the upstream image before generating the video", "UPSTREAM_IMAGE_NOT_READY", 409);
    }
    applyUpstreamImageAsset(jobInput, row.node_type, source.target_handle, generatedId);
  }

  const model = typeof jobInput.model === "string" && jobInput.model.trim() ? jobInput.model.trim() : null;
  let queuedModel = model;
  if (row.node_type === "video_generation") {
    const resolvedModel = model ?? loadConfigSafe().videoGenModel ?? "";
    const project = await db.query<{ excluded_video_models: unknown; team_id: string | null }>(
      `SELECT excluded_video_models, team_id FROM video_projects WHERE id = $1`,
      [input.videoProjectId],
    );
    if (!project.rows[0]) throw new NotFoundError("video_project", input.videoProjectId);
    assertVideoModelSupported(resolvedModel);
    // Refuse at click time rather than after queueing, so a person is not left
    // watching a job that was never going to run. The authoritative check is
    // the worker's, immediately before the provider submit — this one can be
    // reached with a model the worker will later resolve differently, and the
    // team's policy can change while the job waits.
    //
    // `resolveMediaModelDenial` owns the team-vs-project precedence: when both
    // forbid the model, the person is told the team blocked it, because being
    // sent to edit a project setting that cannot unblock them is a dead end.
    const teamId = project.rows[0].team_id;
    const teamAllowlist = teamId ? (await loadTeamMediaPolicy(db, teamId)).video : null;
    const exclusions = stringArray(project.rows[0].excluded_video_models);
    const denial = resolveMediaModelDenial({
      allowlist: teamAllowlist,
      model: resolvedModel,
      projectExclusions: exclusions,
    });
    if (denial === "team") {
      throw new WorkerError(teamMediaRefusalMessage("video", teamAllowlist), VIDEO_MODEL_EXCLUDED_CODE, 400);
    }
    assertVideoModelAllowed(resolvedModel, exclusions);
    assertResolvedVideoInputSupported(resolvedModel, jobInput);
    assertResolvedVideoDurationSupported(resolvedModel, jobInput.seconds);
    // Persist the resolved default so policy enforcement and worker execution
    // cannot drift if the workspace default changes while the job is queued.
    queuedModel = resolvedModel;
  }
  try {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, model, input)
       VALUES ($1, $2, $3, 'queued', $4, $5::jsonb)
       RETURNING id`,
      [input.videoProjectId, input.nodeId, jobType, queuedModel, JSON.stringify(jobInput)],
    );
    const jobId = inserted.rows[0]?.id;
    if (!jobId) throw new NotFoundError("video_generation_job", "create_failed");
    return { jobId, status: "queued", jobType };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code: string }).code === "23505") {
      throw new WorkerError("a generation job is already in flight for this node", "JOB_ALREADY_IN_FLIGHT", 409);
    }
    throw error;
  }
}

function hasStringInput(input: Record<string, unknown>, key: string): boolean {
  return typeof input[key] === "string" && input[key].length > 0;
}

function assertResolvedVideoInputSupported(model: string, input: Record<string, unknown>): void {
  const support = supportsVideoInputMode(model, {
    firstFrame:
      hasStringInput(input, "imageAssetId") ||
      hasStringInput(input, "firstFrameAssetId") ||
      hasStringInput(input, "imageUrl") ||
      hasStringInput(input, "firstFrameUrl"),
    lastFrame: hasStringInput(input, "lastFrameAssetId") || hasStringInput(input, "lastFrameUrl"),
    references:
      stringArray(input.referenceImageAssetIds).length > 0 || stringArray(input.referenceImageUrls).length > 0,
  });
  if (!support.ok) throw new ValidationError(`UNSUPPORTED_VIDEO_MODEL_INPUT: ${support.reason}`);
}

function assertResolvedVideoDurationSupported(model: string, seconds: unknown): void {
  const support = supportsVideoDuration(model, seconds);
  if (!support.ok) throw new ValidationError(`UNSUPPORTED_VIDEO_MODEL_DURATION: ${support.reason}`);
}

/** Shared queue path for both the manual Export route and confirmed agent action. */
export async function enqueueVideoStudioExport(
  db: VideoStudioJobDb,
  input: { videoProjectId: string; graphRevision: number },
): Promise<VideoStudioQueuedJob> {
  const ready = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM video_graph_nodes
        WHERE video_project_id = $1 AND node_type = 'clip_sequence'
          AND jsonb_typeof(config->'clipAssetIds') = 'array'
          AND jsonb_array_length(config->'clipAssetIds') > 0
     ) AS ok`,
    [input.videoProjectId],
  );
  if (!ready.rows[0]?.ok) {
    throw new ValidationError("add at least one generated clip to a clip sequence before exporting");
  }
  try {
    const inserted = await db.query<{ id: string }>(
      `INSERT INTO video_generation_jobs (video_project_id, node_id, job_type, status, input)
       VALUES ($1, NULL, 'export', 'queued', $2::jsonb)
       RETURNING id`,
      [input.videoProjectId, JSON.stringify({ graphRevision: input.graphRevision })],
    );
    const jobId = inserted.rows[0]?.id;
    if (!jobId) throw new NotFoundError("video_generation_job", "create_failed");
    return { jobId, status: "queued", jobType: "export" };
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && (error as { code: string }).code === "23505") {
      throw new WorkerError("an export job is already in flight for this project", "EXPORT_ALREADY_IN_FLIGHT", 409);
    }
    throw error;
  }
}
