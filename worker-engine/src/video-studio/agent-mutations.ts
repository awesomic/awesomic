import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod/v4";
import type { PgPool } from "../db/pool.ts";
import { NotFoundError, ValidationError, WorkerError } from "../shared/index.ts";
import { supportsVideoInputMode } from "../tools/imagegen/video-model-capabilities.ts";

export const VIDEO_GRAPH_CONFLICT_CODE = "VIDEO_GRAPH_CONFLICT" as const;
export const VIDEO_GRAPH_IDEMPOTENCY_CONFLICT_CODE = "VIDEO_GRAPH_IDEMPOTENCY_CONFLICT" as const;

export const VIDEO_STUDIO_EDIT_OPERATION_NAMES = [
  "add_node",
  "update_node",
  "delete_node",
  "connect_nodes",
  "disconnect_nodes",
  "connect_reference",
  "reorder_sequence",
  "select_take",
] as const;

const VIDEO_NODE_TYPES = [
  "text_input",
  "image_input",
  "image_generation",
  "video_generation",
  "clip_sequence",
] as const;

export type VideoStudioNodeType = (typeof VIDEO_NODE_TYPES)[number];

export interface VideoStudioGraphNode {
  id: string;
  nodeType: VideoStudioNodeType;
  position: Record<string, unknown>;
  config: Record<string, unknown>;
}

export interface VideoStudioGraphEdge {
  sourceNodeId: string;
  sourceHandle: string;
  targetNodeId: string;
  targetHandle: string;
}

export interface VideoStudioGraphAsset {
  id: string;
  nodeId: string | null;
  kind: string;
}

export interface VideoStudioGraphSnapshot {
  nodes: VideoStudioGraphNode[];
  edges: VideoStudioGraphEdge[];
  assets: VideoStudioGraphAsset[];
}

export type VideoStudioEditOperation =
  | { op: "add_node"; node: VideoStudioGraphNode }
  | {
      op: "update_node";
      nodeId: string;
      patch: { position?: Record<string, unknown>; config?: Record<string, unknown> };
    }
  | { op: "delete_node"; nodeId: string }
  | {
      op: "connect_nodes";
      sourceNodeId: string;
      sourceHandle: string;
      targetNodeId: string;
      targetHandle: string;
    }
  | {
      op: "disconnect_nodes";
      sourceNodeId: string;
      sourceHandle: string;
      targetNodeId: string;
      targetHandle: string;
    }
  | { op: "connect_reference"; sourceNodeId: string; targetShotId: string }
  | { op: "reorder_sequence"; sequenceNodeId: string; assetIds: string[] }
  | { op: "select_take"; sequenceNodeId: string; shotId: string; assetId: string };

export interface VideoStudioEditRequest {
  videoProjectId: string;
  baseRevision: number;
  clientMutationId?: string;
  operations: VideoStudioEditOperation[];
  focusShotId?: string;
}

export interface VideoStudioEditResult {
  video_project_id: string;
  base_revision: number;
  current_revision: number;
  applied_operation_count: number;
  node_count: number;
  edge_count: number;
  focus_shot_id: string | null;
  idempotent_replay: boolean;
}

export interface VideoStudioEditPreview {
  video_project_id: string;
  current_revision: number;
  operation_count: number;
  before: { node_count: number; edge_count: number };
  after: { node_count: number; edge_count: number };
  focus_shot_id: string | null;
  note: string;
}

const uuidSchema = z.string().uuid();
const jsonObjectSchema = z.record(z.string(), z.unknown());
const positionSchema = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();
const nodeSchema = z
  .object({
    id: uuidSchema,
    node_type: z.enum(VIDEO_NODE_TYPES),
    position: positionSchema,
    config: jsonObjectSchema.default({}),
  })
  .strict();

const operationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("add_node"), node: nodeSchema }).strict(),
  z
    .object({
      op: z.literal("update_node"),
      node_id: uuidSchema,
      patch: z
        .object({
          position: positionSchema.optional(),
          config: jsonObjectSchema.optional(),
        })
        .strict()
        .refine((patch) => patch.position !== undefined || patch.config !== undefined, "patch must not be empty"),
    })
    .strict(),
  z.object({ op: z.literal("delete_node"), node_id: uuidSchema }).strict(),
  z
    .object({
      op: z.literal("connect_nodes"),
      source_node_id: uuidSchema,
      source_handle: z.string().trim().min(1).max(64),
      target_node_id: uuidSchema,
      target_handle: z.string().trim().min(1).max(64),
    })
    .strict(),
  z
    .object({
      op: z.literal("disconnect_nodes"),
      source_node_id: uuidSchema,
      source_handle: z.string().trim().min(1).max(64),
      target_node_id: uuidSchema,
      target_handle: z.string().trim().min(1).max(64),
    })
    .strict(),
  z
    .object({
      op: z.literal("connect_reference"),
      source_node_id: uuidSchema,
      target_shot_id: uuidSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal("reorder_sequence"),
      sequence_node_id: uuidSchema,
      asset_ids: z.array(uuidSchema).max(100),
    })
    .strict(),
  z
    .object({
      op: z.literal("select_take"),
      sequence_node_id: uuidSchema,
      shot_id: uuidSchema,
      asset_id: uuidSchema,
    })
    .strict(),
]);

