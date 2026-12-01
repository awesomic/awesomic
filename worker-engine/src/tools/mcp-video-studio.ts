/**
 * Scoped Video Studio MCP tools.
 *
 * The registration contract is exported so the host stdio process and a thin
 * sandbox forwarder can expose identical names and input schemas. Executors
 * own authorization and persistence; registering tools never reads env/DB.
 */

import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import Redis from "ioredis";
import { z } from "zod/v4";
import { createStudioMcpServer } from "@/agent/capabilities/tool-argument-guide.ts";
import { CANONICAL_VIDEO_GENERATE_TOOL_NAME, VIDEO_STUDIO_TOOL_NAMES } from "@/agent/capabilities/video-studio-tool.ts";
import { healClipSequences } from "@/api/lib/video-clip-sequence.ts";
import { canUserOpenVideoProject } from "@/api/middleware/video-project-access.ts";
import { createPool, MCP_SUBPROCESS_POOL_MAX, type PgPool } from "@/db/pool.ts";
import { publishProjectEvent } from "@/events/project-event-bus.ts";
import { aspectToResolution } from "@/queue/video-ffmpeg.ts";
import { NotFoundError, WorkerError } from "@/shared/index.ts";
import {
  describeVideoModelDurations,
  VIDEO_ASPECT_RATIOS,
  VIDEO_DURATION_BOUNDS_SECONDS,
} from "@/tools/imagegen/video-model-limits.ts";
import { parseGeneratedMediaReceipt } from "@/video-studio/agent-broker-contract.ts";
import {
  type AgentVideoComposition,
  type AgentVideoCompositionInput,
  type AgentVideoCompositionShot,
  buildAgentVideoStudioComposition,
} from "@/video-studio/agent-composition.ts";
import {
  applyVideoStudioEditMutation,
  loadVideoStudioGraphSnapshot,
  parseVideoStudioEditRequest,
  prepareVideoGraphMutation,
  previewVideoStudioEditMutation,
  recordVideoGraphActionReceipt,
  VIDEO_STUDIO_EDIT_OPERATION_INPUT_SCHEMA,
  type VideoStudioEditRequest,
} from "@/video-studio/agent-mutations.ts";
import {
  assertHostGenerationWorkspace,
  findSessionVideoJob,
  installHostGeneratedMedia,
  loadAcceptedGeneratedMedia,
  loadCanonicalGenerationScope,
  type SessionVideoJob,
} from "@/video-studio/canonical-generation-result.ts";
import { GeneratedMediaDeliveryError } from "@/video-studio/generated-media-delivery.ts";
import {
  enqueueCanonicalVideoGeneration,
  enqueueVideoStudioExport,
  enqueueVideoStudioNodeGeneration,
} from "@/video-studio/job-actions.ts";

type ToolTextResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (raw == null) return {};
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export const VIDEO_STUDIO_MUTATION_KEY_MAX_LENGTH = 256;
const COMPOSITION_HINT_NOTE =
  "Use the example's accepted version-pinned remoteUrl and exact size, and key the asset by file_id with id=file_id. Duration, frame count, dimensions, and hasAudioTrack=false are illustrative defaults, not measurements; false does not establish that the clip is silent. Before placing the clip, run ffprobe on the installed file_path to read the actual duration, video dimensions, and audio streams, then replace those example fields and recalculate durationInFrames. If probing fails, report the missing measurements instead of claiming the clip's duration, dimensions, or audio are verified. Add an item referencing assetId=file_id and sourceShotId=shot_id inside a track.";
export const CANONICAL_VIDEO_GENERATE_TOOL_DESCRIPTION =
  "Generate one video shot in the current project, install the accepted media into this turn, and return its canonical project-file path. Keywords: video clip, shot, take, scene, b-roll, animation, text-to-video, timeline. Each call spends the user's credits and the video can take minutes; a call that answers it is still generating names the id to call again with, which collects that same video without paying again. Generate the shots the request needs; retrying a failed shot is fine, but ask before shots beyond the request. Place the clip by creating/updating video/composition.json (the Studio timeline document). Follow this exact schema; replace FILE_ID/SHOT_ID/VERSION_ID and the illustrative size 0 with the accepted result. Every successful result carries a version-pinned composition_hint. " +
  COMPOSITION_HINT_NOTE +
  " Schema example: " +
  JSON.stringify(buildCompositionHintExample("FILE_ID", "SHOT_ID", 4, { versionId: "VERSION_ID", sizeBytes: 0 }));
const RFC_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const mutationKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(VIDEO_STUDIO_MUTATION_KEY_MAX_LENGTH)
  .describe("Stable idempotency key chosen by the agent; it need not be a UUID.");

