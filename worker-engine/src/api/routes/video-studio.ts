/**
 * AI Video Studio routes — project CRUD, graph save, generation, export,
 * SSE, asset streaming, and two-phase image upload. `:id` routes are
 * team-scoped via `withVideoProjectAccess`.
 */

import { randomUUID } from "node:crypto";
import { parseByteRange } from "@/api/lib/http-range.ts";
import {
  clipAssetIdsFromConfig,
  healClipSequences,
  normalizeClipSequenceConfig,
  placeSceneClipInSequence,
} from "@/api/lib/video-clip-sequence.ts";
import type { AuthContext } from "@/api/middleware/auth.ts";
import {
  createVideoProjectAccessMiddleware,
  type VideoProjectAccessContext,
  videoProjectIdFromPath,
} from "@/api/middleware/video-project-access.ts";
import { sandboxedResponseHeaders } from "@/api/routes/sandbox-csp.ts";
import { createSseAccessChecks, type SseAccessCheck, watchSseAccess } from "@/api/sse-access-revalidation.ts";
import type { UserSseConnectionRegistry } from "@/api/user-sse-connection-registry.ts";
import { jsonResponse, readJsonBody } from "@/api/utils.ts";
import { loadProjectsConfig } from "@/config/projects-config.ts";
import type { PgPool } from "@/db/pool.ts";
import type { ProjectEventBus } from "@/events/project-event-bus.ts";
import { canSeeTeammatesWork } from "@/projects/viewer-scope.ts";
import { isValidUUID, NotFoundError, ValidationError, WorkerError } from "@/shared/index.ts";
import { createLogger } from "@/shared/logger.ts";
import type { StorageDriver } from "@/storage/driver.ts";
import { getStorageDriver } from "@/storage/index.ts";
import { buildVideoAssetKey } from "@/storage/keys.ts";
import { VIDEO_DURATION_BOUNDS_SECONDS } from "@/tools/imagegen/video-model-limits.ts";
import { getOrCreateVideoProjectAgentTask } from "@/video-studio/agent-chat-binding.ts";
import {
  type AgentVideoComposition,
  type AgentVideoCompositionInput,
  type AgentVideoCompositionShot,
  buildAgentVideoStudioComposition,
} from "@/video-studio/agent-composition.ts";
import {
  assertOneTakePerVideoNode,
  completeVideoGraphMutation,
  prepareVideoGraphMutation,
  VIDEO_STUDIO_MULTI_INPUT_TARGET_HANDLES,
  VIDEO_STUDIO_NODE_OUTPUT,
  VIDEO_STUDIO_TARGET_HANDLE_PORT,
  type VideoStudioNodeType,
} from "@/video-studio/agent-mutations.ts";
import { withVideoGraphRevisionMutation } from "@/video-studio/graph-revision.ts";
import { buildVideoGraphUpdatedEvent } from "@/video-studio/graph-updated-event.ts";
import { enqueueVideoStudioExport, enqueueVideoStudioNodeGeneration } from "@/video-studio/job-actions.ts";
import {
  draftStoryboardWithOpenRouter,
  normalizeStoryboardDraftResult,
  type VideoStoryboardDraftInput,
  type VideoStoryboardDraftResult,
} from "@/video-studio/storyboard-draft.ts";
import {
  sniffUploadMimeCandidates,
  uploadedAssetKindForMime,
  uploadMaxBytesForKind,
} from "@/video-studio/upload-media-types.ts";
import {
  drainVideoStorageCleanup,
  enqueueVideoStorageCleanup,
  lockVideoStorageCleanupPath,
} from "@/video-studio/video-storage-cleanup.ts";

const log = createLogger("video-studio-sse");
const SSE_KEEPALIVE_INTERVAL_MS = 10_000;
export const VIDEO_JOB_CANCELLED_EVENT_TYPE = "video_job_cancelled";

async function readHeadBytes(stream: ReadableStream, max: number): Promise<Uint8Array> {
  const reader = stream.getReader();
  const out: Uint8Array[] = [];
  let read = 0;
  try {
    while (read < max) {
      const { done, value } = await reader.read();
      if (done) break;
      out.push(value);
      read += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(read);
  let offset = 0;
  for (const chunk of out) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return buf.subarray(0, Math.min(read, max));
}

const VALID_PLATFORMS = new Set([
  "instagram_reels",
  "instagram_feed",
  "tiktok",
  "facebook_feed",
  "youtube_preroll",
  "linkedin",
  "universal",
]);
const VALID_ASPECT_RATIOS = new Set(["9:16", "16:9", "1:1", "4:5"]);
const VALID_NODE_TYPES = new Set([
  "text_input",
  "image_input",
  "image_generation",
  "video_generation",
  "clip_sequence",
]);

interface VideoProjectRow {
  id: string;
  team_id: string;
  created_by: string | null;
  title: string;
  platform: string;
  aspect_ratio: string;
  duration_target_seconds: number;
  objective: string | null;
  brand_notes: string | null;
  excluded_video_models: string[];
  final_export_asset_id: string | null;
  export_stale: boolean;
  graph_revision: string | number;
  status: string;
  schema_version: number;
  created_at: string;
  updated_at: string;
}

function normalizeVideoProjectRow(row: VideoProjectRow): VideoProjectRow {
  return {
    ...row,
    excluded_video_models: Array.isArray(row.excluded_video_models) ? row.excluded_video_models : [],
    graph_revision: Number(row.graph_revision),
  };
}

interface GraphNodeInput {
  id: string;
  node_type: string;
  position: Record<string, unknown>;
  config: Record<string, unknown>;
}

interface GraphEdgeInput {
  id?: string;
  source_node_id: string;
  source_handle: string;
  target_node_id: string;
  target_handle: string;
}

interface VideoStudioRouteDeps {
  draftStoryboard?: (input: VideoStoryboardDraftInput) => Promise<VideoStoryboardDraftResult>;
  storageDriver?: StorageDriver;
  userSseConnections?: UserSseConnectionRegistry;
}

function parseJsonb(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  const v = typeof raw === "string" ? JSON.parse(raw) : raw;
  return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
}

function validateTitle(raw: unknown): string {
  if (typeof raw !== "string") throw new ValidationError("title must be a string");
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError("title must be non-empty");
  if (trimmed.length > 200) throw new ValidationError("title must be ≤200 characters");
  return trimmed;
}

function validatePlatform(raw: unknown): string {
  if (typeof raw !== "string" || !VALID_PLATFORMS.has(raw)) {
    throw new ValidationError(`platform must be one of: ${[...VALID_PLATFORMS].join(", ")}`);
  }
  return raw;
}

function validateAspectRatio(raw: unknown): string {
  if (typeof raw !== "string" || !VALID_ASPECT_RATIOS.has(raw)) {
    throw new ValidationError(`aspect_ratio must be one of: ${[...VALID_ASPECT_RATIOS].join(", ")}`);
  }
  return raw;
}

function validateDuration(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 600) {
    throw new ValidationError("duration_target_seconds must be an integer between 1 and 600");
  }
  return raw;
}

function validateExcludedVideoModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) throw new ValidationError("excluded_video_models must be an array");
  if (raw.length > 100) throw new ValidationError("excluded_video_models may contain at most 100 model ids");
  const normalized = raw.map((value) => {
    if (typeof value !== "string") throw new ValidationError("excluded_video_models entries must be strings");
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 200) {
      throw new ValidationError("excluded_video_models entries must be non-empty and at most 200 characters");
    }
    return trimmed;
  });
  if (new Set(normalized).size !== normalized.length) {
    throw new ValidationError("excluded_video_models must not contain duplicates");
  }
  return normalized;
}