export const VIDEO_STUDIO_EDIT_OPERATION_INPUT_SCHEMA = operationSchema;

const editRequestSchema = z
  .object({
    video_project_id: uuidSchema,
    base_revision: z.number().int().nonnegative(),
    client_mutation_id: uuidSchema.optional(),
    operations: z.array(operationSchema).min(1).max(100),
    focus_shot_id: uuidSchema.optional(),
  })
  .strict();

export class VideoGraphConflictError extends WorkerError {
  readonly currentRevision: number;

  constructor(currentRevision: number) {
    super(
      `Video Studio graph changed since revision ${currentRevision}; inspect the latest graph before retrying`,
      VIDEO_GRAPH_CONFLICT_CODE,
      409,
    );
    this.name = "VideoGraphConflictError";
    this.currentRevision = currentRevision;
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), current_revision: this.currentRevision };
  }
}

export class VideoGraphIdempotencyConflictError extends WorkerError {
  constructor() {
    super(
      "client_mutation_id was already used for a different Video Studio edit",
      VIDEO_GRAPH_IDEMPOTENCY_CONFLICT_CODE,
      409,
    );
    this.name = "VideoGraphIdempotencyConflictError";
  }
}

export function parseVideoStudioEditRequest(raw: unknown): VideoStudioEditRequest {
  const parsed = editRequestSchema.parse(raw);
  return {
    videoProjectId: parsed.video_project_id,
    baseRevision: parsed.base_revision,
    ...(parsed.client_mutation_id ? { clientMutationId: parsed.client_mutation_id } : {}),
    operations: parsed.operations.map(toEditOperation),
    ...(parsed.focus_shot_id ? { focusShotId: parsed.focus_shot_id } : {}),
  };
}

function toEditOperation(operation: z.infer<typeof operationSchema>): VideoStudioEditOperation {
  switch (operation.op) {
    case "add_node":
      return {
        op: operation.op,
        node: {
          id: operation.node.id,
          nodeType: operation.node.node_type,
          position: operation.node.position,
          config: operation.node.config,
        },
      };
    case "update_node":
      return { op: operation.op, nodeId: operation.node_id, patch: operation.patch };
    case "delete_node":
      return { op: operation.op, nodeId: operation.node_id };
    case "connect_nodes":
      return {
        op: operation.op,
        sourceNodeId: operation.source_node_id,
        sourceHandle: operation.source_handle,
        targetNodeId: operation.target_node_id,
        targetHandle: operation.target_handle,
      };
    case "disconnect_nodes":
      return {
        op: operation.op,
        sourceNodeId: operation.source_node_id,
        sourceHandle: operation.source_handle,
        targetNodeId: operation.target_node_id,
        targetHandle: operation.target_handle,
      };
    case "connect_reference":
      return { op: operation.op, sourceNodeId: operation.source_node_id, targetShotId: operation.target_shot_id };
    case "reorder_sequence":
      return { op: operation.op, sequenceNodeId: operation.sequence_node_id, assetIds: operation.asset_ids };
    case "select_take":
      return {
        op: operation.op,
        sequenceNodeId: operation.sequence_node_id,
        shotId: operation.shot_id,
        assetId: operation.asset_id,
      };
  }
}