/** Preserve valid UUID callers; deterministically map human/agent stable keys into the UUID receipt column. */
export function canonicalizeVideoStudioMutationKey(raw: string): string {
  const key = raw.trim();
  if (!key || key.length > VIDEO_STUDIO_MUTATION_KEY_MAX_LENGTH) {
    throw new WorkerError(
      `client_mutation_id must contain 1-${VIDEO_STUDIO_MUTATION_KEY_MAX_LENGTH} characters`,
      "INVALID_VIDEO_STUDIO_MUTATION_KEY",
      400,
    );
  }
  if (RFC_UUID_PATTERN.test(key)) return key;
  const bytes = createHash("sha256").update(`video-studio-mutation-key:${key}`).digest();
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const [MIN_SHOT_SECONDS, MAX_SHOT_SECONDS] = VIDEO_DURATION_BOUNDS_SECONDS;

/**
 * Wire contract for one storyboard shot. Exported so the duration bound stays
 * pinned by a test — it used to hardcode 20, which was Sora 2 Pro's ceiling and
 * silently outlived the model.
 */
export const shotSchema = z
  .object({
    title: z.string().optional().describe("Short internal label for this shot."),
    prompt: z.string().min(1).describe("Motion prompt for this video-generation node."),
    model: z.string().optional().describe("Optional per-shot video model override."),
    seconds: z
      .number()
      .int()
      .min(MIN_SHOT_SECONDS)
      .max(MAX_SHOT_SECONDS)
      .optional()
      .describe(
        `Optional clip duration, ${MIN_SHOT_SECONDS}-${MAX_SHOT_SECONDS}s. Each model narrows this further — the Veo tier accepts exactly 4, 6, or 8.`,
      ),
    firstKeyframePrompt: z.string().min(1).optional().describe("Prompt for a generated first keyframe image."),
    lastKeyframePrompt: z.string().min(1).optional().describe("Prompt for a generated last keyframe image."),
    referencePrompt: z.string().min(1).optional().describe("Prompt for a generated style/subject reference image."),
    firstImageAssetId: z.string().uuid().optional().describe("UUID of an existing first-frame image asset."),
    lastImageAssetId: z.string().uuid().optional().describe("UUID of an existing last-frame image asset."),
    referenceImageAssetIds: z
      .array(z.string().uuid())
      .max(6)
      .optional()
      .describe("UUIDs of existing reference image assets, at most 6."),
  })
  .strict();

const compositionFields = {
  shots: z.array(shotSchema).min(1).max(12).describe("Ordered shots (scenes) to turn into graph nodes, 1 to 12."),
  model: z.string().optional().describe("Default video model stored on new video nodes."),
};

const editFields = {
  video_project_id: z.string().uuid().describe("Target Video Studio project id (UUID)."),
  base_revision: z.number().int().nonnegative().describe("Graph revision captured before this edit."),
  operations: z
    .array(VIDEO_STUDIO_EDIT_OPERATION_INPUT_SCHEMA)
    .min(1)
    .max(100)
    .describe("Atomic semantic graph operations, 1 to 100, applied together."),
  focus_shot_id: z.string().uuid().optional().describe("UUID of the shot the UI should focus after reconcile."),
};

const actionFields = {
  video_project_id: z.string().uuid().describe("Selected Video Studio project id (UUID)."),
  base_revision: z.number().int().nonnegative().describe("Graph revision captured before confirming this action."),
  client_mutation_id: mutationKeySchema,
};

/** Wire schemas shared by the host MCP and sandbox forwarding registration. */
export const VIDEO_STUDIO_TOOL_INPUT_SCHEMAS = {
  generateShot: {
    prompt: z.string().min(1).describe("Required. Motion prompt describing what happens in the generated shot."),
    shot_id: z
      .string()
      .uuid()
      .optional()
      .describe(
        "Omit for a new shot (a UUID is generated). To add a take to an existing shot, pass the UUID `shot_id` an earlier call returned. To collect a video an earlier call said is still generating, pass the job id that answer named.",
      ),
    model: z.string().optional().describe("Allowlisted video model id."),
    aspect_ratio: z
      .enum(VIDEO_ASPECT_RATIOS as [string, ...string[]])
      .optional()
      .describe(`Aspect ratio. One of: ${VIDEO_ASPECT_RATIOS.join(", ")}.`),
    // The per-model set narrows this further and is enforced at generation, but
    // the agent never saw either bound here — so it guessed, built the shot, and
    // learned the answer a round trip later. Telling it to read the per-model
    // durations was no better: no tool on this server reports them. Both the
    // bounds and the per-model list are derived from the model catalog, so this
    // text cannot drift from what generation actually accepts.
    duration: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        `Clip duration in whole seconds, between ${VIDEO_DURATION_BOUNDS_SECONDS[0]} and ` +
          `${VIDEO_DURATION_BOUNDS_SECONDS[1]}. Each model accepts only some of those — ` +
          `omit this to take the model's own default, or pick a value this model ` +
          `allows: ${describeVideoModelDurations()}.`,
      ),
  },
  inspectProject: {
    video_project_id: z.string().uuid().describe("Selected Video Studio project id (UUID)."),
  },
  previewComposition: compositionFields,
  saveComposition: {
    ...compositionFields,
    ...actionFields,
    confirm_replace_graph: z.literal(true).describe("Explicit confirmation that the saved graph may be replaced."),
  },
  previewEdit: editFields,
  applyEdit: {
    ...editFields,
    client_mutation_id: mutationKeySchema,
    confirm_apply: z.literal(true).describe("Explicit confirmation that the previewed edit may be persisted."),
  },
  runNode: {
    ...actionFields,
    node_id: z.string().uuid().describe("UUID of the eligible image_generation or video_generation node to run."),
    confirm_generation: z.literal(true).describe("Explicit confirmation that generation may spend credits."),
  },
  exportSequence: {
    ...actionFields,
    confirm_export: z.literal(true).describe("Explicit confirmation to queue final sequence export."),
  },
} as const;