function validateOptionalText(raw: unknown, field: string): string | null {
  if (raw == null) return null;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string or null`);
  const trimmed = raw.trim();
  if (trimmed.length > 4000) throw new ValidationError(`${field} must be ≤4000 characters`);
  return trimmed || null;
}

function validateOptionalStoryboardText(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new ValidationError(`${field} must be a string`);
  const trimmed = raw.trim();
  if (!trimmed) throw new ValidationError(`${field} must be non-empty`);
  if (trimmed.length > 4000) throw new ValidationError(`${field} must be ≤4000 characters`);
  return trimmed;
}

function validateOptionalAssetId(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !isValidUUID(raw)) throw new ValidationError(`${field} must be a UUID`);
  return raw;
}

function validateStoryboardShot(raw: unknown, index: number): AgentVideoCompositionShot {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError(`shots[${index}] must be an object`);
  }
  const shot = raw as Record<string, unknown>;
  const firstKeyframePrompt = shot.first_keyframe_prompt ?? shot.firstKeyframePrompt;
  const lastKeyframePrompt = shot.last_keyframe_prompt ?? shot.lastKeyframePrompt;
  const referencePrompt = shot.reference_prompt ?? shot.referencePrompt;
  const firstImageAssetId = shot.first_image_asset_id ?? shot.firstImageAssetId;
  const lastImageAssetId = shot.last_image_asset_id ?? shot.lastImageAssetId;
  const referenceImageAssetIds = shot.reference_image_asset_ids ?? shot.referenceImageAssetIds;
  const prompt = validateOptionalStoryboardText(shot.prompt, `shots[${index}].prompt`);
  if (!prompt) throw new ValidationError(`shots[${index}].prompt is required`);

  if (referenceImageAssetIds !== undefined && !Array.isArray(referenceImageAssetIds)) {
    throw new ValidationError(`shots[${index}].reference_image_asset_ids must be an array`);
  }
  const refs =
    referenceImageAssetIds === undefined
      ? undefined
      : referenceImageAssetIds.map((assetId, refIndex) => {
          if (typeof assetId !== "string" || !isValidUUID(assetId)) {
            throw new ValidationError(`shots[${index}].reference_image_asset_ids[${refIndex}] must be a UUID`);
          }
          return assetId;
        });
  if (refs && refs.length > 6) {
    throw new ValidationError(`shots[${index}].reference_image_asset_ids must include at most 6 assets`);
  }

  const seconds = shot.seconds;
  const [minShotSeconds, maxShotSeconds] = VIDEO_DURATION_BOUNDS_SECONDS;
  if (
    seconds !== undefined &&
    (!Number.isInteger(seconds) || typeof seconds !== "number" || seconds < minShotSeconds || seconds > maxShotSeconds)
  ) {
    throw new ValidationError(
      `shots[${index}].seconds must be an integer between ${minShotSeconds} and ${maxShotSeconds}`,
    );
  }

  return {
    title: validateOptionalStoryboardText(shot.title, `shots[${index}].title`),
    prompt,
    model: validateOptionalStoryboardText(shot.model, `shots[${index}].model`),
    seconds: seconds as number | undefined,
    firstKeyframePrompt: validateOptionalStoryboardText(firstKeyframePrompt, `shots[${index}].first_keyframe_prompt`),
    lastKeyframePrompt: validateOptionalStoryboardText(lastKeyframePrompt, `shots[${index}].last_keyframe_prompt`),
    referencePrompt: validateOptionalStoryboardText(referencePrompt, `shots[${index}].reference_prompt`),
    firstImageAssetId: validateOptionalAssetId(firstImageAssetId, `shots[${index}].first_image_asset_id`),
    lastImageAssetId: validateOptionalAssetId(lastImageAssetId, `shots[${index}].last_image_asset_id`),
    referenceImageAssetIds: refs,
  };
}

function validateStoryboardCompositionInput(body: Record<string, unknown>): AgentVideoCompositionInput {
  if (!Array.isArray(body.shots)) throw new ValidationError("shots must be an array");
  if (body.shots.length === 0) throw new ValidationError("shots must include at least one shot");
  if (body.shots.length > 12) throw new ValidationError("shots must include at most 12 shots");
  return {
    shots: body.shots.map(validateStoryboardShot),
    model: validateOptionalStoryboardText(body.model, "model"),
  };
}

function validateStoryboardDraftInput(
  body: Record<string, unknown>,
  project: VideoProjectRow,
): VideoStoryboardDraftInput {
  const title = body.title === undefined ? project.title : validateTitle(body.title);
  const objectiveRaw = body.objective === undefined ? project.objective : body.objective;
  const objective = validateOptionalText(objectiveRaw, "objective");
  if (!objective) throw new ValidationError("objective is required for AI storyboard drafting");
  const brandNotesRaw = body.brand_notes ?? body.brandNotes ?? project.brand_notes;
  const durationRaw = body.duration_seconds ?? body.durationSeconds ?? project.duration_target_seconds;
  const shotCountRaw = body.shot_count ?? body.shotCount;
  const shotCount = shotCountRaw === undefined ? initialDraftShotCount(project.duration_target_seconds) : shotCountRaw;
  if (typeof shotCount !== "number" || !Number.isInteger(shotCount) || shotCount < 1 || shotCount > 12) {
    throw new ValidationError("shot_count must be an integer between 1 and 12");
  }
  const frameMode = body.frame_mode ?? body.frameMode ?? "keyframes_and_reference";
  if (frameMode !== "keyframes" && frameMode !== "reference" && frameMode !== "keyframes_and_reference") {
    throw new ValidationError("frame_mode must be keyframes, reference, or keyframes_and_reference");
  }
  return {
    title,
    objective,
    platform: body.platform === undefined ? project.platform : validatePlatform(body.platform),
    durationSeconds: validateDuration(durationRaw),
    shotCount,
    defaultModel: validateOptionalStoryboardText(body.default_model ?? body.defaultModel, "default_model"),
    frameMode,
    brandNotes: validateOptionalText(brandNotesRaw, "brand_notes"),
  };
}

function initialDraftShotCount(durationSeconds: number): number {
  if (durationSeconds <= 15) return 5;
  if (durationSeconds >= 30) return 6;
  return 4;
}

function storyboardDraftResponse(result: VideoStoryboardDraftResult) {
  return {
    model: result.model,
    shots: result.shots.map((shot) => ({
      title: shot.title,
      prompt: shot.prompt,
      first_keyframe_prompt: shot.firstKeyframePrompt,
      last_keyframe_prompt: shot.lastKeyframePrompt,
      reference_prompt: shot.referencePrompt,
      model: shot.model,
      seconds: shot.seconds,
    })),
    note: result.note,
  };
}

function storyboardSummaryResponse(composition: AgentVideoComposition) {
  return {
    shot_count: composition.summary.shotCount,
    node_count: composition.summary.nodeCount,
    edge_count: composition.summary.edgeCount,
    keyframe_count: composition.summary.keyframeCount,
    reference_count: composition.summary.referenceCount,
    compatibility_notes: composition.summary.compatibilityNotes,
  };
}

function validateGraphNode(raw: unknown, idx: number): GraphNodeInput {
  if (!isPlainJsonObject(raw)) {
    throw new ValidationError(`nodes[${idx}] must be an object`);
  }
  const n = raw as Record<string, unknown>;
  if (typeof n.id !== "string" || !isValidUUID(n.id)) {
    throw new ValidationError(`nodes[${idx}].id must be a UUID`);
  }
  if (typeof n.node_type !== "string" || !VALID_NODE_TYPES.has(n.node_type)) {
    throw new ValidationError(`nodes[${idx}].node_type must be one of: ${[...VALID_NODE_TYPES].join(", ")}`);
  }
  if (!isPlainJsonObject(n.position)) {
    throw new ValidationError(`nodes[${idx}].position must be an object`);
  }
  if (!isPlainJsonObject(n.config)) {
    throw new ValidationError(`nodes[${idx}].config must be an object`);
  }
  for (const axis of ["x", "y"] as const) {
    const value = n.position[axis];
    if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
      throw new ValidationError(`nodes[${idx}].position.${axis} must be a finite number`);
    }
  }
  assertFiniteJsonNumbers(n.config, `nodes[${idx}].config`);
  const nodeType = n.node_type;
  if (nodeType === "clip_sequence") {
    validateClipSequenceConfigShape(n.config);
  }
  const config = nodeType === "clip_sequence" ? normalizeClipSequenceConfig(n.config) : n.config;
  return {
    id: n.id,
    node_type: nodeType,
    position: n.position,
    config,
  };
}

function isPlainJsonObject(raw: unknown): raw is Record<string, unknown> {
  return Boolean(raw) && typeof raw === "object" && !Array.isArray(raw);
}

function assertFiniteJsonNumbers(raw: unknown, path: string): void {
  if (typeof raw === "number" && !Number.isFinite(raw)) {
    throw new ValidationError(`${path} contains a non-finite number`);
  }
  if (Array.isArray(raw)) {
    raw.forEach((value, index) => {
      assertFiniteJsonNumbers(value, `${path}[${index}]`);
    });
  } else if (isPlainJsonObject(raw)) {
    for (const [key, value] of Object.entries(raw)) assertFiniteJsonNumbers(value, `${path}.${key}`);
  }
}

function validateClipSequenceConfigShape(raw: unknown): void {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const config = raw as Record<string, unknown>;
  for (const key of ["clipAssetIds", "clip_asset_ids"]) {
    const ids = config[key];
    if (ids !== undefined && !Array.isArray(ids)) {
      throw new ValidationError("clip_sequence config.clipAssetIds must be an array");
    }
  }
}

function validateGraphEdge(raw: unknown, idx: number, nodeIds: Set<string>): GraphEdgeInput {
  if (!raw || typeof raw !== "object") {
    throw new ValidationError(`edges[${idx}] must be an object`);
  }
  const e = raw as Record<string, unknown>;
  for (const field of ["source_node_id", "target_node_id", "source_handle", "target_handle"] as const) {
    if (typeof e[field] !== "string" || !(e[field] as string).trim()) {
      throw new ValidationError(`edges[${idx}].${field} must be a non-empty string`);
    }
  }
  const sourceId = e.source_node_id as string;
  const targetId = e.target_node_id as string;
  if (!isValidUUID(sourceId) || !isValidUUID(targetId)) {
    throw new ValidationError(`edges[${idx}] node references must be UUIDs`);
  }
  if (!nodeIds.has(sourceId) || !nodeIds.has(targetId)) {
    throw new ValidationError(`edges[${idx}] references a node not in the posted graph`);
  }
  if (sourceId === targetId) {
    throw new ValidationError(`edges[${idx}] connects a node to itself`);
  }
  return {
    id: typeof e.id === "string" && isValidUUID(e.id) ? e.id : undefined,
    source_node_id: sourceId,
    source_handle: e.source_handle as string,
    target_node_id: targetId,
    target_handle: e.target_handle as string,
  };
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function validateEdgeHandles(edges: GraphEdgeInput[], typeById: Map<string, string>): void {
  const singletonInputs = new Set<string>();
  edges.forEach((edge, idx) => {
    const srcType = typeById.get(edge.source_node_id) as VideoStudioNodeType;
    const tgtType = typeById.get(edge.target_node_id) as VideoStudioNodeType;
    const out = VIDEO_STUDIO_NODE_OUTPUT[srcType] ?? null;
    if (out === null) {
      throw new ValidationError(`edges[${idx}] source node type '${srcType}' has no output`);
    }
    if (edge.source_handle !== "out" || VIDEO_STUDIO_TARGET_HANDLE_PORT[tgtType][edge.target_handle] !== out) {
      throw new ValidationError(`edges[${idx}] joins incompatible handles: '${srcType}' → '${tgtType}'`);
    }
    if (!VIDEO_STUDIO_MULTI_INPUT_TARGET_HANDLES.has(edge.target_handle)) {
      const key = `${edge.target_node_id}\0${edge.target_handle}`;
      if (singletonInputs.has(key)) {
        throw new ValidationError(`edges contain multiple incoming edges for '${tgtType}.${edge.target_handle}'`);
      }
      singletonInputs.add(key);
    }
  });
}

function assertAcyclic(nodeIds: Set<string>, edges: GraphEdgeInput[]): void {
  const adjacency = new Map<string, string[]>();
  for (const id of nodeIds) adjacency.set(id, []);
  for (const e of edges) adjacency.get(e.source_node_id)?.push(e.target_node_id);

  const state = new Map<string, number>();
  const onStack = (id: string): boolean => {
    state.set(id, 1);
    for (const next of adjacency.get(id) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1 || (s === 0 && onStack(next))) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const id of nodeIds) {
    if ((state.get(id) ?? 0) === 0 && onStack(id)) {
      throw new ValidationError("graph contains a cycle");
    }
  }
}

/** Validate each `clip_sequence` node's `clipAssetIds[]` points at a generated clip in this project. */
async function validateClipSequenceConfigs(
  pool: PgPool,
  videoProjectId: string,
  nodes: GraphNodeInput[],
): Promise<void> {
  const referenced = new Set<string>();
  for (const node of nodes) {
    if (node.node_type !== "clip_sequence") continue;
    const ids = node.config.clipAssetIds;
    if (ids === undefined) continue;
    if (!Array.isArray(ids)) {
      throw new ValidationError("clip_sequence config.clipAssetIds must be an array");
    }
    for (const id of ids) {
      if (typeof id !== "string" || !isValidUUID(id)) {
        throw new ValidationError("clip_sequence config.clipAssetIds entries must be UUIDs");
      }
      referenced.add(id);
    }
  }
  if (referenced.size === 0) return;

  const res = await pool.query<{ id: string; node_id: string | null; kind: string }>(
    `SELECT id, node_id, kind FROM video_assets
      WHERE video_project_id = $1 AND kind = 'generated_clip' AND id = ANY($2)`,
    [videoProjectId, [...referenced]],
  );
  const valid = new Set(res.rows.map((r) => r.id));
  for (const id of referenced) {
    if (!valid.has(id)) {
      throw new ValidationError(`clip_sequence references ${id}, which is not a generated clip in this project`);
    }
  }
  for (const node of nodes) {
    if (node.node_type !== "clip_sequence") continue;
    assertOneTakePerVideoNode(
      clipAssetIdsFromConfig(node.config),
      res.rows.map((asset) => ({
        id: asset.id,
        nodeId: asset.node_id,
        kind: asset.kind,
      })),
    );
  }
}

/**
 * Project-scoped SSE for generation progress. Ephemeral — no replay or seq
 * IDs; on (re)connect the client refetches the project for authoritative
 * state. Modeled on `project-events-sse.ts`.
 */
function buildVideoEventsSseResponse(
  bus: ProjectEventBus,
  req: Request,
  videoProjectId: string,
  userId?: string,
  userConnections?: UserSseConnectionRegistry,
  accessCheck?: SseAccessCheck,
): Response {
  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();
      let closed = false;
      let callback: Parameters<ProjectEventBus["subscribe"]>[1] | null = null;
      // Declared before `cleanup` can run so the subscribe-failure path
      // does not hit a TDZ ReferenceError.
      let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
      let unregisterUser: (() => void) | null = null;
      let stopAccessWatch: (() => void) | null = null;

      function send(envelope: { type: string; payload: Record<string, unknown>; ts: string }): void {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(envelope)}\n\n`));
        } catch {
          closed = true;
        }
      }
      function keepalive(): void {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`:keepalive\n\n`));
        } catch {
          closed = true;
        }
      }
      function cleanup(): void {
        if (closed) return;
        closed = true;
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        stopAccessWatch?.();
        unregisterUser?.();
        unregisterUser = null;
        if (callback) {
          bus
            .unsubscribe(videoProjectId, callback)
            .catch((err) =>
              log.warn("video sse unsubscribe failed", { video_project_id: videoProjectId, error: String(err) }),
            );
        }
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      }

      if (userConnections && userId) {
        unregisterUser = userConnections.register(userId, cleanup);
        if (closed) return;
      }

      controller.enqueue(encoder.encode(`retry: 3000\n\n`));

      callback = send;
      try {
        await bus.subscribe(videoProjectId, callback);
      } catch (err) {
        log.error("video sse subscribe failed", { video_project_id: videoProjectId, error: String(err) });
        callback = null;
        cleanup();
        return;
      }

      // The client may have gone away while we awaited the subscribe; its abort
      // event has already fired, so arming timers now would leak them.
      if (closed || req.signal.aborted) {
        cleanup();
        return;
      }

      keepaliveTimer = setInterval(keepalive, SSE_KEEPALIVE_INTERVAL_MS);
      if (accessCheck) {
        stopAccessWatch = watchSseAccess({
          check: accessCheck,
          onRevoked: cleanup,
          stream: `video-project:${videoProjectId}`,
        });
      }
      req.signal.addEventListener("abort", cleanup);
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