export function applyVideoStudioOperationsToGraph(
  snapshot: VideoStudioGraphSnapshot,
  operations: readonly VideoStudioEditOperation[],
): VideoStudioGraphSnapshot {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, cloneNode(node)]));
  let edges = snapshot.edges.map((edge) => ({ ...edge }));
  const assets = snapshot.assets.map((asset) => ({ ...asset }));
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));

  for (const operation of operations) {
    switch (operation.op) {
      case "add_node": {
        if (nodes.has(operation.node.id)) throw new ValidationError(`node already exists: ${operation.node.id}`);
        nodes.set(operation.node.id, cloneNode(operation.node));
        break;
      }
      case "update_node": {
        const node = requireNode(nodes, operation.nodeId);
        if (
          node.nodeType === "clip_sequence" &&
          operation.patch.config &&
          ("clipAssetIds" in operation.patch.config ||
            "clip_asset_ids" in operation.patch.config ||
            "clipsCurated" in operation.patch.config)
        ) {
          throw new ValidationError("use reorder_sequence or select_take to change clip_sequence membership");
        }
        const configPatch = operation.patch.config
          ? normalizeVideoStudioNodeConfig(node.nodeType, operation.patch.config)
          : null;
        nodes.set(
          operation.nodeId,
          cloneNode({
            ...node,
            position: operation.patch.position ? { ...operation.patch.position } : node.position,
            config: configPatch ? { ...node.config, ...configPatch } : node.config,
          }),
        );
        break;
      }
      case "delete_node": {
        const deleted = requireNode(nodes, operation.nodeId);
        if (deleted.nodeType === "video_generation") {
          const deletedTakeIds = new Set(
            assets
              .filter((asset) => asset.kind === "generated_clip" && asset.nodeId === deleted.id)
              .map((asset) => asset.id),
          );
          if (deletedTakeIds.size > 0) {
            for (const sequence of nodes.values()) {
              if (sequence.nodeType !== "clip_sequence") continue;
              const next = clipAssetIds(sequence.config).filter((assetId) => !deletedTakeIds.has(assetId));
              nodes.set(sequence.id, {
                ...sequence,
                config: { ...sequence.config, clipAssetIds: next, clipsCurated: true },
              });
            }
          }
        }
        nodes.delete(operation.nodeId);
        edges = edges.filter(
          (edge) => edge.sourceNodeId !== operation.nodeId && edge.targetNodeId !== operation.nodeId,
        );
        break;
      }
      case "connect_nodes": {
        requireNode(nodes, operation.sourceNodeId);
        const target = requireNode(nodes, operation.targetNodeId);
        if (isSingletonTargetHandle(target.nodeType, operation.targetHandle)) {
          edges = edges.filter(
            (edge) => edge.targetNodeId !== operation.targetNodeId || edge.targetHandle !== operation.targetHandle,
          );
        }
        edges.push({
          sourceNodeId: operation.sourceNodeId,
          sourceHandle: operation.sourceHandle,
          targetNodeId: operation.targetNodeId,
          targetHandle: operation.targetHandle,
        });
        break;
      }
      case "disconnect_nodes": {
        requireNode(nodes, operation.sourceNodeId);
        requireNode(nodes, operation.targetNodeId);
        const beforeCount = edges.length;
        edges = edges.filter(
          (edge) =>
            edge.sourceNodeId !== operation.sourceNodeId ||
            edge.sourceHandle !== operation.sourceHandle ||
            edge.targetNodeId !== operation.targetNodeId ||
            edge.targetHandle !== operation.targetHandle,
        );
        if (edges.length === beforeCount) throw new ValidationError("video graph edge not found for disconnect_nodes");
        break;
      }
      case "connect_reference": {
        const source = requireNode(nodes, operation.sourceNodeId);
        const target = requireNode(nodes, operation.targetShotId);
        if (source.nodeType !== "image_input" && source.nodeType !== "image_generation") {
          throw new ValidationError("connect_reference source must be an image node");
        }
        if (target.nodeType !== "video_generation") {
          throw new ValidationError("connect_reference target must be a video_generation shot");
        }
        edges.push({
          sourceNodeId: source.id,
          sourceHandle: "out",
          targetNodeId: target.id,
          targetHandle: "reference",
        });
        break;
      }
      case "reorder_sequence": {
        const sequence = requireNodeType(nodes, operation.sequenceNodeId, "clip_sequence");
        if (new Set(operation.assetIds).size !== operation.assetIds.length) {
          throw new ValidationError("reorder_sequence asset_ids must not contain duplicates");
        }
        for (const assetId of operation.assetIds) requireGeneratedClip(assetsById, assetId);
        assertOneTakePerVideoNode(operation.assetIds, assets);
        nodes.set(sequence.id, {
          ...sequence,
          config: { ...sequence.config, clipAssetIds: [...operation.assetIds], clipsCurated: true },
        });
        break;
      }
      case "select_take": {
        const sequence = requireNodeType(nodes, operation.sequenceNodeId, "clip_sequence");
        requireNodeType(nodes, operation.shotId, "video_generation");
        const take = requireGeneratedClip(assetsById, operation.assetId);
        if (take.nodeId !== operation.shotId) {
          throw new ValidationError("select_take asset must be a generated clip produced by the selected shot");
        }
        const current = clipAssetIds(sequence.config);
        const next: string[] = [];
        let inserted = false;
        for (const assetId of current) {
          const asset = assetsById.get(assetId);
          if (asset?.nodeId === operation.shotId) {
            if (!inserted) next.push(operation.assetId);
            inserted = true;
          } else {
            next.push(assetId);
          }
        }
        if (!inserted) next.push(operation.assetId);
        nodes.set(sequence.id, {
          ...sequence,
          config: { ...sequence.config, clipAssetIds: next, clipsCurated: true },
        });
        break;
      }
    }
  }

  const result = { nodes: [...nodes.values()], edges: dedupeEdges(edges), assets };
  validateGraph(result);
  return result;
}