/** Tool descriptions shared by the host MCP and sandbox forwarding registration. */
export const VIDEO_STUDIO_TOOL_DESCRIPTIONS = {
  inspectProject:
    "Read the selected Video Studio project's current revision, stable node/edge ids, takes/assets, active jobs, recent terminal job results/errors, and final export. No writes or provider calls. Keywords: video project, storyboard, shots, canvas, takes, job status. Call it first: edits, runs, and exports need its `current_revision` as `base_revision`.",
  previewComposition:
    "Build a new Video Studio graph recipe from an ordered shot list without writing rows or starting generation. Keywords: storyboard, shot list, scenes, plan a video. Next: save_video_studio_composition for an empty project, or preview_video_studio_edit for one that already has nodes.",
  saveComposition:
    "Compatibility initializer for an EMPTY Video Studio project: writes the shot graph to its canvas. Revisioned and idempotent; never replaces a non-empty graph and never starts generation. Keywords: save storyboard, create shots, set up the canvas.",
  previewEdit:
    "Validate and preview atomic semantic Video Studio edits. No graph rows change and no paid generation/export starts. Keywords: change a shot, rewrite a prompt, add or delete a shot, connect nodes, reorder clips, pick a take. Persist the previewed edit with apply_video_studio_edit.",
  applyEdit:
    "Apply a previously reviewed semantic Video Studio edit with revision conflict protection and idempotency. Never starts generation/export. Keywords: save edit, update shot, delete shot, reorder clips, select take. Confirm with the user first when it deletes or rewrites shots they did not ask to change.",
  runNode:
    "Queue one eligible generation node through the existing Video Studio worker. Requires explicit paid-action confirmation, graph revision, and idempotency key. Before running Veo 3.1 or Veo 3.1 Lite, set the node duration to exactly 4, 6, or 8 seconds. Keywords: generate shot, render clip, keyframe image, run node. Each run spends the user's credits: run the nodes the user asked for and the upstream nodes they depend on; ask before running others.",
  exportSequence:
    "Queue the current clip sequence through the existing Video Studio export worker to render the final video. Requires explicit confirmation, graph revision, and idempotency key. Keywords: export, render final video, stitch clips, MP4. The result appears as `final_export` in inspect_video_studio_project.",
} as const satisfies Record<keyof typeof VIDEO_STUDIO_TOOL_NAMES, string>;

export interface CanonicalVideoGenerateExecutor {
  generateShot(input: {
    prompt: string;
    shotId?: string;
    model?: string;
    aspectRatio?: string;
    duration?: number;
  }): Promise<unknown>;
}

export function buildCompositionHintExample(
  fileId: string,
  shotId: string,
  durationSeconds: number,
  source: { versionId: string; sizeBytes: number; aspectRatio?: string },
) {
  const { width, height } = aspectToResolution(source.aspectRatio ?? "9:16");
  const durationInFrames = Math.max(1, Math.round(durationSeconds * 30));
  const itemId = `video-${shotId}`;
  return {
    schema_version: 1 as const,
    composition: {
      tracks: [{ id: "video-track", items: [itemId], hidden: false, muted: false }],
      assets: {
        [fileId]: {
          id: fileId,
          type: "video" as const,
          filename: `take-${shotId}.mp4`,
          size: source.sizeBytes,
          remoteUrl: `/api/files/${fileId}/stream?${new URLSearchParams({ video_version: source.versionId })}`,
          remoteFileKey: null,
          mimeType: "video/mp4",
          durationInSeconds: durationSeconds,
          hasAudioTrack: false,
          width,
          height,
        },
      },
      items: {
        [itemId]: {
          id: itemId,
          type: "video" as const,
          durationInFrames,
          from: 0,
          top: 0,
          left: 0,
          width,
          height,
          opacity: 1,
          isDraggingInTimeline: false,
          borderRadius: 0,
          cropLeft: 0,
          cropTop: 0,
          cropRight: 0,
          cropBottom: 0,
          rotation: 0,
          videoStartFromInSeconds: 0,
          decibelAdjustment: 0,
          playbackRate: 1,
          audioFadeInDurationInSeconds: 0,
          audioFadeOutDurationInSeconds: 0,
          fadeInDurationInSeconds: 0,
          fadeOutDurationInSeconds: 0,
          assetId: fileId,
          keepAspectRatio: true,
          sourceShotId: shotId,
        },
      },
      fps: 30,
      compositionWidth: width,
      compositionHeight: height,
      deletedAssets: [],
    },
  };
}

interface VideoStudioActionRequest {
  videoProjectId: string;
  baseRevision: number;
  clientMutationId: string;
}

export interface VideoStudioToolExecutor {
  inspectProject(input: { videoProjectId: string }): Promise<unknown>;
  previewComposition(input: AgentVideoCompositionInput): Promise<unknown>;
  saveComposition(input: {
    videoProjectId: string;
    baseRevision: number;
    clientMutationId: string;
    shots: AgentVideoCompositionShot[];
    model?: string;
  }): Promise<unknown>;
  previewEdit(input: VideoStudioEditRequest): Promise<unknown>;
  applyEdit(input: VideoStudioEditRequest): Promise<unknown>;
  runNode(input: VideoStudioActionRequest & { nodeId: string }): Promise<unknown>;
  exportSequence(input: VideoStudioActionRequest): Promise<unknown>;
}

/**
 * Host-broker boundary: validate untrusted forwarded input with the exact MCP
 * schemas, normalize snake_case once, then invoke the scoped executor.
 */