const PROJECT_COLUMNS = `id, team_id, created_by, title, platform, aspect_ratio,
  duration_target_seconds, objective, brand_notes, excluded_video_models, final_export_asset_id, export_stale,
  graph_revision, status, schema_version, created_at, updated_at`;

const JOB_COLUMNS = `id, video_project_id, node_id, job_type, status, provider_job_id,
  model, cost_usd, input, result_asset_id, error, attempts, created_at, updated_at`;

export function createVideoStudioRoutes(pool: PgPool, eventBus?: ProjectEventBus, deps: VideoStudioRouteDeps = {}) {
  const { withVideoProjectAccess } = createVideoProjectAccessMiddleware(pool);
  const sseAccess = createSseAccessChecks(pool);
  const draftStoryboard = deps.draftStoryboard ?? draftStoryboardWithOpenRouter;
  const storageDriver = deps.storageDriver ?? getStorageDriver();
  // Patterns match after `/api` is stripped — bare `/video-projects/…`.
  const idPattern = /^\/video-projects\/([a-f0-9-]{36})(?:\/|$)/;
  const nodeIdPattern = /\/nodes\/([a-f0-9-]{36})\/generate$/;
  const jobIdPattern = /\/jobs\/([a-f0-9-]{36})(?:\/cancel)?$/;
  const assetIdPattern = /\/assets\/([a-f0-9-]{36})$/;
  const uploadIdPattern = /\/images\/([a-f0-9-]{36})\/stream-upload$/;
  const clipSeqSwapPattern = /\/clip-sequence\/([a-f0-9-]{36})\/swap$/;

  async function loadProjectRow(id: string): Promise<VideoProjectRow | null> {
    const res = await pool.query<VideoProjectRow>(`SELECT ${PROJECT_COLUMNS} FROM video_projects WHERE id = $1`, [id]);
    return res.rows[0] ? normalizeVideoProjectRow(res.rows[0]) : null;
  }

  async function createVideoProject(req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) throw new ValidationError("a team is required to create a video project");
    const body = await readJsonBody(req);
    const title = body.title === undefined ? "Untitled Video" : validateTitle(body.title);
    const platform = body.platform === undefined ? "universal" : validatePlatform(body.platform);
    const aspectRatio = body.aspect_ratio === undefined ? "9:16" : validateAspectRatio(body.aspect_ratio);
    const duration = body.duration_target_seconds === undefined ? 15 : validateDuration(body.duration_target_seconds);
    const objective = validateOptionalText(body.objective, "objective");
    const brandNotes = validateOptionalText(body.brand_notes, "brand_notes");
    const excludedVideoModels =
      body.excluded_video_models === undefined ? [] : validateExcludedVideoModels(body.excluded_video_models);

    const inserted = await pool.query<VideoProjectRow>(
      `INSERT INTO video_projects
         (team_id, created_by, title, platform, aspect_ratio, duration_target_seconds, objective, brand_notes,
          excluded_video_models)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[])
       RETURNING ${PROJECT_COLUMNS}`,
      [
        ctx.teamId,
        ctx.userId || null,
        title,
        platform,
        aspectRatio,
        duration,
        objective,
        brandNotes,
        excludedVideoModels,
      ],
    );
    const row = inserted.rows[0] ? normalizeVideoProjectRow(inserted.rows[0]) : undefined;
    if (!row) throw new NotFoundError("video_project", "create_failed");
    return jsonResponse({ video_project: row }, 201);
  }

  async function listVideoProjects(_req: Request, ctx: AuthContext): Promise<Response> {
    if (!ctx.teamId) return jsonResponse({ video_projects: [] });
    const res = await pool.query<VideoProjectRow>(
      `SELECT ${PROJECT_COLUMNS} FROM video_projects
        WHERE team_id = $1
          AND ($3::boolean OR created_by = $2)
        ORDER BY updated_at DESC`,
      [ctx.teamId, ctx.userId, await canSeeTeammatesWork(pool, ctx.teamId, ctx)],
    );
    return jsonResponse({ video_projects: res.rows.map(normalizeVideoProjectRow) });
  }

  async function getOrCreateAgentTask(_req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const binding = await getOrCreateVideoProjectAgentTask(pool, {
      videoProjectId: ctx.videoProjectId,
      teamId: ctx.teamId,
      createdBy: ctx.userId,
    });
    return jsonResponse({ task_id: binding.taskId, created: binding.created }, binding.created ? 201 : 200);
  }

  async function getVideoProject(_req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    // Self-heal a clip_sequence whose clipAssetIds was clobbered by a stale
    // graph save, so the full-load (and the export gate it feeds) reflects the
    // clips that actually exist. No-op once the list is populated.
    const healed = await healClipSequences(pool, ctx.videoProjectId);
    if (healed.changed) await publishVideoGraphUpdated(ctx.videoProjectId, healed.currentRevision, null);
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
      const projectRes = await client.query<VideoProjectRow>(
        `SELECT ${PROJECT_COLUMNS} FROM video_projects WHERE id = $1`,
        [ctx.videoProjectId],
      );
      const project = projectRes.rows[0] ? normalizeVideoProjectRow(projectRes.rows[0]) : null;
      if (!project) throw new NotFoundError("video_project", ctx.videoProjectId);

      const nodesRes = await client.query(
        `SELECT id, node_type, position, config, created_at, updated_at
           FROM video_graph_nodes WHERE video_project_id = $1 ORDER BY created_at ASC`,
        [ctx.videoProjectId],
      );
      const edgesRes = await client.query(
        `SELECT id, source_node_id, source_handle, target_node_id, target_handle
           FROM video_graph_edges WHERE video_project_id = $1`,
        [ctx.videoProjectId],
      );
      const assetsRes = await client.query(
        `SELECT id, node_id, kind, variant_group_id, storage_path, mime_type, size_bytes,
                width, height, duration_seconds, metadata, created_at
           FROM video_assets WHERE video_project_id = $1 ORDER BY created_at ASC`,
        [ctx.videoProjectId],
      );
      const jobsRes = await client.query(
        `WITH latest_node_jobs AS (
           SELECT DISTINCT ON (node_id)
                  id, video_project_id, node_id, job_type, status, provider_job_id,
                  model, cost_usd, input, result_asset_id, error, attempts, created_at, updated_at
             FROM video_generation_jobs
            WHERE video_project_id = $1
              AND node_id IS NOT NULL
            ORDER BY node_id, created_at DESC
         ),
         live_project_jobs AS (
           SELECT id, video_project_id, node_id, job_type, status, provider_job_id,
                  model, cost_usd, input, result_asset_id, error, attempts, created_at, updated_at
             FROM video_generation_jobs
            WHERE video_project_id = $1
              AND node_id IS NULL
              AND status IN ('queued', 'running', 'polling')
         )
         SELECT id, node_id, job_type, status, provider_job_id, model, cost_usd,
                input, result_asset_id, error, attempts, created_at, updated_at
           FROM latest_node_jobs
          WHERE status IN ('queued', 'running', 'polling', 'ambiguous', 'completed', 'failed', 'cancelled')
         UNION ALL
         SELECT id, node_id, job_type, status, provider_job_id, model, cost_usd,
                input, result_asset_id, error, attempts, created_at, updated_at
           FROM live_project_jobs
          ORDER BY created_at ASC`,
        [ctx.videoProjectId],
      );
      const commentsRes = await client.query(
        `SELECT id, video_project_id, video_asset_id, frame_x, frame_y, timecode_seconds, text, status,
                author_id, author_name, author_detached_reason, created_at, resolved_at, updated_at
           FROM video_comments WHERE video_project_id = $1 ORDER BY created_at ASC`,
        [ctx.videoProjectId],
      );
      await client.query("COMMIT");
      return jsonResponse({
        video_project: project,
        nodes: nodesRes.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return { ...row, position: parseJsonb(row.position), config: parseJsonb(row.config) };
        }),
        edges: edgesRes.rows,
        assets: assetsRes.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return { ...row, metadata: parseJsonb(row.metadata) };
        }),
        active_jobs: jobsRes.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return { ...row, input: parseJsonb(row.input) };
        }),
        comments: commentsRes.rows.map((r) => {
          const row = r as Record<string, unknown>;
          return {
            ...row,
            frame_x: Number(row.frame_x),
            frame_y: Number(row.frame_y),
            timecode_seconds: Number(row.timecode_seconds),
          };
        }),
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  async function updateVideoProject(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    const sets: string[] = [];
    const params: unknown[] = [];
    if (body.title !== undefined) {
      params.push(validateTitle(body.title));
      sets.push(`title = $${params.length}`);
    }
    if (body.platform !== undefined) {
      params.push(validatePlatform(body.platform));
      sets.push(`platform = $${params.length}`);
    }
    if (body.aspect_ratio !== undefined) {
      params.push(validateAspectRatio(body.aspect_ratio));
      const aspectRatioParam = `$${params.length}`;
      sets.push(
        `export_stale = CASE
           WHEN aspect_ratio IS DISTINCT FROM ${aspectRatioParam}
            AND (final_export_asset_id IS NOT NULL OR EXISTS (
              SELECT 1 FROM video_assets
               WHERE video_project_id = video_projects.id AND kind = 'final_export'
            ))
           THEN true ELSE export_stale END`,
      );
      sets.push(`aspect_ratio = ${aspectRatioParam}`);
    }
    if (body.duration_target_seconds !== undefined) {
      params.push(validateDuration(body.duration_target_seconds));
      sets.push(`duration_target_seconds = $${params.length}`);
    }
    if (body.objective !== undefined) {
      params.push(validateOptionalText(body.objective, "objective"));
      sets.push(`objective = $${params.length}`);
    }
    if (body.brand_notes !== undefined) {
      params.push(validateOptionalText(body.brand_notes, "brand_notes"));
      sets.push(`brand_notes = $${params.length}`);
    }
    if (body.excluded_video_models !== undefined) {
      params.push(validateExcludedVideoModels(body.excluded_video_models));
      sets.push(`excluded_video_models = $${params.length}::text[]`);
    }
    if (sets.length === 0) throw new ValidationError("at least one field required");

    params.push(ctx.videoProjectId);
    await pool.query(`UPDATE video_projects SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
    const updated = await loadProjectRow(ctx.videoProjectId);
    if (!updated) throw new NotFoundError("video_project", ctx.videoProjectId);
    return jsonResponse({ video_project: updated });
  }

  async function deleteVideoProject(_req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const client = await pool.connect();
    let storagePaths: string[] = [];
    try {
      await client.query("BEGIN");
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, [ctx.videoProjectId]);
      await client.query(`SELECT id FROM video_projects WHERE id = $1 FOR UPDATE`, [ctx.videoProjectId]);
      const assets = await client.query<{ storage_path: string }>(
        `SELECT storage_path FROM video_assets WHERE video_project_id = $1 AND storage_path <> ''`,
        [ctx.videoProjectId],
      );
      storagePaths = assets.rows.map((asset) => asset.storage_path);
      const binding = await client.query<{ task_id: string }>(
        `SELECT task_id FROM video_project_agent_tasks WHERE video_project_id = $1 FOR UPDATE`,
        [ctx.videoProjectId],
      );
      await client.query(
        `UPDATE video_generation_jobs SET status = 'cancelled', updated_at = NOW()
          WHERE video_project_id = $1 AND status IN ('queued', 'running', 'polling')`,
        [ctx.videoProjectId],
      );
      await enqueueVideoStorageCleanup(client, storagePaths);
      await client.query(`DELETE FROM video_projects WHERE id = $1`, [ctx.videoProjectId]);
      const taskId = binding.rows[0]?.task_id;
      if (taskId) await client.query(`DELETE FROM tasks WHERE id = $1`, [taskId]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
    await drainVideoStorageCleanup({ pool, driver: storageDriver, limit: storagePaths.length || 1 }).catch((error) => {
      log.error("video project asset cleanup drain failed", {
        video_project_id: ctx.videoProjectId,
        error: String(error),
      });
    });
    return new Response(null, { status: 204 });
  }

  function edgeKey(e: {
    source_node_id: string;
    source_handle: string;
    target_node_id: string;
    target_handle: string;
  }): string {
    return `${e.source_node_id}\0${e.source_handle}\0${e.target_node_id}\0${e.target_handle}`;
  }

  async function saveVideoProjectGraph(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    if (!Array.isArray(body.nodes)) throw new ValidationError("nodes must be an array");
    if (!Array.isArray(body.edges)) throw new ValidationError("edges must be an array");
    const baseRevision = body.base_revision ?? body.baseRevision;
    if (typeof baseRevision !== "number" || !Number.isInteger(baseRevision) || baseRevision < 0) {
      throw new ValidationError("base_revision must be a non-negative integer");
    }
    const clientMutationId = body.client_mutation_id ?? body.clientMutationId;
    if (typeof clientMutationId !== "string" || !isValidUUID(clientMutationId)) {
      throw new ValidationError("client_mutation_id must be a UUID");
    }

    const nodes = body.nodes.map((n, i) => validateGraphNode(n, i));
    const nodeIds = new Set(nodes.map((n) => n.id));
    if (nodeIds.size !== nodes.length) throw new ValidationError("nodes contain duplicate ids");
    const edges = body.edges.map((e, i) => validateGraphEdge(e, i, nodeIds));

    const typeById = new Map(nodes.map((n) => [n.id, n.node_type]));
    validateEdgeHandles(edges, typeById);
    assertAcyclic(nodeIds, edges);
    if (nodes.filter((n) => n.node_type === "clip_sequence").length > 1) {
      throw new ValidationError("a project may have at most one clip_sequence node");
    }
    await validateClipSequenceConfigs(pool, ctx.videoProjectId, nodes);

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const prepared = await prepareVideoGraphMutation(client, {
        videoProjectId: ctx.videoProjectId,
        baseRevision,
        clientMutationId,
        requestPayload: { nodes, edges },
      });
      if (prepared.kind === "replay") {
        await client.query("COMMIT");
        return jsonResponse({ ...prepared.response, idempotent_replay: true });
      }

      const storedNodes = await client.query<{ id: string; node_type: string }>(
        `SELECT id, node_type FROM video_graph_nodes WHERE video_project_id = $1`,
        [ctx.videoProjectId],
      );
      const storedNodeIds = new Set(storedNodes.rows.map((r) => r.id));
      const removedNodeIds = [...storedNodeIds].filter((id) => !nodeIds.has(id));
      const removedVideoNodeIds = storedNodes.rows
        .filter((row) => row.node_type === "video_generation" && removedNodeIds.includes(row.id))
        .map((row) => row.id);
      let sequenceClipListChanged = false;
      if (removedVideoNodeIds.length > 0) {
        const deletedTakes = await client.query<{ id: string }>(
          `SELECT id FROM video_assets
            WHERE video_project_id = $1 AND node_id = ANY($2::uuid[]) AND kind = 'generated_clip'`,
          [ctx.videoProjectId, removedVideoNodeIds],
        );
        const deletedTakeIds = new Set(deletedTakes.rows.map((row) => row.id));
        if (deletedTakeIds.size > 0) {
          for (const node of nodes) {
            if (node.node_type !== "clip_sequence") continue;
            const current = clipAssetIdsFromConfig(node.config);
            const next = current.filter((assetId) => !deletedTakeIds.has(assetId));
            if (next.length === current.length) continue;
            node.config = { ...node.config, clipAssetIds: next, clipsCurated: true };
            sequenceClipListChanged = true;
          }
        }
      }
      const storedClipSequences = await client.query<{ id: string; config: unknown }>(
        `SELECT id, config FROM video_graph_nodes WHERE video_project_id = $1 AND node_type = 'clip_sequence'`,
        [ctx.videoProjectId],
      );
      const previousClipIdsByNode = new Map(
        storedClipSequences.rows.map((row) => [row.id, clipAssetIdsFromConfig(row.config)] as const),
      );
      for (const node of nodes) {
        if (node.node_type !== "clip_sequence") continue;
        const previous = previousClipIdsByNode.get(node.id) ?? [];
        const next = clipAssetIdsFromConfig(node.config);
        if (!stringArraysEqual(previous, next)) {
          sequenceClipListChanged = true;
          break;
        }
      }
      if (!sequenceClipListChanged) {
        for (const row of storedClipSequences.rows) {
          if (nodeIds.has(row.id)) continue;
          if (clipAssetIdsFromConfig(row.config).length > 0) {
            sequenceClipListChanged = true;
            break;
          }
        }
      }

      for (const node of nodes) {
        if (storedNodeIds.has(node.id)) {
          await client.query(
            // A clip_sequence's membership is authoritative only when the POSTED
            // config is `clipsCurated` (the client set it after learning the real
            // membership via SSE/connect/reorder/useTake). A non-curated empty
            // list is a stale full-graph autosave that predates the worker's
            // append — preserve the stored list AND its curation marker. A curated
            // config (incl. a deliberately-emptied one) applies verbatim, so
            // removing the last clip finally sticks.
            `UPDATE video_graph_nodes
                SET position = $2,
                    config = CASE
                      WHEN $5 = 'clip_sequence'
                           AND (($3::jsonb)->'clipsCurated') IS DISTINCT FROM 'true'::jsonb
                           AND NOT (jsonb_typeof(($3::jsonb)->'clipAssetIds') = 'array'
                                    AND jsonb_array_length(($3::jsonb)->'clipAssetIds') > 0)
                      THEN jsonb_set(
                             jsonb_set($3::jsonb, '{clipAssetIds}', COALESCE(config->'clipAssetIds', '[]'::jsonb)),
                             '{clipsCurated}', COALESCE(config->'clipsCurated', 'false'::jsonb)
                           )
                      ELSE $3::jsonb
                    END
              WHERE id = $1 AND video_project_id = $4`,
            [node.id, JSON.stringify(node.position), JSON.stringify(node.config), ctx.videoProjectId, node.node_type],
          );
        } else {
          await client.query(
            `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
             VALUES ($1, $2, $3, $4, $5)`,
            [node.id, ctx.videoProjectId, node.node_type, JSON.stringify(node.position), JSON.stringify(node.config)],
          );
        }
      }

      if (removedNodeIds.length > 0) {
        await client.query(
          `UPDATE video_generation_jobs SET status = 'cancelled', updated_at = NOW()
            WHERE node_id = ANY($1) AND status IN ('queued', 'running', 'polling')`,
          [removedNodeIds],
        );
        await client.query(
          `DELETE FROM video_graph_edges
            WHERE video_project_id = $1
              AND (source_node_id = ANY($2) OR target_node_id = ANY($2))`,
          [ctx.videoProjectId, removedNodeIds],
        );
        await client.query(`DELETE FROM video_graph_nodes WHERE id = ANY($1)`, [removedNodeIds]);
      }

      const storedEdges = await client.query<{
        source_node_id: string;
        source_handle: string;
        target_node_id: string;
        target_handle: string;
      }>(
        `SELECT source_node_id, source_handle, target_node_id, target_handle
           FROM video_graph_edges WHERE video_project_id = $1`,
        [ctx.videoProjectId],
      );
      const storedEdgeKeys = new Set(storedEdges.rows.map(edgeKey));
      const postedEdgeKeys = new Set(edges.map(edgeKey));

      for (const edge of edges) {
        if (storedEdgeKeys.has(edgeKey(edge))) continue;
        await client.query(
          `INSERT INTO video_graph_edges
             (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
           VALUES ($1, $2, $3, $4, $5)`,
          [ctx.videoProjectId, edge.source_node_id, edge.source_handle, edge.target_node_id, edge.target_handle],
        );
        if (
          edge.target_handle === "clip" &&
          typeById.get(edge.source_node_id) === "video_generation" &&
          typeById.get(edge.target_node_id) === "clip_sequence"
        ) {
          // Wiring an already-completed clip into a sequence adds it scene-keyed
          // (replace the producing node's take, don't blind-append) and marks the
          // sequence curated so the membership survives the same PUT's node-config
          // write. `edge.source_node_id` is the producing video node.
          const sceneRows = await client.query<{ id: string }>(
            `SELECT id FROM video_assets
              WHERE video_project_id = $1 AND node_id = $2 AND kind = 'generated_clip'`,
            [ctx.videoProjectId, edge.source_node_id],
          );
          const sceneAssetIds = new Set(sceneRows.rows.map((r) => r.id));
          const latest = await client.query<{ id: string }>(
            `SELECT id FROM video_assets
              WHERE video_project_id = $1 AND node_id = $2 AND kind = 'generated_clip'
              ORDER BY created_at DESC LIMIT 1`,
            [ctx.videoProjectId, edge.source_node_id],
          );
          const clipId = latest.rows[0]?.id;
          if (clipId) {
            const seqRow = await client.query<{ config: unknown }>(
              `SELECT config FROM video_graph_nodes WHERE id = $1 AND video_project_id = $2`,
              [edge.target_node_id, ctx.videoProjectId],
            );
            const current = clipAssetIdsFromConfig(seqRow.rows[0]?.config);
            const next = placeSceneClipInSequence({ clipAssetIds: current, sceneAssetIds, newAssetId: clipId });
            if (!(next.length === current.length && next.every((id, i) => id === current[i]))) {
              await client.query(
                `UPDATE video_graph_nodes
                    SET config = jsonb_set(
                          jsonb_set(config - 'clip_asset_ids', '{clipAssetIds}', $3::jsonb),
                          '{clipsCurated}', 'true'::jsonb
                        ),
                        updated_at = NOW()
                  WHERE id = $1 AND video_project_id = $2`,
                [edge.target_node_id, ctx.videoProjectId, JSON.stringify(next)],
              );
              sequenceClipListChanged = true;
            }
          }
        }
      }
      for (const stored of storedEdges.rows) {
        if (postedEdgeKeys.has(edgeKey(stored))) continue;
        await client.query(
          `DELETE FROM video_graph_edges
            WHERE video_project_id = $1 AND source_node_id = $2 AND source_handle = $3
              AND target_node_id = $4 AND target_handle = $5`,
          [
            ctx.videoProjectId,
            stored.source_node_id,
            stored.source_handle,
            stored.target_node_id,
            stored.target_handle,
          ],
        );
      }

      const completed = await completeVideoGraphMutation(client, {
        videoProjectId: ctx.videoProjectId,
        baseRevision,
        clientMutationId,
        requestHash: prepared.requestHash,
        markExportStale: sequenceClipListChanged,
        response: {
          video_project_id: ctx.videoProjectId,
          node_count: nodes.length,
          edge_count: edges.length,
          idempotent_replay: false,
        },
      });
      await client.query("COMMIT");
      await publishVideoGraphUpdated(ctx.videoProjectId, completed.currentRevision, null, clientMutationId);
      return jsonResponse(completed.response);
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function previewStoryboardComposition(req: Request, _ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    const input = validateStoryboardCompositionInput(body);
    let composition: AgentVideoComposition;
    try {
      composition = buildAgentVideoStudioComposition(input);
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error));
    }

    return jsonResponse({
      composition: {
        nodes: composition.nodes,
        edges: composition.edges,
      },
      summary: storyboardSummaryResponse(composition),
      generation_node_ids: composition.generationNodeIds,
      note: "Preview only. This does not save the graph, start generation, or spend video credits.",
    });
  }

  async function draftStoryboardComposition(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const project = await loadProjectRow(ctx.videoProjectId);
    if (!project) throw new NotFoundError("video_project", ctx.videoProjectId);
    const body = await readJsonBody(req);
    const input = validateStoryboardDraftInput(body, project);
    try {
      const result = normalizeStoryboardDraftResult(await draftStoryboard(input), input);
      return jsonResponse(storyboardDraftResponse(result));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("OPENROUTER_API_KEY")) {
        throw new WorkerError(message, "AI_STORYBOARD_NOT_CONFIGURED", 424);
      }
      throw error;
    }
  }

  async function applyStoryboardComposition(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    if (body.confirm_replace_graph !== true) {
      throw new ValidationError("confirm_replace_graph must be true to apply a storyboard composition");
    }
    const input = validateStoryboardCompositionInput(body);
    let composition: AgentVideoComposition;
    try {
      composition = buildAgentVideoStudioComposition(input);
    } catch (error) {
      throw new ValidationError(error instanceof Error ? error.message : String(error));
    }

    const graphReq = new Request(req.url, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        nodes: composition.nodes,
        edges: composition.edges,
        base_revision: body.base_revision ?? body.baseRevision,
        client_mutation_id: body.client_mutation_id ?? body.clientMutationId,
      }),
    });
    const graphResponse = await saveVideoProjectGraph(graphReq, ctx);
    const graphResult = (await graphResponse.json()) as { current_revision: number };

    return jsonResponse({
      video_project_id: ctx.videoProjectId,
      current_revision: graphResult.current_revision,
      summary: storyboardSummaryResponse(composition),
      node_count: composition.nodes.length,
      edge_count: composition.edges.length,
      generation_node_ids: composition.generationNodeIds,
      sequence_node_id: composition.clipSequenceNodeId,
      note: "Graph saved only. This does not start generation or spend video credits; generate each video node intentionally from Video Studio.",
    });
  }

  /** Pull a `:nodeId` / `:jobId` / `:assetId` path param or throw a 404. */
  function paramFromPath(req: Request, pattern: RegExp, resource: string): string {
    const m = new URL(req.url).pathname.match(pattern);
    if (!m?.[1]) throw new NotFoundError(resource, "");
    return m[1];
  }

  /**
   * POST /video-projects/:id/nodes/:nodeId/generate — enqueue a generation
   * job; the node's `config` becomes the job `input`. Generation is async.
   */
  async function generateNode(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const nodeId = paramFromPath(req, nodeIdPattern, "video_graph_node");
    const queued = await enqueueVideoStudioNodeGeneration(pool, { videoProjectId: ctx.videoProjectId, nodeId });
    return jsonResponse({ job_id: queued.jobId, status: queued.status, job_type: queued.jobType }, 201);
  }

  /** POST /video-projects/:id/jobs/:jobId/cancel — the worker honors `cancelled` between poll iterations. */
  async function cancelJob(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const jobId = paramFromPath(req, jobIdPattern, "video_generation_job");
    const updated = await pool.query<{
      id: string;
      status: string;
      node_id: string | null;
      job_type: string;
      model: string | null;
      cost_usd: string | number | null;
    }>(
      `UPDATE video_generation_jobs
          SET status = 'cancelled', updated_at = NOW()
        WHERE id = $1 AND video_project_id = $2
          AND status IN ('queued', 'running', 'polling')
        RETURNING id, status, node_id, job_type, model, cost_usd`,
      [jobId, ctx.videoProjectId],
    );
    const cancelled = updated.rows[0];
    if (cancelled) {
      if (eventBus) {
        await eventBus.publish(ctx.videoProjectId, {
          type: VIDEO_JOB_CANCELLED_EVENT_TYPE,
          payload: {
            video_project_id: ctx.videoProjectId,
            job_id: cancelled.id,
            node_id: cancelled.node_id,
            job_type: cancelled.job_type,
            model: cancelled.model,
            cost_usd: cancelled.cost_usd,
          },
        });
      }
      return jsonResponse({ job_id: jobId, status: "cancelled" });
    }
    const existing = await pool.query<{ status: string }>(
      `SELECT status FROM video_generation_jobs WHERE id = $1 AND video_project_id = $2`,
      [jobId, ctx.videoProjectId],
    );
    if (!existing.rows[0]) throw new NotFoundError("video_generation_job", jobId);
    return jsonResponse({ job_id: jobId, status: existing.rows[0].status });
  }

  /** GET /video-projects/:id/jobs/:jobId — current job status/result; the SSE-fallback poll endpoint. */
  async function getJob(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const jobId = paramFromPath(req, jobIdPattern, "video_generation_job");
    const res = await pool.query(
      `SELECT ${JOB_COLUMNS} FROM video_generation_jobs WHERE id = $1 AND video_project_id = $2`,
      [jobId, ctx.videoProjectId],
    );
    const row = res.rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("video_generation_job", jobId);
    return jsonResponse({ job: { ...row, input: parseJsonb(row.input) } });
  }

  /**
   * POST /video-projects/:id/export — enqueue a clip-assembly export job. The
   * partial unique index enforces one in-flight export per project.
   */
  async function exportProject(_req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const healed = await healClipSequences(pool, ctx.videoProjectId);
    if (healed.changed) await publishVideoGraphUpdated(ctx.videoProjectId, healed.currentRevision, null);
    const project = await pool.query<{ graph_revision: string | number }>(
      `SELECT graph_revision FROM video_projects WHERE id = $1`,
      [ctx.videoProjectId],
    );
    if (!project.rows[0]) throw new NotFoundError("video_project", ctx.videoProjectId);
    const queued = await enqueueVideoStudioExport(pool, {
      videoProjectId: ctx.videoProjectId,
      graphRevision: Number(project.rows[0].graph_revision),
    });
    return jsonResponse({ job_id: queued.jobId, status: queued.status, job_type: queued.jobType }, 201);
  }

  /** GET /video-projects/:id/events — SSE stream of generation progress; 503 when no event bus is wired. */
  async function videoEvents(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    if (!eventBus) {
      return jsonResponse({ error: "project_event_bus_not_configured" }, 503);
    }
    return buildVideoEventsSseResponse(
      eventBus,
      req,
      ctx.videoProjectId,
      ctx.userId,
      deps.userSseConnections,
      sseAccess.videoProject(ctx, ctx.videoProjectId),
    );
  }

  /**
   * GET /video-projects/:id/assets/:assetId — stream an asset with HTTP Range
   * support. Cookie-auth via `withVideoProjectAccess`, so a bare `<video>` /
   * `<img>` request authenticates; trusts `size_bytes` to skip a `head()`.
   */
  async function getAsset(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const assetId = paramFromPath(req, assetIdPattern, "video_asset");
    const res = await pool.query<{ storage_path: string; mime_type: string; size_bytes: number }>(
      `SELECT storage_path, mime_type, size_bytes FROM video_assets
        WHERE id = $1 AND video_project_id = $2`,
      [assetId, ctx.videoProjectId],
    );
    const asset = res.rows[0];
    if (!asset) throw new NotFoundError("video_asset", assetId);
    const size = Number(asset.size_bytes);
    if (!Number.isInteger(size) || size <= 0) throw new ValidationError("asset has invalid size_bytes");

    const driver = storageDriver;
    const rangeHeader = req.headers.get("Range");
    if (rangeHeader) {
      const range = parseByteRange(rangeHeader, size);
      if (!range) {
        return new Response(null, { status: 416, headers: { "Content-Range": `bytes */${size}` } });
      }
      const { start, end } = range;
      const rangeStream = await driver.getStream(asset.storage_path, { start, end });
      return new Response(rangeStream, {
        status: 206,
        headers: {
          "Content-Type": asset.mime_type,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": String(end - start + 1),
          "Accept-Ranges": "bytes",
          ...sandboxedResponseHeaders(asset.mime_type, req),
        },
      });
    }

    const body = await driver.getStream(asset.storage_path);
    return new Response(body, {
      headers: {
        "Content-Type": asset.mime_type,
        "Content-Length": String(size),
        "Accept-Ranges": "bytes",
        ...sandboxedResponseHeaders(asset.mime_type, req),
      },
    });
  }

  /**
   * DELETE /video-projects/:id/assets/:assetId — remove a draft take. Refuses a
   * take still selected in the clip_sequence (the user must pick another take
   * for the scene first) and the final_export (re-export to replace it). The
   * storage bytes are deleted best-effort: the row is the source of truth, so
   * an orphaned blob is acceptable, matching the two-phase upload's stance.
   */
  async function deleteAsset(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const assetId = paramFromPath(req, assetIdPattern, "video_asset");
    const found = await pool.query<{ kind: string; storage_path: string }>(
      `SELECT kind, storage_path FROM video_assets WHERE id = $1 AND video_project_id = $2`,
      [assetId, ctx.videoProjectId],
    );
    const asset = found.rows[0];
    if (!asset) throw new NotFoundError("video_asset", assetId);
    if (asset.kind === "final_export") {
      throw new ValidationError("the final export can't be deleted — re-export to replace it");
    }
    const inUse = await pool.query(
      `SELECT 1 FROM video_graph_nodes
        WHERE video_project_id = $1 AND node_type = 'clip_sequence'
          AND config->'clipAssetIds' @> $2::jsonb LIMIT 1`,
      [ctx.videoProjectId, JSON.stringify([assetId])],
    );
    if (inUse.rows.length > 0) {
      throw new ValidationError("this take is in the sequence — pick another take for the scene before deleting it");
    }
    const pinnedByNode = await pool.query(
      `SELECT 1 FROM video_graph_nodes
        WHERE video_project_id = $1 AND config->>'assetId' = $2 LIMIT 1`,
      [ctx.videoProjectId, assetId],
    );
    if (pinnedByNode.rows.length > 0) {
      throw new ValidationError("this image is still used by a node — replace or remove it there first");
    }
    await pool.query(`DELETE FROM video_assets WHERE id = $1 AND video_project_id = $2`, [assetId, ctx.videoProjectId]);
    if (asset.storage_path) await storageDriver.delete(asset.storage_path).catch(() => {});
    return new Response(null, { status: 204 });
  }

  /**
   * POST /video-projects/:id/images/upload-init — begin a two-phase media
   * upload (image, video, or audio). No `video_assets` row is created until
   * upload-complete verifies the streamed bytes; an abandoned upload leaves
   * at most an orphan blob.
   */
  async function imageUploadInit(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    const mimeType = body.mime_type;
    const kind = uploadedAssetKindForMime(mimeType);
    if (!kind) {
      return jsonResponse({ error: "unsupported_media_type", mime_type: mimeType ?? null }, 415);
    }
    const sizeBytes =
      typeof body.size_bytes === "number" ? body.size_bytes : Number.parseInt(String(body.size_bytes), 10);
    if (!Number.isInteger(sizeBytes) || sizeBytes <= 0) {
      throw new ValidationError("size_bytes must be a positive integer");
    }
    const { maxUploadBytes } = loadProjectsConfig();
    const maxBytesForKind = uploadMaxBytesForKind(kind, maxUploadBytes);
    if (sizeBytes > maxBytesForKind) {
      return jsonResponse({ error: "payload_too_large", max_bytes: maxBytesForKind }, 413);
    }

    const uploadId = randomUUID();
    // All three upload phases can derive only the upload id. Keep one canonical
    // key instead of returning a filename-shaped path that stream/complete
    // cannot reproduce.
    const storagePath = buildVideoAssetKey({
      teamId: ctx.teamId,
      videoProjectId: ctx.videoProjectId,
      assetId: uploadId,
      originalName: "image",
    });
    return jsonResponse(
      {
        upload_id: uploadId,
        storage_path: storagePath,
        put_url: `/api/video-projects/${ctx.videoProjectId}/images/${uploadId}/stream-upload`,
      },
      201,
    );
  }

  /**
   * PUT /video-projects/:id/images/:uploadId/stream-upload — stream the image
   * bytes to storage, capping the size up front (an over-cap body is a 413).
   */
  async function imageStreamUpload(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const uploadId = paramFromPath(req, uploadIdPattern, "video_image_upload");
    if (!req.body) throw new ValidationError("request body required");

    const { maxUploadBytes } = loadProjectsConfig();
    const declared = Number.parseInt(req.headers.get("Content-Length") ?? "", 10);
    if (Number.isInteger(declared) && declared > maxUploadBytes) {
      return jsonResponse({ error: "payload_too_large", max_bytes: maxUploadBytes }, 413);
    }

    const storagePath = buildVideoAssetKey({
      teamId: ctx.teamId,
      videoProjectId: ctx.videoProjectId,
      assetId: uploadId,
      originalName: "image",
    });
    const driver = storageDriver;
    try {
      // A streamed-but-never-completed upload leaves an orphan blob; enqueue it
      // for the storage-cleanup outbox so it is reclaimed if upload-complete
      // never claims it.
      await enqueueVideoStorageCleanup(pool, [storagePath]);
      const { etag } = await driver.put(storagePath, req.body, {
        contentType: req.headers.get("Content-Type") ?? "application/octet-stream",
        sizeBytes: Number.isInteger(declared) && declared > 0 ? declared : maxUploadBytes,
      });
      return jsonResponse({ upload_id: uploadId, etag });
    } catch (err) {
      if (err instanceof Error && /exceeds declared size_bytes/.test(err.message)) {
        return jsonResponse({ error: "payload_too_large", max_bytes: maxUploadBytes }, 413);
      }
      throw err;
    }
  }

  /**
   * POST /video-projects/:id/images/upload-complete — verify the streamed
   * bytes and create the `uploaded_image`/`uploaded_video`/`uploaded_audio`
   * `video_assets` row, with the kind derived from the declared MIME.
   */
  async function imageUploadComplete(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const body = await readJsonBody(req);
    const uploadId = body.upload_id;
    if (typeof uploadId !== "string" || !isValidUUID(uploadId)) {
      throw new ValidationError("upload_id must be a UUID");
    }
    const declaredMime = body.mime_type;
    const kind = uploadedAssetKindForMime(declaredMime);
    if (typeof declaredMime !== "string" || !kind) {
      return jsonResponse({ error: "unsupported_media_type", mime_type: declaredMime ?? null }, 415);
    }

    const storagePath = buildVideoAssetKey({
      teamId: ctx.teamId,
      videoProjectId: ctx.videoProjectId,
      assetId: uploadId,
      originalName: "image",
    });
    // stream-upload enqueues this key before writing bytes. Claiming the blob
    // (or finding a prior claim on replay) and retiring that cleanup work must
    // commit together: otherwise the cleanup worker retries forever against an
    // authoritative asset, or a failed completion leaks an unreclaimable blob.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await lockVideoStorageCleanupPath(client, storagePath);
      // Inspect bytes only after cleanup is excluded. A pre-lock HEAD can race
      // with deletion and would let us commit an asset whose blob is gone.
      const driver = storageDriver;
      const head = await driver.head(storagePath);
      if (!head || !Number.isInteger(head.size) || head.size <= 0) {
        await client.query("ROLLBACK");
        return jsonResponse({ error: "bytes_not_found" }, 422);
      }
      const { maxUploadBytes } = loadProjectsConfig();
      const maxBytesForKind = uploadMaxBytesForKind(kind, maxUploadBytes);
      if (head.size > maxBytesForKind) {
        await client.query("ROLLBACK");
        return jsonResponse({ error: "payload_too_large", max_bytes: maxBytesForKind }, 413);
      }
      const headBytes = await readHeadBytes(await driver.getStream(storagePath, { start: 0, end: 15 }), 16);
      // The byte signature can be ambiguous (ISO BMFF is video/mp4 or
      // audio/mp4), so the declaration must be a member of the sniffed
      // candidates rather than an exact match.
      const candidates = sniffUploadMimeCandidates(headBytes);
      const mimeType = declaredMime.toLowerCase();
      if (!candidates.includes(mimeType)) {
        await client.query("ROLLBACK");
        return jsonResponse(
          { error: "unsupported_media_type", mime_type: candidates[0] ?? null, declared_mime_type: declaredMime },
          415,
        );
      }
      const inserted = await client.query(
        `INSERT INTO video_assets (id, video_project_id, kind, storage_path, mime_type, size_bytes)
         VALUES ($1, $2, $6, $3, $4, $5)
         ON CONFLICT (id) DO NOTHING
         RETURNING id, node_id, kind, variant_group_id, storage_path, mime_type, size_bytes,
                   width, height, duration_seconds, metadata, created_at`,
        [uploadId, ctx.videoProjectId, storagePath, mimeType, head.size, kind],
      );
      const created = Boolean(inserted.rows[0]);
      const row =
        (inserted.rows[0] as Record<string, unknown> | undefined) ??
        (
          await client.query(
            `SELECT id, node_id, kind, variant_group_id, storage_path, mime_type, size_bytes,
                    width, height, duration_seconds, metadata, created_at
               FROM video_assets WHERE id = $1 AND video_project_id = $2`,
            [uploadId, ctx.videoProjectId],
          )
        ).rows[0];
      if (!row) throw new NotFoundError("video_asset", "create_failed");
      await client.query(`DELETE FROM video_storage_cleanup_jobs WHERE storage_path = $1`, [storagePath]);
      await client.query("COMMIT");
      return jsonResponse({ asset: { ...row, metadata: parseJsonb(row.metadata) } }, created ? 201 : 200);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * POST /video-projects/:id/clip-sequence/:nodeId/swap — replace one clip in a
   * clip_sequence's ordered clipAssetIds in place (Bonus 11 accept). When a
   * final_export already exists the swap invalidates it, so the project is
   * marked export_stale in the same transaction (Req 11.7).
   */
  async function swapClip(req: Request, ctx: VideoProjectAccessContext): Promise<Response> {
    const nodeId = paramFromPath(req, clipSeqSwapPattern, "video_graph_node");
    const body = await readJsonBody(req);
    const oldAssetId = body.old_asset_id;
    const newAssetId = body.new_asset_id;
    if (
      typeof oldAssetId !== "string" ||
      !isValidUUID(oldAssetId) ||
      typeof newAssetId !== "string" ||
      !isValidUUID(newAssetId)
    ) {
      throw new ValidationError("old_asset_id and new_asset_id must be UUIDs");
    }

    const mutation = await withVideoGraphRevisionMutation(pool, ctx.videoProjectId, async (client) => {
      const assets = await client.query<{ id: string }>(
        `SELECT id FROM video_assets WHERE video_project_id = $1 AND kind = 'generated_clip' AND id = ANY($2)`,
        [ctx.videoProjectId, [oldAssetId, newAssetId]],
      );
      const valid = new Set(assets.rows.map((r) => r.id));
      if (!valid.has(oldAssetId) || !valid.has(newAssetId)) {
        throw new ValidationError("both clips must be generated clips in this project");
      }
      const node = await client.query<{ config: unknown }>(
        `SELECT config FROM video_graph_nodes WHERE id = $1 AND video_project_id = $2 AND node_type = 'clip_sequence'`,
        [nodeId, ctx.videoProjectId],
      );
      if (!node.rows[0]) throw new NotFoundError("video_graph_node", nodeId);
      const config = parseJsonb(node.rows[0].config);
      const ids = Array.isArray(config.clipAssetIds)
        ? config.clipAssetIds.filter((x): x is string => typeof x === "string")
        : [];
      const idx = ids.indexOf(oldAssetId);
      if (idx === -1) throw new ValidationError("old_asset_id is not in this clip sequence");
      if (oldAssetId === newAssetId) {
        return { value: { clipAssetIds: ids, exportStale: false }, changed: false };
      }
      ids[idx] = newAssetId;
      await client.query(
        // Explicit authoritative edit → mark curated so a stale autosave can't revert it.
        `UPDATE video_graph_nodes
            SET config = jsonb_set(jsonb_set(config, '{clipAssetIds}', $3::jsonb), '{clipsCurated}', 'true'::jsonb),
                updated_at = NOW()
          WHERE id = $1 AND video_project_id = $2`,
        [nodeId, ctx.videoProjectId, JSON.stringify(ids)],
      );
      const hasExport = await client.query(
        `SELECT 1 FROM video_assets WHERE video_project_id = $1 AND kind = 'final_export' LIMIT 1`,
        [ctx.videoProjectId],
      );
      const exportStale = Boolean(hasExport.rows[0]);
      return {
        value: { clipAssetIds: ids, exportStale },
        changed: true,
        markExportStale: exportStale,
      };
    });
    if (mutation.changed) await publishVideoGraphUpdated(ctx.videoProjectId, mutation.currentRevision, null);
    return jsonResponse({
      clip_asset_ids: mutation.value.clipAssetIds,
      export_stale: mutation.value.exportStale,
      current_revision: mutation.currentRevision,
    });
  }

  async function publishVideoGraphUpdated(
    videoProjectId: string,
    currentRevision: number,
    focusShotId: string | null,
    originClientMutationId: string | null = null,
  ): Promise<void> {
    if (!eventBus) return;
    await eventBus.publish(
      videoProjectId,
      buildVideoGraphUpdatedEvent({ videoProjectId, currentRevision, focusShotId, originClientMutationId }),
    );
  }

  return {
    createVideoProject,
    listVideoProjects,
    getOrCreateAgentTask: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(getOrCreateAgentTask),
    getVideoProject: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(getVideoProject),
    updateVideoProject: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(updateVideoProject),
    deleteVideoProject: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(deleteVideoProject),
    saveVideoProjectGraph: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(saveVideoProjectGraph),
    draftStoryboardComposition: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(draftStoryboardComposition),
    previewStoryboardComposition: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(
      previewStoryboardComposition,
    ),
    applyStoryboardComposition: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(applyStoryboardComposition),
    generateNode: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(generateNode),
    cancelJob: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(cancelJob),
    getJob: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(getJob),
    exportProject: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(exportProject),
    videoEvents: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(videoEvents),
    getAsset: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(getAsset),
    deleteAsset: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(deleteAsset),
    imageUploadInit: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(imageUploadInit),
    imageStreamUpload: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(imageStreamUpload),
    imageUploadComplete: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(imageUploadComplete),
    swapClip: withVideoProjectAccess(videoProjectIdFromPath(idPattern))(swapClip),
  };
}