function cloneNode(node: VideoStudioGraphNode): VideoStudioGraphNode {
  return {
    ...node,
    position: { ...node.position },
    config: normalizeVideoStudioNodeConfig(node.nodeType, node.config),
  };
}

const VIDEO_STUDIO_PROMPT_CONFIG_KEYS: Readonly<Record<VideoStudioNodeType, readonly string[]>> = {
  text_input: ["prompt", "text"],
  image_input: [],
  image_generation: ["prompt", "text", "description"],
  video_generation: ["prompt", "direction", "text"],
  clip_sequence: [],
};

/** Read canonical or agent-authored prompt aliases without silently accepting non-string values. */
export function readVideoStudioPromptConfig(
  nodeType: VideoStudioNodeType,
  config: Record<string, unknown>,
): string | null {
  for (const key of VIDEO_STUDIO_PROMPT_CONFIG_KEYS[nodeType]) {
    const value = config[key];
    if (value === undefined) continue;
    if (typeof value !== "string") throw new ValidationError(`${nodeType} config.${key} must be a string`);
    const trimmed = value.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

/** Canonicalize MCP-authored config to the same keys consumed by the Studio UI and generation worker. */
export function normalizeVideoStudioNodeConfig(
  nodeType: VideoStudioNodeType,
  config: Record<string, unknown>,
): Record<string, unknown> {
  const normalized = { ...config };
  const prompt = readVideoStudioPromptConfig(nodeType, config);
  for (const alias of VIDEO_STUDIO_PROMPT_CONFIG_KEYS[nodeType]) {
    if (alias !== "prompt") delete normalized[alias];
  }
  if (prompt) normalized.prompt = prompt;
  else if ("prompt" in normalized) delete normalized.prompt;

  if (nodeType === "image_input") {
    const legacyAssetId = normalized.asset_id;
    if (normalized.assetId === undefined && typeof legacyAssetId === "string") normalized.assetId = legacyAssetId;
    delete normalized.asset_id;
  }
  return normalized;
}

function requireNode(nodes: Map<string, VideoStudioGraphNode>, id: string): VideoStudioGraphNode {
  const node = nodes.get(id);
  if (!node) throw new ValidationError(`video graph node not found: ${id}`);
  return node;
}

function requireNodeType(
  nodes: Map<string, VideoStudioGraphNode>,
  id: string,
  nodeType: VideoStudioNodeType,
): VideoStudioGraphNode {
  const node = requireNode(nodes, id);
  if (node.nodeType !== nodeType) throw new ValidationError(`${id} must be a ${nodeType} node`);
  return node;
}

function requireGeneratedClip(assets: Map<string, VideoStudioGraphAsset>, id: string): VideoStudioGraphAsset {
  const asset = assets.get(id);
  if (!asset || asset.kind !== "generated_clip") {
    throw new ValidationError(`${id} is not a generated clip in this video project`);
  }
  return asset;
}

export function assertOneTakePerVideoNode(assetIds: readonly string[], assets: readonly VideoStudioGraphAsset[]): void {
  const assetsById = new Map(assets.map((asset) => [asset.id, asset]));
  const producingNodeIds = new Set<string>();
  for (const assetId of assetIds) {
    const nodeId = assetsById.get(assetId)?.nodeId;
    // Legacy/imported clips may not have a producing graph node. They cannot
    // be proven to be alternate takes of the same scene, so only enforce the
    // invariant for assets with an explicit producer.
    if (!nodeId) continue;
    if (producingNodeIds.has(nodeId)) {
      throw new ValidationError("clip_sequence must contain at most one take per video shot");
    }
    producingNodeIds.add(nodeId);
  }
}

function clipAssetIds(config: Record<string, unknown>): string[] {
  const raw = config.clipAssetIds ?? config.clip_asset_ids;
  return Array.isArray(raw) ? raw.filter((value): value is string => typeof value === "string") : [];
}

function edgeKey(edge: VideoStudioGraphEdge): string {
  return `${edge.sourceNodeId}\0${edge.sourceHandle}\0${edge.targetNodeId}\0${edge.targetHandle}`;
}

function dedupeEdges(edges: readonly VideoStudioGraphEdge[]): VideoStudioGraphEdge[] {
  const seen = new Set<string>();
  return edges.filter((edge) => {
    const key = edgeKey(edge);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

type PortKind = "text" | "image" | "clip";
export const VIDEO_STUDIO_NODE_OUTPUT: Readonly<Record<VideoStudioNodeType, PortKind | null>> = {
  text_input: "text",
  image_input: "image",
  image_generation: "image",
  video_generation: "clip",
  clip_sequence: null,
};
const NODE_ACCEPTS: Record<VideoStudioNodeType, readonly PortKind[]> = {
  text_input: [],
  image_input: [],
  image_generation: ["text", "image"],
  video_generation: ["text", "image"],
  clip_sequence: ["clip"],
};
export const VIDEO_STUDIO_TARGET_HANDLE_PORT: Readonly<
  Record<VideoStudioNodeType, Readonly<Record<string, PortKind>>>
> = {
  text_input: {},
  image_input: {},
  image_generation: { prompt: "text", reference: "image" },
  video_generation: {
    prompt: "text",
    first_frame: "image",
    last_frame: "image",
    reference: "image",
    image: "image",
  },
  clip_sequence: { clip: "clip" },
};

export const VIDEO_STUDIO_MULTI_INPUT_TARGET_HANDLES: ReadonlySet<string> = new Set(["reference", "clip"]);

function isSingletonTargetHandle(nodeType: VideoStudioNodeType, handle: string): boolean {
  return (
    VIDEO_STUDIO_TARGET_HANDLE_PORT[nodeType][handle] !== undefined &&
    !VIDEO_STUDIO_MULTI_INPUT_TARGET_HANDLES.has(handle)
  );
}

/**
 * Handle -> capability-input mode for `video_generation` targets. Mirrors the
 * run-time gate in `job-actions.ts` (applyUpstreamImageAsset +
 * assertResolvedVideoInputSupported): the generic `image` handle and `first_frame`
 * both feed first-frame input, `last_frame` feeds last-frame, `reference` feeds
 * references. `prompt` carries text, not an image, so it has no entry.
 */
const VIDEO_INPUT_HANDLE_MODE: Readonly<Record<string, "firstFrame" | "lastFrame" | "references">> = {
  image: "firstFrame",
  first_frame: "firstFrame",
  last_frame: "lastFrame",
  reference: "references",
};

/**
 * Reject wiring an image/keyframe/reference into a video shot whose selected model
 * cannot accept it — at edit time, instead of only when the agent later pays to run
 * the node (job-actions is still the final gate for the resolved default).
 *
 * Empty model = "use the project default", whose real capabilities resolve only at
 * run time (deps.videoGenModel). Blocking here with the conservative fallback would
 * reject graphs a default like Veo legitimately supports, so the empty-model case is
 * deferred to the run-time gate.
 */
function assertVideoInputHandleSupported(target: VideoStudioGraphNode, targetHandle: string): void {
  if (target.nodeType !== "video_generation") return;
  const mode = VIDEO_INPUT_HANDLE_MODE[targetHandle];
  if (!mode) return;
  const rawModel = target.config.model;
  const model = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!model) return;
  const support = supportsVideoInputMode(model, {
    firstFrame: mode === "firstFrame",
    lastFrame: mode === "lastFrame",
    references: mode === "references",
  });
  if (!support.ok) throw new ValidationError(support.reason);
}

function validateGraph(snapshot: VideoStudioGraphSnapshot): void {
  const nodes = new Map(snapshot.nodes.map((node) => [node.id, node]));
  if (nodes.size !== snapshot.nodes.length) throw new ValidationError("video graph contains duplicate node ids");
  if (snapshot.nodes.filter((node) => node.nodeType === "clip_sequence").length > 1) {
    throw new ValidationError("a video project may have at most one clip_sequence node");
  }

  for (const edge of snapshot.edges) {
    const source = requireNode(nodes, edge.sourceNodeId);
    const target = requireNode(nodes, edge.targetNodeId);
    if (source.id === target.id) throw new ValidationError("video graph edge cannot connect a node to itself");
    const output = VIDEO_STUDIO_NODE_OUTPUT[source.nodeType];
    if (!output || !NODE_ACCEPTS[target.nodeType].includes(output)) {
      throw new ValidationError(`incompatible video graph edge: ${source.nodeType} -> ${target.nodeType}`);
    }
    if (edge.sourceHandle !== "out" || VIDEO_STUDIO_TARGET_HANDLE_PORT[target.nodeType][edge.targetHandle] !== output) {
      throw new ValidationError(
        `incompatible Video Studio handles: ${edge.sourceHandle} -> ${target.nodeType}.${edge.targetHandle}`,
      );
    }
    assertVideoInputHandleSupported(target, edge.targetHandle);
  }
  const singletonInputs = new Set<string>();
  for (const edge of snapshot.edges) {
    const target = requireNode(nodes, edge.targetNodeId);
    if (!isSingletonTargetHandle(target.nodeType, edge.targetHandle)) continue;
    const key = `${edge.targetNodeId}\0${edge.targetHandle}`;
    if (singletonInputs.has(key)) {
      throw new ValidationError(`video graph has multiple incoming edges for ${target.nodeType}.${edge.targetHandle}`);
    }
    singletonInputs.add(key);
  }

  const assets = new Map(snapshot.assets.map((asset) => [asset.id, asset]));
  for (const node of snapshot.nodes.filter((candidate) => candidate.nodeType === "image_input")) {
    const assetId = node.config.assetId ?? node.config.asset_id;
    if (assetId === undefined) continue;
    if (typeof assetId !== "string") throw new ValidationError("image_input config.assetId must be a UUID string");
    const asset = assets.get(assetId);
    if (!asset || (asset.kind !== "uploaded_image" && asset.kind !== "generated_image")) {
      throw new ValidationError(`image_input references ${assetId}, which is not an image asset in this project`);
    }
  }
  for (const sequence of snapshot.nodes.filter((node) => node.nodeType === "clip_sequence")) {
    const sequenceAssetIds = clipAssetIds(sequence.config);
    if (new Set(sequenceAssetIds).size !== sequenceAssetIds.length) {
      throw new ValidationError("clip_sequence clipAssetIds must not contain duplicates");
    }
    for (const assetId of sequenceAssetIds) requireGeneratedClip(assets, assetId);
    assertOneTakePerVideoNode(sequenceAssetIds, snapshot.assets);
  }
  assertAcyclic(nodes.keys(), snapshot.edges);
}

function assertAcyclic(nodeIds: Iterable<string>, edges: readonly VideoStudioGraphEdge[]): void {
  const adjacency = new Map<string, string[]>();
  for (const id of nodeIds) adjacency.set(id, []);
  for (const edge of edges) adjacency.get(edge.sourceNodeId)?.push(edge.targetNodeId);
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (id: string): boolean => {
    state.set(id, 1);
    for (const next of adjacency.get(id) ?? []) {
      const nextState = state.get(next) ?? 0;
      if (nextState === 1 || (nextState === 0 && visit(next))) return true;
    }
    state.set(id, 2);
    return false;
  };
  for (const id of adjacency.keys()) {
    if ((state.get(id) ?? 0) === 0 && visit(id)) throw new ValidationError("video graph contains a cycle");
  }
}

interface MutationReceiptRow {
  request_hash: string;
  result_revision: string | number;
  response: unknown;
}

export type PreparedVideoGraphMutation =
  | { kind: "ready"; requestHash: string; currentRevision: number }
  | { kind: "replay"; response: Record<string, unknown>; currentRevision: number };

export async function prepareVideoGraphMutation(
  client: PoolClient,
  input: {
    videoProjectId: string;
    baseRevision: number;
    clientMutationId: string;
    requestPayload: unknown;
  },
): Promise<PreparedVideoGraphMutation> {
  const project = await client.query<{ graph_revision: string | number }>(
    `SELECT graph_revision FROM video_projects WHERE id = $1 FOR UPDATE`,
    [input.videoProjectId],
  );
  if (!project.rows[0]) throw new NotFoundError("video_project", input.videoProjectId);
  const currentRevision = Number(project.rows[0].graph_revision);
  const requestHash = hashMutationRequest(input.requestPayload);
  const receipt = await client.query<MutationReceiptRow>(
    `SELECT request_hash, result_revision, response
       FROM video_graph_mutation_receipts
      WHERE video_project_id = $1 AND client_mutation_id = $2`,
    [input.videoProjectId, input.clientMutationId],
  );
  const previous = receipt.rows[0];
  if (previous) {
    if (previous.request_hash !== requestHash) throw new VideoGraphIdempotencyConflictError();
    return {
      kind: "replay",
      response: jsonObject(previous.response),
      currentRevision: Number(previous.result_revision),
    };
  }
  if (currentRevision !== input.baseRevision) throw new VideoGraphConflictError(currentRevision);
  return { kind: "ready", requestHash, currentRevision };
}

export async function completeVideoGraphMutation(
  client: PoolClient,
  input: {
    videoProjectId: string;
    baseRevision: number;
    clientMutationId: string;
    requestHash: string;
    response: Record<string, unknown>;
    markExportStale: boolean;
  },
): Promise<{ currentRevision: number; response: Record<string, unknown> }> {
  const updated = await client.query<{ graph_revision: string | number }>(
    `UPDATE video_projects
        SET graph_revision = graph_revision + 1,
            updated_at = NOW(),
            export_stale = CASE
              WHEN $3::boolean AND final_export_asset_id IS NOT NULL THEN true
              ELSE export_stale
            END
      WHERE id = $1 AND graph_revision = $2
      RETURNING graph_revision`,
    [input.videoProjectId, input.baseRevision, input.markExportStale],
  );
  if (!updated.rows[0]) {
    const current = await client.query<{ graph_revision: string | number }>(
      `SELECT graph_revision FROM video_projects WHERE id = $1`,
      [input.videoProjectId],
    );
    throw new VideoGraphConflictError(Number(current.rows[0]?.graph_revision ?? input.baseRevision));
  }
  const currentRevision = Number(updated.rows[0].graph_revision);
  const response = { ...input.response, current_revision: currentRevision };
  await client.query(
    `INSERT INTO video_graph_mutation_receipts
       (video_project_id, client_mutation_id, request_hash, base_revision, result_revision, response)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [
      input.videoProjectId,
      input.clientMutationId,
      input.requestHash,
      input.baseRevision,
      currentRevision,
      JSON.stringify(response),
    ],
  );
  return { currentRevision, response };
}

/** Persist an idempotency receipt for a side effect that does not mutate the graph. */
export async function recordVideoGraphActionReceipt(
  client: PoolClient,
  input: {
    videoProjectId: string;
    baseRevision: number;
    clientMutationId: string;
    requestHash: string;
    response: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO video_graph_mutation_receipts
       (video_project_id, client_mutation_id, request_hash, base_revision, result_revision, response)
     VALUES ($1, $2, $3, $4, $4, $5::jsonb)`,
    [
      input.videoProjectId,
      input.clientMutationId,
      input.requestHash,
      input.baseRevision,
      JSON.stringify(input.response),
    ],
  );
}

export async function loadVideoStudioGraphSnapshot(
  client: Pick<PoolClient, "query">,
  videoProjectId: string,
): Promise<VideoStudioGraphSnapshot> {
  // A transaction-scoped pg PoolClient cannot execute concurrent queries;
  // keep these reads sequential so semantic apply never depends on pg's
  // deprecated implicit query queueing.
  const nodes = await client.query<{
    id: string;
    node_type: VideoStudioNodeType;
    position: unknown;
    config: unknown;
  }>(
    `SELECT id, node_type, position, config FROM video_graph_nodes
      WHERE video_project_id = $1 ORDER BY created_at ASC`,
    [videoProjectId],
  );
  const edges = await client.query<{
    source_node_id: string;
    source_handle: string;
    target_node_id: string;
    target_handle: string;
  }>(
    `SELECT source_node_id, source_handle, target_node_id, target_handle
       FROM video_graph_edges WHERE video_project_id = $1`,
    [videoProjectId],
  );
  const assets = await client.query<{ id: string; node_id: string | null; kind: string }>(
    `SELECT id, node_id, kind FROM video_assets WHERE video_project_id = $1`,
    [videoProjectId],
  );
  return {
    nodes: nodes.rows.map((node) => ({
      id: node.id,
      nodeType: node.node_type,
      position: jsonObject(node.position),
      config: jsonObject(node.config),
    })),
    edges: edges.rows.map((edge) => ({
      sourceNodeId: edge.source_node_id,
      sourceHandle: edge.source_handle,
      targetNodeId: edge.target_node_id,
      targetHandle: edge.target_handle,
    })),
    assets: assets.rows.map((asset) => ({ id: asset.id, nodeId: asset.node_id, kind: asset.kind })),
  };
}

export async function persistVideoStudioGraphDiff(
  client: PoolClient,
  videoProjectId: string,
  before: VideoStudioGraphSnapshot,
  after: VideoStudioGraphSnapshot,
): Promise<void> {
  const beforeNodes = new Map(before.nodes.map((node) => [node.id, node]));
  const afterNodes = new Map(after.nodes.map((node) => [node.id, node]));
  const deletedNodeIds = before.nodes.filter((node) => !afterNodes.has(node.id)).map((node) => node.id);
  const addedNodes = after.nodes.filter((node) => !beforeNodes.has(node.id));
  const updatedNodes = after.nodes.filter((node) => {
    const previous = beforeNodes.get(node.id);
    return previous && canonicalJson(previous) !== canonicalJson(node);
  });
  const beforeEdgeKeys = new Set(before.edges.map(edgeKey));
  const afterEdgeKeys = new Set(after.edges.map(edgeKey));

  if (deletedNodeIds.length > 0) {
    await client.query(
      `UPDATE video_generation_jobs SET status = 'cancelled', updated_at = NOW()
        WHERE video_project_id = $1 AND node_id = ANY($2::uuid[])
          AND status IN ('queued', 'running', 'polling')`,
      [videoProjectId, deletedNodeIds],
    );
  }
  for (const edge of before.edges) {
    if (afterEdgeKeys.has(edgeKey(edge))) continue;
    await client.query(
      `DELETE FROM video_graph_edges
        WHERE video_project_id = $1 AND source_node_id = $2 AND source_handle = $3
          AND target_node_id = $4 AND target_handle = $5`,
      [videoProjectId, edge.sourceNodeId, edge.sourceHandle, edge.targetNodeId, edge.targetHandle],
    );
  }
  if (deletedNodeIds.length > 0) {
    await client.query(`DELETE FROM video_graph_nodes WHERE video_project_id = $1 AND id = ANY($2::uuid[])`, [
      videoProjectId,
      deletedNodeIds,
    ]);
  }
  for (const node of addedNodes) {
    await client.query(
      `INSERT INTO video_graph_nodes (id, video_project_id, node_type, position, config)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)`,
      [node.id, videoProjectId, node.nodeType, JSON.stringify(node.position), JSON.stringify(node.config)],
    );
  }
  for (const node of updatedNodes) {
    await client.query(
      `UPDATE video_graph_nodes SET position = $3::jsonb, config = $4::jsonb, updated_at = NOW()
        WHERE id = $1 AND video_project_id = $2`,
      [node.id, videoProjectId, JSON.stringify(node.position), JSON.stringify(node.config)],
    );
  }
  for (const edge of after.edges) {
    if (beforeEdgeKeys.has(edgeKey(edge))) continue;
    await client.query(
      `INSERT INTO video_graph_edges
         (video_project_id, source_node_id, source_handle, target_node_id, target_handle)
       VALUES ($1, $2, $3, $4, $5)`,
      [videoProjectId, edge.sourceNodeId, edge.sourceHandle, edge.targetNodeId, edge.targetHandle],
    );
  }
}

export async function previewVideoStudioEditMutation(
  pool: PgPool,
  request: VideoStudioEditRequest,
): Promise<VideoStudioEditPreview> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const project = await client.query<{ graph_revision: string | number }>(
      `SELECT graph_revision FROM video_projects WHERE id = $1`,
      [request.videoProjectId],
    );
    if (!project.rows[0]) throw new NotFoundError("video_project", request.videoProjectId);
    const currentRevision = Number(project.rows[0].graph_revision);
    if (currentRevision !== request.baseRevision) throw new VideoGraphConflictError(currentRevision);
    const before = await loadVideoStudioGraphSnapshot(client, request.videoProjectId);
    const after = applyVideoStudioOperationsToGraph(before, request.operations);
    await client.query("COMMIT");
    return {
      video_project_id: request.videoProjectId,
      current_revision: currentRevision,
      operation_count: request.operations.length,
      before: { node_count: before.nodes.length, edge_count: before.edges.length },
      after: { node_count: after.nodes.length, edge_count: after.edges.length },
      focus_shot_id: request.focusShotId ?? null,
      note: "Preview only. No graph rows changed and no generation or export job was started.",
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export async function applyVideoStudioEditMutation(
  pool: PgPool,
  request: VideoStudioEditRequest,
  options: { requireEmptyGraph?: boolean } = {},
): Promise<VideoStudioEditResult> {
  if (!request.clientMutationId) throw new ValidationError("client_mutation_id is required when applying an edit");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const prepared = await prepareVideoGraphMutation(client, {
      videoProjectId: request.videoProjectId,
      baseRevision: request.baseRevision,
      clientMutationId: request.clientMutationId,
      requestPayload: request,
    });
    if (prepared.kind === "replay") {
      await client.query("COMMIT");
      return { ...(prepared.response as unknown as VideoStudioEditResult), idempotent_replay: true };
    }
    const before = await loadVideoStudioGraphSnapshot(client, request.videoProjectId);
    if (options.requireEmptyGraph && (before.nodes.length > 0 || before.edges.length > 0)) {
      throw new ValidationError(
        "save_video_studio_composition only initializes an empty project; use preview_video_studio_edit then apply_video_studio_edit for existing graphs",
      );
    }
    const after = applyVideoStudioOperationsToGraph(before, request.operations);
    await persistVideoStudioGraphDiff(client, request.videoProjectId, before, after);
    const completed = await completeVideoGraphMutation(client, {
      videoProjectId: request.videoProjectId,
      baseRevision: request.baseRevision,
      clientMutationId: request.clientMutationId,
      requestHash: prepared.requestHash,
      markExportStale: request.operations.length > 0,
      response: {
        video_project_id: request.videoProjectId,
        base_revision: request.baseRevision,
        applied_operation_count: request.operations.length,
        node_count: after.nodes.length,
        edge_count: after.edges.length,
        focus_shot_id: request.focusShotId ?? null,
        idempotent_replay: false,
      },
    });
    await client.query("COMMIT");
    return completed.response as unknown as VideoStudioEditResult;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

export function hashMutationRequest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function jsonObject(raw: unknown): Record<string, unknown> {
  const value = typeof raw === "string" ? JSON.parse(raw) : raw;
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