export async function parseAndExecuteVideoStudioBrokerAction(
  executor: VideoStudioToolExecutor,
  action: string,
  rawInput: unknown,
): Promise<unknown> {
  switch (action) {
    case VIDEO_STUDIO_TOOL_NAMES.inspectProject: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.inspectProject).strict().parse(rawInput);
      return executor.inspectProject({ videoProjectId: parsed.video_project_id });
    }
    case VIDEO_STUDIO_TOOL_NAMES.previewComposition: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.previewComposition).strict().parse(rawInput);
      return executor.previewComposition({ shots: parsed.shots, model: parsed.model });
    }
    case VIDEO_STUDIO_TOOL_NAMES.saveComposition: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.saveComposition).strict().parse(rawInput);
      return executor.saveComposition({
        videoProjectId: parsed.video_project_id,
        baseRevision: parsed.base_revision,
        clientMutationId: canonicalizeVideoStudioMutationKey(parsed.client_mutation_id),
        shots: parsed.shots,
        model: parsed.model,
      });
    }
    case VIDEO_STUDIO_TOOL_NAMES.previewEdit: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.previewEdit).strict().parse(rawInput);
      return executor.previewEdit(parseVideoStudioEditRequest(parsed));
    }
    case VIDEO_STUDIO_TOOL_NAMES.applyEdit: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.applyEdit).strict().parse(rawInput);
      const { confirm_apply: _confirmed, ...rawRequest } = parsed;
      const request = {
        ...rawRequest,
        client_mutation_id: canonicalizeVideoStudioMutationKey(rawRequest.client_mutation_id),
      };
      return executor.applyEdit(parseVideoStudioEditRequest(request));
    }
    case VIDEO_STUDIO_TOOL_NAMES.runNode: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.runNode).strict().parse(rawInput);
      return executor.runNode({
        videoProjectId: parsed.video_project_id,
        nodeId: parsed.node_id,
        baseRevision: parsed.base_revision,
        clientMutationId: canonicalizeVideoStudioMutationKey(parsed.client_mutation_id),
      });
    }
    case VIDEO_STUDIO_TOOL_NAMES.exportSequence: {
      const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.exportSequence).strict().parse(rawInput);
      return executor.exportSequence({
        videoProjectId: parsed.video_project_id,
        baseRevision: parsed.base_revision,
        clientMutationId: canonicalizeVideoStudioMutationKey(parsed.client_mutation_id),
      });
    }
    default:
      throw new Error(`unknown Video Studio broker action: ${action}`);
  }
}

/** Validate and execute the canonical sandbox broker action at the host boundary. */
export async function parseAndExecuteCanonicalVideoStudioBrokerAction(
  executor: CanonicalVideoGenerateExecutor,
  action: string,
  rawInput: unknown,
): Promise<unknown> {
  if (action !== CANONICAL_VIDEO_GENERATE_TOOL_NAME) {
    throw new Error(`unknown canonical Video Studio broker action: ${action}`);
  }
  const parsed = z.object(VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.generateShot).strict().parse(rawInput);
  return executor.generateShot({
    prompt: parsed.prompt,
    shotId: parsed.shot_id,
    model: parsed.model,
    aspectRatio: parsed.aspect_ratio,
    duration: parsed.duration,
  });
}

/** Register all Video Studio tools against an injected host or forwarding executor. */
export function registerVideoStudioTools(server: McpServer, executor: VideoStudioToolExecutor): void {
  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.inspectProject,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.inspectProject,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.inspectProject,
    async (rawInput) =>
      executeTool(() =>
        parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.inspectProject, rawInput),
      ),
  );

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.previewComposition,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.previewComposition,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.previewComposition,
    async (rawInput) =>
      executeTool(() =>
        parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.previewComposition, rawInput),
      ),
  );

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.saveComposition,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.saveComposition,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.saveComposition,
    async (rawInput) =>
      executeTool(() =>
        parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.saveComposition, rawInput),
      ),
  );

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.previewEdit,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.previewEdit,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.previewEdit,
    async (rawInput) =>
      executeTool(() =>
        parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.previewEdit, rawInput),
      ),
  );

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.applyEdit,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.applyEdit,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.applyEdit,
    async (rawInput) =>
      executeTool(() => parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.applyEdit, rawInput)),
  );

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.runNode,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.runNode,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.runNode,
    async (rawInput) =>
      executeTool(() => parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.runNode, rawInput)),
  );

  server.tool(
    VIDEO_STUDIO_TOOL_NAMES.exportSequence,
    VIDEO_STUDIO_TOOL_DESCRIPTIONS.exportSequence,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.exportSequence,
    async (rawInput) =>
      executeTool(() =>
        parseAndExecuteVideoStudioBrokerAction(executor, VIDEO_STUDIO_TOOL_NAMES.exportSequence, rawInput),
      ),
  );
}

export function registerCanonicalVideoStudioTools(server: McpServer, executor: CanonicalVideoGenerateExecutor): void {
  server.tool(
    CANONICAL_VIDEO_GENERATE_TOOL_NAME,
    CANONICAL_VIDEO_GENERATE_TOOL_DESCRIPTION,
    VIDEO_STUDIO_TOOL_INPUT_SCHEMAS.generateShot,
    async (rawInput) =>
      executeTool(() =>
        parseAndExecuteCanonicalVideoStudioBrokerAction(executor, CANONICAL_VIDEO_GENERATE_TOOL_NAME, rawInput),
      ),
  );
}

export interface VideoStudioGraphUpdatedNotification {
  videoProjectId: string;
  currentRevision: number;
  focusShotId: string | null;
}

export function createDbVideoStudioToolExecutor(input: {
  pool: PgPool;
  taskId: string;
  onGraphUpdated?: (notification: VideoStudioGraphUpdatedNotification) => Promise<void> | void;
}): VideoStudioToolExecutor {
  return {
    inspectProject: async ({ videoProjectId }) => {
      await assertTaskCanAccessProject(input.pool, input.taskId, videoProjectId);
      const { currentRevision, excludedVideoModels, finalExport, graph, activeJobs, recentTerminalJobs } =
        await inspectVideoStudioProjectSnapshot(input.pool, videoProjectId);
      return {
        video_project_id: videoProjectId,
        current_revision: currentRevision,
        excluded_video_models: excludedVideoModels,
        final_export: finalExport,
        nodes: graph.nodes.map((node) => ({
          id: node.id,
          node_type: node.nodeType,
          position: node.position,
          config: node.config,
        })),
        edges: graph.edges.map((edge) => ({
          source_node_id: edge.sourceNodeId,
          source_handle: edge.sourceHandle,
          target_node_id: edge.targetNodeId,
          target_handle: edge.targetHandle,
        })),
        assets: graph.assets.map((asset) => ({ id: asset.id, node_id: asset.nodeId, kind: asset.kind })),
        active_jobs: activeJobs,
        recent_terminal_jobs: recentTerminalJobs,
        note: "Read-only inspection. No generation/export was started.",
      };
    },
    previewComposition: async (compositionInput) => buildPreviewVideoStudioCompositionResponse(compositionInput),
    saveComposition: async (saveInput) => {
      await assertTaskCanAccessProject(input.pool, input.taskId, saveInput.videoProjectId);
      const composition = buildAgentVideoStudioComposition(
        { shots: saveInput.shots, model: saveInput.model },
        deterministicCompositionIdFactory(saveInput.clientMutationId),
      );
      const editRequest: VideoStudioEditRequest = {
        videoProjectId: saveInput.videoProjectId,
        baseRevision: saveInput.baseRevision,
        clientMutationId: saveInput.clientMutationId,
        operations: [
          ...composition.nodes.map((node) => ({
            op: "add_node" as const,
            node: {
              id: node.id,
              nodeType: node.node_type,
              position: node.position,
              config: node.config,
            },
          })),
          ...composition.edges.map((edge) => ({
            op: "connect_nodes" as const,
            sourceNodeId: edge.source_node_id,
            sourceHandle: edge.source_handle,
            targetNodeId: edge.target_node_id,
            targetHandle: edge.target_handle,
          })),
        ],
        focusShotId: composition.generationNodeIds[0],
      };
      const result = await applyVideoStudioEditMutation(input.pool, editRequest, { requireEmptyGraph: true });
      if (!result.idempotent_replay) {
        await notifyGraphUpdated(input.onGraphUpdated, {
          videoProjectId: saveInput.videoProjectId,
          currentRevision: result.current_revision,
          focusShotId: result.focus_shot_id,
        });
      }
      return formatSavedVideoStudioCompositionResponse(saveInput.videoProjectId, composition, result.current_revision);
    },
    previewEdit: async (request) => {
      await assertTaskCanAccessProject(input.pool, input.taskId, request.videoProjectId);
      return previewVideoStudioEditMutation(input.pool, request);
    },
    applyEdit: async (request) => {
      await assertTaskCanAccessProject(input.pool, input.taskId, request.videoProjectId);
      const result = await applyVideoStudioEditMutation(input.pool, request);
      if (!result.idempotent_replay) {
        await notifyGraphUpdated(input.onGraphUpdated, {
          videoProjectId: request.videoProjectId,
          currentRevision: result.current_revision,
          focusShotId: result.focus_shot_id,
        });
      }
      return result;
    },
    runNode: async (request) => {
      await assertTaskCanAccessProject(input.pool, input.taskId, request.videoProjectId);
      return enqueueIdempotentVideoStudioAction(
        input.pool,
        request,
        VIDEO_STUDIO_TOOL_NAMES.runNode,
        async (client) => {
          const queued = await enqueueVideoStudioNodeGeneration(client, {
            videoProjectId: request.videoProjectId,
            nodeId: request.nodeId,
          });
          return {
            video_project_id: request.videoProjectId,
            node_id: request.nodeId,
            job_id: queued.jobId,
            job_type: queued.jobType,
            status: queued.status,
            current_revision: request.baseRevision,
            idempotent_replay: false,
          };
        },
      );
    },
    exportSequence: async (request) => {
      await assertTaskCanAccessProject(input.pool, input.taskId, request.videoProjectId);
      const healed = await healClipSequences(input.pool, request.videoProjectId);
      if (healed.changed) {
        await notifyGraphUpdated(input.onGraphUpdated, {
          videoProjectId: request.videoProjectId,
          currentRevision: healed.currentRevision,
          focusShotId: null,
        });
      }
      return enqueueIdempotentVideoStudioAction(
        input.pool,
        request,
        VIDEO_STUDIO_TOOL_NAMES.exportSequence,
        async (client) => {
          const queued = await enqueueVideoStudioExport(client, {
            videoProjectId: request.videoProjectId,
            graphRevision: request.baseRevision,
          });
          return {
            video_project_id: request.videoProjectId,
            job_id: queued.jobId,
            job_type: queued.jobType,
            status: queued.status,
            current_revision: request.baseRevision,
            idempotent_replay: false,
          };
        },
      );
    },
  };
}

/** How long one canonical generate call waits for its video when the caller sets no shorter bound. */
export const CANONICAL_VIDEO_GENERATE_WAIT_MS = 600_000;
/** Wire code of the answer a generate call gives when its video outlives the wait. */
export const VIDEO_GENERATION_STILL_RUNNING_CODE = "VIDEO_GENERATION_STILL_RUNNING";
/** Wire code for a job the provider may have accepted but whose answer was lost (`ambiguous`, migration 173). */
export const VIDEO_GENERATION_OUTCOME_UNKNOWN_CODE = "VIDEO_GENERATION_OUTCOME_UNKNOWN";

export function createDbCanonicalVideoGenerateExecutor(input: {
  pool: PgPool;
  taskId: string;
  sessionId: string;
  /**
   * Answer by then even if the video is not done. The sandbox broker sets it
   * under Cloudflare's 100 s origin limit; the in-process server waits the full
   * `CANONICAL_VIDEO_GENERATE_WAIT_MS`.
   */
  answerWithinMs?: number;
}): CanonicalVideoGenerateExecutor {
  return {
    generateShot: async ({ prompt, shotId, model, aspectRatio, duration }) => {
      const { projectId } = await loadCanonicalGenerationScope(input.pool, input);
      // A `shot_id` naming this chat's own job collects that job: it is how the
      // still-generating answer below tells the agent to come back for it.
      const collected =
        shotId && RFC_UUID_PATTERN.test(shotId)
          ? await findSessionVideoJob(input.pool, { projectId, sessionId: input.sessionId, jobId: shotId })
          : null;
      const newShotId = shotId ?? crypto.randomUUID();
      const job: SessionVideoJob = collected ?? {
        jobId: (
          await enqueueCanonicalVideoGeneration(input.pool, {
            projectId,
            shotId: newShotId,
            prompt,
            model,
            aspectRatio,
            seconds: duration,
            taskId: input.taskId,
            sessionId: input.sessionId,
          })
        ).jobId,
        shotId: newShotId,
        ...(aspectRatio ? { aspectRatio } : {}),
        ...(duration !== undefined ? { seconds: duration } : {}),
      };
      const deadline = Date.now() + (input.answerWithinMs ?? CANONICAL_VIDEO_GENERATE_WAIT_MS);
      while (Date.now() < deadline) {
        const row = await input.pool.query<{
          status: string;
          error: string | null;
        }>(`SELECT j.status, j.error FROM video_generation_jobs j WHERE j.id = $1`, [job.jobId]);
        const current = row.rows[0];
        if (!current) throw new WorkerError("video generation job disappeared", "VIDEO_JOB_NOT_FOUND", 500);
        if (current.status === "failed" || current.status === "cancelled" || current.status === "expired") {
          const reason = current.error || `Video generation ${current.status}`;
          // A collect names the job, not the shot: say which id retries the shot.
          throw new WorkerError(
            collected ? `${reason}. To retry this shot, call this tool again with shot_id "${job.shotId}".` : reason,
            "VIDEO_GENERATION_FAILED",
            502,
          );
        }
        if (current.status === "ambiguous") {
          throw new WorkerError(
            `The video provider may have accepted this video (job ${job.jobId}), but its answer was lost, so Studio will not retry it. Do not generate it again without asking the user: a repeat may be charged twice.`,
            VIDEO_GENERATION_OUTCOME_UNKNOWN_CODE,
            502,
          );
        }
        if (current.status === "completed") {
          const { receipt } = await loadAcceptedGeneratedMedia(input.pool, { ...input, jobId: job.jobId });
          return {
            delivery: receipt,
            project_id: projectId,
            shot_id: job.shotId,
            file_path: receipt.file_path,
            file_id: receipt.file_id,
            job_id: job.jobId,
            composition_hint: {
              path: "video/composition.json",
              note: COMPOSITION_HINT_NOTE,
              example: buildCompositionHintExample(receipt.file_id, job.shotId, job.seconds ?? 4, {
                versionId: receipt.version_id,
                sizeBytes: receipt.size_bytes,
                aspectRatio: job.aspectRatio,
              }),
            },
          };
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new WorkerError(
        `The video is still generating; nothing failed. To wait for it, call this tool again with shot_id "${job.jobId}" (this job's id): that collects this same video and does not start or charge another generation.`,
        VIDEO_GENERATION_STILL_RUNNING_CODE,
        409,
      );
    },
  };
}

async function enqueueIdempotentVideoStudioAction(
  pool: PgPool,
  request: VideoStudioActionRequest,
  action: string,
  enqueue: (client: import("pg").PoolClient) => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prepared = await prepareVideoGraphMutation(client, {
      videoProjectId: request.videoProjectId,
      baseRevision: request.baseRevision,
      clientMutationId: request.clientMutationId,
      requestPayload: { action, ...request },
    });
    if (prepared.kind === "replay") {
      await client.query("COMMIT");
      return { ...prepared.response, idempotent_replay: true };
    }
    const response = await enqueue(client);
    await recordVideoGraphActionReceipt(client, {
      videoProjectId: request.videoProjectId,
      baseRevision: request.baseRevision,
      clientMutationId: request.clientMutationId,
      requestHash: prepared.requestHash,
      response,
    });
    await client.query("COMMIT");
    return response;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

async function inspectVideoStudioProjectSnapshot(
  pool: PgPool,
  videoProjectId: string,
): Promise<{
  currentRevision: number;
  graph: Awaited<ReturnType<typeof loadVideoStudioGraphSnapshot>>;
  activeJobs: Array<{
    id: string;
    node_id: string | null;
    job_type: string;
    status: string;
    result_asset_id: string | null;
    model: string | null;
    cost_usd: string | number | null;
  }>;
  recentTerminalJobs: Array<{
    id: string;
    node_id: string | null;
    job_type: string;
    status: string;
    result_asset_id: string | null;
    error: string | null;
    model: string | null;
    cost_usd: string | number | null;
  }>;
  excludedVideoModels: string[];
  finalExport: { asset_id: string; quality_report: unknown | null } | null;
}> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const project = await client.query<{
      graph_revision: string | number;
      excluded_video_models: string[];
      final_export_asset_id: string | null;
    }>(`SELECT graph_revision, excluded_video_models, final_export_asset_id FROM video_projects WHERE id = $1`, [
      videoProjectId,
    ]);
    if (!project.rows[0]) throw new NotFoundError("video_project", videoProjectId);
    const finalExport = project.rows[0].final_export_asset_id
      ? await client.query<{ id: string; metadata: unknown }>(
          `SELECT id, metadata FROM video_assets WHERE id = $1 AND video_project_id = $2`,
          [project.rows[0].final_export_asset_id, videoProjectId],
        )
      : null;
    const graph = await loadVideoStudioGraphSnapshot(client, videoProjectId);
    const activeJobs = await client.query<{
      id: string;
      node_id: string | null;
      job_type: string;
      status: string;
      result_asset_id: string | null;
      model: string | null;
      cost_usd: string | number | null;
    }>(
      `SELECT id, node_id, job_type, status, result_asset_id, model, cost_usd
         FROM video_generation_jobs
        WHERE video_project_id = $1 AND status IN ('queued', 'running', 'polling', 'ambiguous')
        ORDER BY created_at ASC`,
      [videoProjectId],
    );
    const recentTerminalJobs = await client.query<{
      id: string;
      node_id: string | null;
      job_type: string;
      status: string;
      result_asset_id: string | null;
      error: string | null;
      model: string | null;
      cost_usd: string | number | null;
    }>(
      `SELECT id, node_id, job_type, status, result_asset_id, error, model, cost_usd
         FROM video_generation_jobs
        WHERE video_project_id = $1 AND status IN ('completed', 'failed', 'cancelled', 'expired')
        ORDER BY updated_at DESC
        LIMIT 20`,
      [videoProjectId],
    );
    await client.query("COMMIT");
    return {
      currentRevision: Number(project.rows[0].graph_revision),
      excludedVideoModels: project.rows[0].excluded_video_models ?? [],
      finalExport: finalExport?.rows[0]
        ? {
            asset_id: finalExport.rows[0].id,
            quality_report: parseJsonObject(finalExport.rows[0].metadata).quality_report ?? null,
          }
        : null,
      graph,
      activeJobs: activeJobs.rows,
      recentTerminalJobs: recentTerminalJobs.rows,
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

function deterministicCompositionIdFactory(clientMutationId: string): () => string {
  let index = 0;
  return () => {
    const bytes = createHash("sha256").update(`video-studio-composition:${clientMutationId}:${index++}`).digest();
    bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
    bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
    const hex = bytes.subarray(0, 16).toString("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
}

async function notifyGraphUpdated(
  callback: ((notification: VideoStudioGraphUpdatedNotification) => Promise<void> | void) | undefined,
  notification: VideoStudioGraphUpdatedNotification,
): Promise<void> {
  if (!callback) return;
  try {
    await callback(notification);
  } catch (error) {
    // Mutation is already committed. Live sync is a reconcile hint and must
    // fail open so retrying the tool cannot misrepresent a successful write.
    console.error("Video Studio graph-updated callback failed", error);
  }
}

function jsonText(value: unknown): ToolTextResult {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

async function executeTool(run: () => Promise<unknown>): Promise<ToolTextResult> {
  try {
    return jsonText(await run());
  } catch (error) {
    return { ...jsonText(errorPayload(error)), isError: true };
  }
}

function errorPayload(error: unknown): Record<string, unknown> {
  if (error instanceof WorkerError) return error.toJSON();
  return { error: error instanceof Error ? error.message : String(error) };
}

export function buildPreviewVideoStudioCompositionResponse(
  input: AgentVideoCompositionInput,
  idFactory?: () => string,
): {
  composition: AgentVideoComposition;
  summary: ReturnType<typeof mcpSummary>;
  next_actions: string[];
} {
  const composition = buildAgentVideoStudioComposition(input, idFactory);
  return {
    composition,
    summary: mcpSummary(composition),
    next_actions: [
      "Review the node/edge plan and model compatibility notes.",
      "Initialize an empty project with save_video_studio_composition, or translate the plan into preview_video_studio_edit operations for an existing project.",
      "Generation remains an explicit manual Video Studio action and is never started by these graph tools.",
    ],
  };
}

export function formatSavedVideoStudioCompositionResponse(
  videoProjectId: string,
  composition: AgentVideoComposition,
  currentRevision?: number,
): {
  video_project_id: string;
  current_revision: number | null;
  focus_shot_id: string | null;
  summary: ReturnType<typeof mcpSummary>;
  node_count: number;
  edge_count: number;
  generation_node_ids: string[];
  clip_sequence_node_id: string;
  note: string;
} {
  return {
    video_project_id: videoProjectId,
    current_revision: currentRevision ?? null,
    focus_shot_id: composition.generationNodeIds[0] ?? null,
    summary: mcpSummary(composition),
    node_count: composition.nodes.length,
    edge_count: composition.edges.length,
    generation_node_ids: composition.generationNodeIds,
    clip_sequence_node_id: composition.clipSequenceNodeId,
    note: "Graph saved only. This does not start generation or spend video credits; generate each video node intentionally from Video Studio.",
  };
}

function mcpSummary(composition: AgentVideoComposition): {
  shot_count: number;
  node_count: number;
  edge_count: number;
  keyframe_count: number;
  reference_count: number;
  model_compatibility_notes: string[];
} {
  return {
    shot_count: composition.summary.shotCount,
    node_count: composition.summary.nodeCount,
    edge_count: composition.summary.edgeCount,
    keyframe_count: composition.summary.keyframeCount,
    reference_count: composition.summary.referenceCount,
    model_compatibility_notes: composition.summary.compatibilityNotes,
  };
}

export async function assertTaskCanAccessProject(pool: PgPool, taskId: string, videoProjectId: string): Promise<void> {
  // These graph tools serve only chats outside a project (`main` and the sandbox broker offer a
  // project chat the canonical generate tool alone), where every sender but a platform admin pays
  // with the chat's team (`turn_payer_team_id`); an admin opens a Video Studio canvas only in the
  // team they pay with. In a project chat the paying team depends on who sent the turn — a
  // Marketplace talent's chat in a client's project is filed under the talent's team (migration
  // 382's trigger) while a client writing in it pays with theirs — and a tool call cannot see the
  // sender, so it is refused rather than judged on the wrong team.
  const task = await pool.query<{ team_id: string | null; created_by: string | null; project_id: string | null }>(
    `SELECT team_id, created_by, project_id FROM tasks WHERE id = $1`,
    [taskId],
  );
  const taskTeamId = task.rows[0]?.team_id;
  if (!taskTeamId) throw new WorkerError("task scope was not found or has no team", "VIDEO_STUDIO_SCOPE_DENIED", 403);
  if (task.rows[0]?.project_id) {
    throw new WorkerError("video graph tools are not available in a project chat", "VIDEO_STUDIO_SCOPE_DENIED", 403);
  }

  const project = await pool.query<{ team_id: string }>(`SELECT team_id FROM video_projects WHERE id = $1`, [
    videoProjectId,
  ]);
  const projectTeamId = project.rows[0]?.team_id;
  if (!projectTeamId) throw new WorkerError("video project not found", "VIDEO_STUDIO_NOT_FOUND", 404);
  if (projectTeamId !== taskTeamId) {
    throw new WorkerError("video project is outside this task's team scope", "VIDEO_STUDIO_SCOPE_DENIED", 403);
  }
  // The chat works for its creator: only a video project its creator may open
  // (selected before their group changed or not) is in scope.
  if (!(await canUserOpenVideoProject(pool, videoProjectId, task.rows[0]?.created_by ?? null))) {
    throw new WorkerError("video project is outside this task's team scope", "VIDEO_STUDIO_SCOPE_DENIED", 403);
  }

  const selectedInTask = await pool.query(
    `SELECT 1
       FROM agent_sessions s
       JOIN agent_messages m ON m.session_id = s.id
      WHERE s.task_id = $1
        AND m.role = 'user'
        AND m.content->'videoContext'->>'videoProjectId' = $2
      LIMIT 1`,
    [taskId, videoProjectId],
  );
  if (selectedInTask.rows.length === 0) {
    throw new WorkerError(
      "video project is not selected in this task's agent session scope",
      "VIDEO_STUDIO_SCOPE_DENIED",
      403,
    );
  }
}

function loadDbContext(): {
  pool: PgPool;
  taskId: string;
  onGraphUpdated?: (notification: VideoStudioGraphUpdatedNotification) => Promise<void>;
} {
  const databaseUrl = process.env.DATABASE_URL;
  const taskId = process.env.SOMIC_TASK_ID;
  if (!databaseUrl) throw new Error("DATABASE_URL is required for Video Studio graph tools");
  if (!taskId) throw new Error("SOMIC_TASK_ID is required for Video Studio graph tools");
  const redisUrl = process.env.REDIS_URL;
  // Explicit small max: this pool belongs to a single stdio subprocess spawned
  // per agent turn (Video Studio is eager on every Claude-provider turn), so
  // createPool's shared-pool DEFAULT_POOL_MAX floor of 20 would let it claim
  // up to 20 connections per turn — see issue #2206.
  if (!redisUrl) return { pool: createPool(databaseUrl, { max: MCP_SUBPROCESS_POOL_MAX }), taskId };
  const redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
  return {
    pool: createPool(databaseUrl, { max: MCP_SUBPROCESS_POOL_MAX }),
    taskId,
    onGraphUpdated: (notification) =>
      publishProjectEvent(redis, notification.videoProjectId, {
        type: "video_graph_updated",
        payload: {
          video_project_id: notification.videoProjectId,
          current_revision: notification.currentRevision,
          focus_shot_id: notification.focusShotId,
        },
      }),
  };
}

async function main(): Promise<void> {
  const server = createStudioMcpServer({ name: "awesomic-video-studio", version: "2.0.0" });
  const context = loadDbContext();
  const task = await context.pool.query<{ project_id: string | null }>(`SELECT project_id FROM tasks WHERE id = $1`, [
    context.taskId,
  ]);
  if (task.rows[0]?.project_id) {
    const sessionId = process.env.SOMIC_SESSION_ID;
    const workspaceCwd = process.env.SOMIC_TASK_CWD;
    if (!sessionId || !workspaceCwd) throw new Error("Video generation requires trusted session and cwd context");
    const executor = createDbCanonicalVideoGenerateExecutor({ ...context, sessionId });
    registerCanonicalVideoStudioTools(server, {
      generateShot: async (request) => {
        await assertHostGenerationWorkspace(context.pool, { ...context, sessionId, workspaceCwd });
        const result = await executor.generateShot(request);
        const receipt = parseGeneratedMediaReceipt((result as Record<string, unknown>).delivery);
        try {
          await installHostGeneratedMedia(context.pool, { ...context, sessionId, workspaceCwd, receipt });
        } catch (error) {
          throw new GeneratedMediaDeliveryError(receipt, error);
        }
        return result;
      },
    });
  } else registerVideoStudioTools(server, createDbVideoStudioToolExecutor(context));
  await server.connect(new StdioServerTransport());
  console.error("MCP Video Studio server started on stdio");
}

if (import.meta.main) {
  main().catch((error: unknown) => {
    console.error("Failed to start MCP Video Studio server:", error);
    process.exit(1);
  });
}
