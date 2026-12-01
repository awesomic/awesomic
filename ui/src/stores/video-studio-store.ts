import { create } from "zustand";
import {
  type CreateVideoCommentInput,
  createVideoComment,
  deleteVideoComment,
  reviseScene as reviseSceneApi,
  type UpdateVideoCommentInput,
  updateVideoComment,
  type VideoComment,
} from "../api/video-comments";
import {
  cancelJob as cancelJobApi,
  deleteVideoAsset,
  extractQualityReport,
  type GraphEdgeInput,
  type GraphNodeInput,
  getVideoProject,
  saveVideoProjectGraph,
  swapClip as swapClipApi,
  type VideoGenerationJob,
  type VideoGraphEdge,
  type VideoGraphNode,
  type VideoJobStatus,
  type VideoJobType,
  type VideoProjectFull,
  type VideoQualityReport,
  videoGraphConflictRevision,
} from "../api/video-studio";
import { secureUuid } from "../utils/uuid";
import { registerAuthenticatedStateReset } from "./authenticated-state-registry";
import { rememberSelfMutation, shouldMarkGraphConflict } from "./video-graph-self-echo";

const EMPTY_NODES: VideoGraphNode[] = [];
const EMPTY_EDGES: VideoGraphEdge[] = [];
const EMPTY_COMMENTS: VideoComment[] = [];
const EMPTY_QUALITY_REPORTS: Record<string, VideoQualityReport> = {};

const AUTOSAVE_DEBOUNCE_MS = 800;

export type NodeGenerationStatus = "pending" | VideoJobStatus;

export interface NodeGenerationState {
  status: NodeGenerationStatus;
  jobId?: string;
  jobType?: VideoJobType;
  model?: string | null;
  costUsd?: number | null;
  resultAssetId?: string | null;
  error?: string | null;
}

const PENDING_STATE: NodeGenerationState = { status: "pending" };

export interface PendingRevision {
  nodeId: string;
  oldAssetId: string | null;
  newAssetId: string | null;
  status: "generating" | "ready";
}

export function resolveRevisionOldAssetId(args: {
  commentAssetId: string;
  nodeResultAssetId: string | null | undefined;
  nodes: VideoGraphNode[];
}): string | null {
  const inSequence = args.nodes.some(
    (n) =>
      n.nodeType === "clip_sequence" &&
      Array.isArray((n.config as Record<string, unknown>).clipAssetIds) &&
      ((n.config as Record<string, unknown>).clipAssetIds as unknown[]).includes(args.commentAssetId),
  );
  if (inSequence) return args.commentAssetId;
  return args.nodeResultAssetId ?? null;
}

const IN_FLIGHT_JOB_STATUSES: ReadonlySet<VideoJobStatus> = new Set(["queued", "running", "polling", "ambiguous"]);
const RETRY_TERMINAL_JOB_STATUSES: ReadonlySet<NodeGenerationStatus> = new Set([
  "failed",
  "cancelled",
  "expired",
  "ambiguous",
]);
const CANCELLABLE_JOB_STATUSES: ReadonlySet<NodeGenerationStatus> = new Set(["queued", "running", "polling"]);

/** `true` iff the status represents a job still in flight (queued, running, or polling). */
export function isInFlightJobStatus(status: NodeGenerationStatus | null | undefined): boolean {
  return status != null && status !== "pending" && IN_FLIGHT_JOB_STATUSES.has(status);
}

interface VideoStudioStore {
  projectId: string | null;
  /** Authoritative CAS revision returned by the server for this graph. */
  graphRevision: number;
  /** Local graph edits not yet acknowledged by the server. */
  graphDirty: boolean;
  /** Monotonic local edit counter so an older save cannot clear a newer dirty edit. */
  graphChangeVersion: number;
  /** Authoritative revision returned by a rejected stale save. */
  graphConflictRevision: number | null;
  nodes: VideoGraphNode[];
  edges: VideoGraphEdge[];
  selectedNodeId: string | null;
  selectedCommentId: string | null;
  finalExportAssetId: string | null;
  exportJob: NodeGenerationState | null;
  /**
   * Export job ids the SSE stream already reported completed. The POST /export
   * response can lose the race against the completion event for the same job;
   * `setExportJob` refuses to resurrect these (a resurrected job would pin the
   * header on "Exporting final MP4" forever — no later event clears it).
   */
  lastCompletedExportJobId: string | null;
  generationByNode: Record<string, NodeGenerationState>;
  comments: VideoComment[];
  qualityReports: Record<string, VideoQualityReport>;
  exportStale: boolean;
  revisionReadyByComment: Record<string, PendingRevision>;
  activeRevisionCommentId: string | null;
  /** True iff the most recent graph autosave failed and hasn't been re-saved. */
  saveError: boolean;

  setGraph: (nodes: VideoGraphNode[], edges: VideoGraphEdge[]) => void;
  updateNodeConfig: (nodeId: string, patch: Record<string, unknown>) => void;
  selectNode: (nodeId: string | null) => void;
  deleteEdge: (edgeId: string) => void;
  deleteNode: (nodeId: string) => { node: VideoGraphNode; edges: VideoGraphEdge[] } | null;
  restoreNode: (node: VideoGraphNode, edges: VideoGraphEdge[]) => void;
  selectComment: (commentId: string | null) => void;
  /** Upsert one node's generation state; never touches sibling nodes. */
  setNodeGeneration: (nodeId: string, patch: Partial<NodeGenerationState>) => void;
  setExportJob: (patch: Partial<NodeGenerationState> | null) => void;
  setFinalExport: (assetId: string | null, completedJobId?: string) => void;
  setExportStale: (stale: boolean) => void;
  /** Preserve local graph edits while surfacing a newer server revision. */
  markGraphConflict: (currentRevision: number) => void;
  /** Explicitly discard local graph state and adopt a freshly fetched server snapshot. */
  replaceFromServer: (full: VideoProjectFull) => void;
  setQualityReport: (assetId: string, report: VideoQualityReport) => void;
  reviseScene: (commentId: string, prompt: string) => Promise<{ nodeId: string }>;
  markRevisionReady: (commentId: string, result: { nodeId: string; newAssetId: string }) => void;
  acceptRevision: (commentId: string) => Promise<void>;
  dismissRevision: (commentId: string) => void;
  swapClip: (nodeId: string, oldAssetId: string, newAssetId: string) => Promise<void>;
  deleteAsset: (assetId: string) => Promise<void>;
  /** Cancel a node's in-flight generation job — the worker honors it between polls. Optimistically flips the node to cancelled. */
  cancelNodeJob: (nodeId: string) => Promise<void>;
  upsertComment: (comment: VideoComment) => void;
  removeComment: (commentId: string) => void;
  createComment: (input: CreateVideoCommentInput) => Promise<VideoComment>;
  updateComment: (commentId: string, patch: UpdateVideoCommentInput) => Promise<VideoComment>;
  deleteComment: (commentId: string) => Promise<void>;
  /**
   * Reconstruct working state from a full server load. Per-node generation
   * state is rebuilt from server jobs so refresh preserves running and failed
   * nodes instead of silently reverting them to an empty card.
   */
  hydrate: (full: VideoProjectFull) => void;
  flush: () => Promise<void>;
  reset: () => void;
}

/** Serialize the in-memory graph to the `PUT /graph` payload shape. */
function toGraphPayload(
  nodes: VideoGraphNode[],
  edges: VideoGraphEdge[],
): {
  nodes: GraphNodeInput[];
  edges: GraphEdgeInput[];
} {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      nodeType: n.nodeType,
      position: n.position,
      config: n.config,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      sourceNodeId: e.sourceNodeId,
      sourceHandle: e.sourceHandle,
      targetNodeId: e.targetNodeId,
      targetHandle: e.targetHandle,
    })),
  };
}

function jobToGenerationState(job: VideoGenerationJob): NodeGenerationState {
  const numericCost = job.costUsd == null ? null : Number(job.costUsd);
  return {
    status: job.status,
    jobId: job.id,
    jobType: job.jobType,
    ...(job.model ? { model: job.model } : {}),
    ...(numericCost != null && Number.isFinite(numericCost) ? { costUsd: numericCost } : {}),
    resultAssetId: job.resultAssetId,
    error: job.error,
  };
}

function graphValueEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => graphValueEqual(item, b[i]))
    );
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(aRecord), ...Object.keys(bRecord)]);
  return [...keys].every(
    (key) => Object.hasOwn(aRecord, key) === Object.hasOwn(bRecord, key) && graphValueEqual(aRecord[key], bRecord[key]),
  );
}

function configValueEqual(a: unknown, b: unknown): boolean {
  return graphValueEqual(a, b);
}

interface GraphSnapshot {
  projectId: string;
  revision: number;
  nodes: VideoGraphNode[];
  edges: VideoGraphEdge[];
}

interface QueuedGraphSave extends GraphSnapshot {
  graphChangeVersion: number;
  epoch: number;
}

interface GraphMergeResult {
  nodes: VideoGraphNode[];
  edges: VideoGraphEdge[];
  conflicts: string[];
}

const acknowledgedGraphs = new Map<string, GraphSnapshot>();

function snapshotGraph(
  projectId: string,
  revision: number,
  nodes: VideoGraphNode[],
  edges: VideoGraphEdge[],
): GraphSnapshot {
  return { projectId, revision, nodes, edges };
}

function mergeValue(base: unknown, local: unknown, remote: unknown, path: string, conflicts: string[]): unknown {
  const localChanged = !graphValueEqual(local, base);
  const remoteChanged = !graphValueEqual(remote, base);
  if (!localChanged) return remote;
  if (!remoteChanged || graphValueEqual(local, remote)) return local;

  const mergeableObjects =
    local != null &&
    remote != null &&
    base != null &&
    typeof local === "object" &&
    typeof remote === "object" &&
    typeof base === "object" &&
    !Array.isArray(local) &&
    !Array.isArray(remote) &&
    !Array.isArray(base);
  if (!mergeableObjects) {
    conflicts.push(path);
    return local;
  }

  const baseRecord = base as Record<string, unknown>;
  const localRecord = local as Record<string, unknown>;
  const remoteRecord = remote as Record<string, unknown>;
  const merged: Record<string, unknown> = {};
  const keys = new Set([...Object.keys(baseRecord), ...Object.keys(localRecord), ...Object.keys(remoteRecord)]);
  for (const key of keys) {
    const value = mergeValue(baseRecord[key], localRecord[key], remoteRecord[key], `${path}.${key}`, conflicts);
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

function editableNode(node: VideoGraphNode): Pick<VideoGraphNode, "nodeType" | "position" | "config"> {
  return { nodeType: node.nodeType, position: node.position, config: node.config };
}

function mergeGraphSnapshots(
  base: Pick<GraphSnapshot, "nodes" | "edges">,
  local: Pick<GraphSnapshot, "nodes" | "edges">,
  remote: Pick<GraphSnapshot, "nodes" | "edges">,
): GraphMergeResult {
  const conflicts: string[] = [];
  const baseNodes = new Map(base.nodes.map((node) => [node.id, node]));
  const localNodes = new Map(local.nodes.map((node) => [node.id, node]));
  const remoteNodes = new Map(remote.nodes.map((node) => [node.id, node]));
  const nodeIds = [...new Set([...remote.nodes.map((node) => node.id), ...local.nodes.map((node) => node.id)])];
  const nodes: VideoGraphNode[] = [];

  for (const id of nodeIds) {
    const baseNode = baseNodes.get(id);
    const localNode = localNodes.get(id);
    const remoteNode = remoteNodes.get(id);
    if (!baseNode) {
      if (!localNode && remoteNode) nodes.push(remoteNode);
      else if (localNode && !remoteNode) nodes.push(localNode);
      else if (localNode && remoteNode) {
        if (!graphValueEqual(editableNode(localNode), editableNode(remoteNode))) conflicts.push(`nodes.${id}`);
        nodes.push(remoteNode);
      }
      continue;
    }
    if (!localNode && !remoteNode) continue;
    if (!localNode && remoteNode) {
      if (graphValueEqual(editableNode(remoteNode), editableNode(baseNode))) continue;
      conflicts.push(`nodes.${id}`);
      continue;
    }
    if (localNode && !remoteNode) {
      if (!graphValueEqual(editableNode(localNode), editableNode(baseNode))) conflicts.push(`nodes.${id}`);
      continue;
    }
    if (!localNode || !remoteNode) continue;
    const mergedEditable = mergeValue(
      editableNode(baseNode),
      editableNode(localNode),
      editableNode(remoteNode),
      `nodes.${id}`,
      conflicts,
    ) as ReturnType<typeof editableNode>;
    nodes.push({ ...remoteNode, ...mergedEditable });
  }

  const baseEdges = new Map(base.edges.map((edge) => [edge.id, edge]));
  const localEdges = new Map(local.edges.map((edge) => [edge.id, edge]));
  const remoteEdges = new Map(remote.edges.map((edge) => [edge.id, edge]));
  const edgeIds = [...new Set([...remote.edges.map((edge) => edge.id), ...local.edges.map((edge) => edge.id)])];
  const edges: VideoGraphEdge[] = [];
  for (const id of edgeIds) {
    const baseEdge = baseEdges.get(id);
    const localEdge = localEdges.get(id);
    const remoteEdge = remoteEdges.get(id);
    if (!baseEdge) {
      if (!localEdge && remoteEdge) edges.push(remoteEdge);
      else if (localEdge && !remoteEdge) edges.push(localEdge);
      else if (localEdge && remoteEdge) {
        if (!graphValueEqual(localEdge, remoteEdge)) conflicts.push(`edges.${id}`);
        edges.push(remoteEdge);
      }
      continue;
    }
    if (!localEdge && !remoteEdge) continue;
    if (!localEdge && remoteEdge) {
      if (graphValueEqual(remoteEdge, baseEdge)) continue;
      conflicts.push(`edges.${id}`);
      continue;
    }
    if (localEdge && !remoteEdge) {
      if (!graphValueEqual(localEdge, baseEdge)) conflicts.push(`edges.${id}`);
      continue;
    }
    if (!localEdge || !remoteEdge) continue;
    const localChanged = !graphValueEqual(localEdge, baseEdge);
    const remoteChanged = !graphValueEqual(remoteEdge, baseEdge);
    if (localChanged && remoteChanged && !graphValueEqual(localEdge, remoteEdge)) conflicts.push(`edges.${id}`);
    edges.push(localChanged ? localEdge : remoteEdge);
  }
  return { nodes, edges, conflicts };
}

// Autosave debounce timer + in-flight save promise live at module scope so
// `flush()` can settle them regardless of which component triggered the edit.
let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
let pendingSave: Promise<void> | null = null;
// The revision our in-flight save will produce. In-flight suppression is scoped
// to it, so a HIGHER (genuinely foreign) revision arriving mid-save still
// conflicts instead of being silently swallowed.
let pendingSaveExpectedRevision: number | null = null;
// Invalidates callbacks from saves started before an explicit reset/reload. A
// project-id guard alone is insufficient when the same project is reopened.
let saveEpoch = 0;

/**
 * Should an incoming `video_graph_updated` revision be surfaced as "the canvas
 * changed elsewhere"? The policy itself lives in `video-graph-self-echo.ts`;
 * this wrapper only supplies the two pieces of save state that are private to
 * this module, so the SSE providers depend on one narrow call rather than on
 * the store's internals.
 */
export function shouldMarkGraphConflictForEvent(input: {
  projectId: string | null;
  graphDirty: boolean;
  incomingRevision: number;
  storeRevision: number;
  originClientMutationId: string | null | undefined;
}): boolean {
  return shouldMarkGraphConflict({
    graphDirty: input.graphDirty,
    incomingRevision: input.incomingRevision,
    storeRevision: input.storeRevision,
    acknowledgedRevision: input.projectId ? (acknowledgedGraphs.get(input.projectId)?.revision ?? null) : null,
    originClientMutationId: input.originClientMutationId,
    savePending: pendingSave !== null,
    pendingSaveExpectedRevision,
  });
}

export const useVideoStudioStore = create<VideoStudioStore>()((set, get) => {
  /** Persist the graph snapshot captured when the save was queued. */
  async function persistGraph(queued: QueuedGraphSave): Promise<void> {
    const { projectId, epoch, graphChangeVersion } = queued;
    let nodes = queued.nodes;
    let edges = queued.edges;
    let replayAvailable = true;
    while (true) {
      const graphRevision = acknowledgedGraphs.get(projectId)?.revision ?? queued.revision;
      const clientMutationId = secureUuid();
      // Record BEFORE awaiting: the server's SSE echo can arrive before this
      // PUT resolves, and it must already be recognisable as ours by then.
      rememberSelfMutation(clientMutationId);
      pendingSaveExpectedRevision = graphRevision + 1;
      try {
        const result = await saveVideoProjectGraph(projectId, {
          ...toGraphPayload(nodes, edges),
          baseRevision: graphRevision,
          clientMutationId,
        });
        acknowledgedGraphs.set(projectId, snapshotGraph(projectId, result.currentRevision, nodes, edges));
        set((state) =>
          state.projectId === projectId && saveEpoch === epoch
            ? {
                graphRevision: result.currentRevision,
                graphDirty: state.graphChangeVersion === graphChangeVersion ? false : state.graphDirty,
                graphConflictRevision: null,
                saveError: false,
              }
            : {},
        );
        return;
      } catch (error) {
        const conflictRevision = videoGraphConflictRevision(error);
        const base = acknowledgedGraphs.get(projectId) ?? null;
        if (conflictRevision !== null && replayAvailable && base?.projectId === projectId && saveEpoch === epoch) {
          let full: VideoProjectFull;
          try {
            full = await getVideoProject(projectId);
          } catch {
            set((state) =>
              state.projectId === projectId && saveEpoch === epoch
                ? { saveError: true, graphConflictRevision: conflictRevision }
                : {},
            );
            throw error;
          }
          const merged = mergeGraphSnapshots(
            base,
            { nodes, edges },
            {
              nodes: full.nodes,
              edges: full.edges,
            },
          );
          if (merged.conflicts.length === 0) {
            acknowledgedGraphs.set(
              projectId,
              snapshotGraph(projectId, full.videoProject.graphRevision, full.nodes, full.edges),
            );
            nodes = merged.nodes;
            edges = merged.edges;
            set((state) =>
              state.projectId === projectId && saveEpoch === epoch
                ? {
                    nodes: merged.nodes,
                    edges: merged.edges,
                    graphRevision: full.videoProject.graphRevision,
                    graphDirty: true,
                    graphChangeVersion: state.graphChangeVersion,
                    graphConflictRevision: null,
                    saveError: false,
                  }
                : {},
            );
            replayAvailable = false;
            continue;
          }
          set((state) =>
            state.projectId === projectId && saveEpoch === epoch
              ? { saveError: true, graphConflictRevision: full.videoProject.graphRevision }
              : {},
          );
          throw new Error(`Video graph conflict at ${merged.conflicts.join(", ")}`, { cause: error });
        }
        set((state) =>
          state.projectId === projectId && saveEpoch === epoch
            ? {
                saveError: true,
                graphConflictRevision: conflictRevision,
              }
            : {},
        );
        throw error;
      }
    }
  }

  /**
   * Serialize every graph PUT through one chain so two `saveVideoProjectGraph`
   * calls never overlap. Without this, a debounced autosave already in-flight
   * plus a `flush()`-triggered save race; if the older request resolves last
   * it overwrites newer state (last-writer-wins). Capture the project and graph
   * now so a later project hydrate cannot redirect this queued save. Returns
   * the caller-facing promise (may reject); the
   * chaining anchor swallows rejection so a failed save never breaks the chain.
   */
  function chainSave(): Promise<void> {
    const state = get();
    if (!state.projectId) return Promise.resolve();
    const queued: QueuedGraphSave = {
      projectId: state.projectId,
      revision: state.graphRevision,
      nodes: state.nodes,
      edges: state.edges,
      graphChangeVersion: state.graphChangeVersion,
      epoch: saveEpoch,
    };
    const prev = pendingSave ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => persistGraph(queued));
    const tail = run.catch(() => {});
    pendingSave = tail;
    void tail.finally(() => {
      if (pendingSave === tail) {
        pendingSave = null;
        pendingSaveExpectedRevision = null;
      }
    });
    return run;
  }

  function scheduleAutosave(): void {
    if (autosaveTimer) clearTimeout(autosaveTimer);
    autosaveTimer = setTimeout(() => {
      autosaveTimer = null;
      void chainSave().catch((err) => {
        console.error("[video-studio] graph autosave failed:", err);
      });
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  return {
    projectId: null,
    graphRevision: 0,
    graphDirty: false,
    graphChangeVersion: 0,
    graphConflictRevision: null,
    nodes: EMPTY_NODES,
    edges: EMPTY_EDGES,
    selectedNodeId: null,
    selectedCommentId: null,
    finalExportAssetId: null,
    exportJob: null,
    lastCompletedExportJobId: null,
    generationByNode: {},
    comments: EMPTY_COMMENTS,
    qualityReports: EMPTY_QUALITY_REPORTS,
    exportStale: false,
    revisionReadyByComment: {},
    activeRevisionCommentId: null,
    saveError: false,

    setGraph: (nodes, edges) => {
      set((state) => ({ nodes, edges, graphDirty: true, graphChangeVersion: state.graphChangeVersion + 1 }));
      scheduleAutosave();
    },

    updateNodeConfig: (nodeId, patch) => {
      const { nodes } = get();
      let changed = false;
      const next = nodes.map((n) => {
        if (n.id !== nodeId) return n;
        const config = n.config as Record<string, unknown>;
        if (Object.entries(patch).every(([key, value]) => configValueEqual(config[key], value))) return n;
        changed = true;
        return { ...n, config: { ...n.config, ...patch } };
      });
      if (!changed) return;
      set((state) => ({ nodes: next, graphDirty: true, graphChangeVersion: state.graphChangeVersion + 1 }));
      scheduleAutosave();
    },

    selectNode: (nodeId) => {
      if (get().selectedNodeId === nodeId) return;
      set({ selectedNodeId: nodeId });
    },

    deleteEdge: (edgeId) => {
      const { nodes, edges } = get();
      const nextEdges = edges.filter((edge) => edge.id !== edgeId);
      if (nextEdges.length === edges.length) return;
      get().setGraph(nodes, nextEdges);
    },

    // Remove via setGraph (so the same autosave/serialize path runs) and drop a
    // dangling selection. Connected edges go too — an edge to a deleted node is
    // unrepresentable. The returned snapshot is what `restoreNode` replays on undo.
    deleteNode: (nodeId) => {
      const { nodes, edges, selectedNodeId } = get();
      const node = nodes.find((n) => n.id === nodeId);
      if (!node) return null;
      const connectedEdges = edges.filter((e) => e.sourceNodeId === nodeId || e.targetNodeId === nodeId);
      get().setGraph(
        nodes.filter((n) => n.id !== nodeId),
        edges.filter((e) => e.sourceNodeId !== nodeId && e.targetNodeId !== nodeId),
      );
      if (selectedNodeId === nodeId) set({ selectedNodeId: null });
      return { node, edges: connectedEdges };
    },

    restoreNode: (node, restoredEdges) => {
      const { nodes, edges } = get();
      if (nodes.some((n) => n.id === node.id)) return; // a second undo is a no-op
      const edgesToAdd = restoredEdges.filter((re) => !edges.some((e) => e.id === re.id));
      get().setGraph([...nodes, node], [...edges, ...edgesToAdd]);
      set({ selectedNodeId: node.id });
    },

    selectComment: (commentId) => set({ selectedCommentId: commentId }),

    setNodeGeneration: (nodeId, patch) =>
      set((state) => {
        const prev = state.generationByNode[nodeId] ?? PENDING_STATE;
        return {
          generationByNode: { ...state.generationByNode, [nodeId]: { ...prev, ...patch } },
        };
      }),

    setExportJob: (patch) =>
      set((state) => {
        if (patch === null) return { exportJob: null };
        if (patch.jobId && patch.jobId === state.lastCompletedExportJobId) return {};
        const prev = state.exportJob ?? PENDING_STATE;
        return { exportJob: { ...prev, ...patch } };
      }),

    // A completed export is the freshest assembly, so it also clears staleness
    // (the worker clears `export_stale` in the same DB tx). Without this, the
    // live "Re-export required" badge would wrongly persist after a re-export
    // until a reload re-hydrated the cleared flag.
    setFinalExport: (assetId, completedJobId) =>
      set(
        assetId
          ? {
              finalExportAssetId: assetId,
              exportStale: false,
              exportJob: null,
              ...(completedJobId ? { lastCompletedExportJobId: completedJobId } : {}),
            }
          : { finalExportAssetId: assetId },
      ),

    setExportStale: (stale) => set({ exportStale: stale }),

    markGraphConflict: (currentRevision) =>
      set({
        graphConflictRevision: currentRevision,
        saveError: true,
      }),

    replaceFromServer: (full) => {
      saveEpoch += 1;
      if (autosaveTimer) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
      }
      get().hydrate(full);
    },

    setQualityReport: (assetId, report) =>
      set((state) => ({ qualityReports: { ...state.qualityReports, [assetId]: report } })),

    reviseScene: async (commentId, prompt) => {
      const { projectId } = get();
      if (!projectId) throw new Error("no active video project");
      const result = await reviseSceneApi(projectId, commentId, prompt);
      const { comments, generationByNode, nodes } = get();
      const comment = comments.find((c) => c.id === commentId);
      const oldAssetId = comment
        ? resolveRevisionOldAssetId({
            commentAssetId: comment.videoAssetId,
            nodeResultAssetId: generationByNode[result.nodeId]?.resultAssetId,
            nodes,
          })
        : (generationByNode[result.nodeId]?.resultAssetId ?? null);
      set((state) => ({
        revisionReadyByComment: {
          [commentId]: { nodeId: result.nodeId, oldAssetId, newAssetId: null, status: "generating" },
        },
        activeRevisionCommentId: commentId,
        exportStale: state.finalExportAssetId ? true : state.exportStale,
      }));
      get().setNodeGeneration(result.nodeId, { status: "queued", resultAssetId: null, error: null });
      return { nodeId: result.nodeId };
    },

    markRevisionReady: (commentId, result) =>
      set((state) => {
        if (state.activeRevisionCommentId && state.activeRevisionCommentId !== commentId) return {};
        const prev = state.revisionReadyByComment[commentId];
        return {
          revisionReadyByComment: {
            ...state.revisionReadyByComment,
            [commentId]: {
              nodeId: result.nodeId,
              oldAssetId: prev?.oldAssetId ?? null,
              newAssetId: result.newAssetId,
              status: "ready",
            },
          },
        };
      }),

    acceptRevision: async (commentId) => {
      const pending = get().revisionReadyByComment[commentId];
      if (!pending || pending.status !== "ready" || !pending.newAssetId || !pending.oldAssetId) {
        throw new Error("no revised clip is ready to accept for this comment");
      }
      const sequence = get().nodes.find((n) => n.nodeType === "clip_sequence");
      if (!sequence) throw new Error("no clip sequence to update");
      await get().swapClip(sequence.id, pending.oldAssetId, pending.newAssetId);
      get().dismissRevision(commentId);
    },

    dismissRevision: (commentId) =>
      set((state) => {
        if (!(commentId in state.revisionReadyByComment)) return {};
        const next = { ...state.revisionReadyByComment };
        delete next[commentId];
        return {
          revisionReadyByComment: next,
          activeRevisionCommentId: state.activeRevisionCommentId === commentId ? null : state.activeRevisionCommentId,
        };
      }),

    swapClip: async (nodeId, oldAssetId, newAssetId) => {
      const { projectId } = get();
      if (!projectId) throw new Error("no active video project");
      const result = await swapClipApi(projectId, nodeId, { oldAssetId, newAssetId });
      const current = get();
      if (current.projectId !== projectId) return;
      const nextNodes = current.nodes.map((n) =>
        n.id === nodeId ? { ...n, config: { ...n.config, clipAssetIds: result.clipAssetIds, clipsCurated: true } } : n,
      );
      acknowledgedGraphs.set(projectId, snapshotGraph(projectId, result.currentRevision, nextNodes, current.edges));
      set({
        exportStale: result.exportStale,
        graphRevision: result.currentRevision,
        nodes: nextNodes,
      });
    },

    deleteAsset: async (assetId) => {
      const { projectId } = get();
      if (!projectId) throw new Error("no active video project");
      await deleteVideoAsset(projectId, assetId);
    },

    cancelNodeJob: async (nodeId) => {
      const { projectId, generationByNode } = get();
      const previous = generationByNode[nodeId];
      const jobId = previous?.jobId;
      if (!projectId || !jobId || !CANCELLABLE_JOB_STATUSES.has(previous.status)) return;
      // Optimistic (§4 #6): flip to cancelled so the card stops showing progress
      // at once; the worker honors the cancel between poll iterations and the
      // SSE/full-load reconciles the true terminal status. API call is best-effort.
      get().setNodeGeneration(nodeId, { status: "cancelled", error: null });
      try {
        await cancelJobApi(projectId, jobId);
      } catch (error) {
        const message = error instanceof Error ? error.message : "Cancellation failed";
        set((state) => {
          const current = state.generationByNode[nodeId];
          if (state.projectId !== projectId || current?.jobId !== jobId || current.status !== "cancelled") return {};
          return {
            generationByNode: {
              ...state.generationByNode,
              [nodeId]: { ...previous, error: `Couldn't cancel generation: ${message}` },
            },
          };
        });
      }
    },

    upsertComment: (comment) =>
      set((state) => {
        const idx = state.comments.findIndex((c) => c.id === comment.id);
        if (idx === -1) return { comments: [...state.comments, comment] };
        const next = state.comments.slice();
        next[idx] = comment;
        return { comments: next };
      }),

    removeComment: (commentId) =>
      set((state) => {
        const next = state.comments.filter((c) => c.id !== commentId);
        return next.length === state.comments.length ? {} : { comments: next };
      }),

    createComment: async (input) => {
      const { projectId } = get();
      if (!projectId) throw new Error("no active video project");
      const comment = await createVideoComment(projectId, input);
      get().upsertComment(comment);
      return comment;
    },

    updateComment: async (commentId, patch) => {
      const { projectId } = get();
      if (!projectId) throw new Error("no active video project");
      const comment = await updateVideoComment(projectId, commentId, patch);
      get().upsertComment(comment);
      return comment;
    },

    deleteComment: async (commentId) => {
      const { projectId } = get();
      if (!projectId) throw new Error("no active video project");
      await deleteVideoComment(projectId, commentId);
      get().removeComment(commentId);
    },

    hydrate: (full) => {
      acknowledgedGraphs.set(
        full.videoProject.id,
        snapshotGraph(full.videoProject.id, full.videoProject.graphRevision, full.nodes, full.edges),
      );
      const generationByNode: Record<string, NodeGenerationState> = {};
      let exportJob: NodeGenerationState | null = null;
      for (const job of full.activeJobs) {
        if (job.nodeId) {
          generationByNode[job.nodeId] = jobToGenerationState(job);
        } else if (!job.nodeId && job.jobType === "export" && IN_FLIGHT_JOB_STATUSES.has(job.status)) {
          exportJob = jobToGenerationState(job);
        }
      }
      const genNodeIds = new Set(
        full.nodes
          .filter((n) => n.nodeType === "image_generation" || n.nodeType === "video_generation")
          .map((n) => n.id),
      );
      const newestFirst = [...full.assets].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      for (const asset of newestFirst) {
        if (!asset.nodeId || !genNodeIds.has(asset.nodeId)) continue;
        if (asset.kind !== "generated_image" && asset.kind !== "generated_clip") continue;
        const durableJob = generationByNode[asset.nodeId];
        if (durableJob) {
          // A failed/cancelled/ambiguous re-run has no result_asset_id, but the
          // previous successful take remains valid and playable. Keep the
          // durable job status/error while restoring that prior asset.
          if (!durableJob.resultAssetId && RETRY_TERMINAL_JOB_STATUSES.has(durableJob.status)) {
            generationByNode[asset.nodeId] = { ...durableJob, resultAssetId: asset.id };
          }
          continue;
        }
        generationByNode[asset.nodeId] = {
          status: "completed",
          resultAssetId: asset.id,
          jobType: asset.kind === "generated_clip" ? "video" : "image",
        };
      }
      const qualityReports: Record<string, VideoQualityReport> = {};
      for (const asset of full.assets) {
        const report = extractQualityReport(asset.metadata);
        if (report) qualityReports[asset.id] = report;
      }
      set((state) => {
        // Non-regressing merge (makes hydrate safe to call even on a payload
        // that raced a live delta — see VideoStudioEventsProvider): a node the
        // store already holds in a TERMINAL state (completed with an asset, or
        // failed) that the payload has NO entry for predates that job's commit
        // — its asset row isn't visible in this snapshot yet. Keep the store's
        // terminal state so a just-finished node isn't rolled back to a stale
        // spinner (node jobs have no fallback poll). A payload entry of any
        // kind (a genuine re-queue) still wins.
        const mergedGenerationByNode: Record<string, NodeGenerationState> = { ...generationByNode };
        for (const [nodeId, prev] of Object.entries(state.generationByNode)) {
          if (mergedGenerationByNode[nodeId]) continue;
          const terminal =
            (prev.status === "completed" && prev.resultAssetId != null) ||
            prev.status === "failed" ||
            prev.status === "expired";
          if (terminal) mergedGenerationByNode[nodeId] = prev;
        }
        // finalExportAssetId is monotonic: an export, once produced, never
        // un-produces (the final cut can't be deleted — deleteAsset refuses
        // it). A stale reconcile whose snapshot predates the export commit
        // carries null; keeping the store's asset stops it rolling the header
        // back to "3 clips ready" and dropping the Download link. A payload
        // that DOES carry a final asset (a fresh re-export) still wins.
        const mergedFinalExportAssetId = full.videoProject.finalExportAssetId ?? state.finalExportAssetId;
        // Keep a client-side in-flight export through a stale full-load: the
        // connect-time reconcile can resolve AFTER the POST /export optimistic
        // setExportJob, and `active_jobs` only ever carries in-flight exports —
        // a payload without one and without a NEW final asset simply predates
        // the POST. Nulling the job here disarmed the SSE-fallback poll and
        // stranded the header on "Exporting final MP4" when the event was missed.
        const hasNewFinal =
          full.videoProject.finalExportAssetId != null &&
          full.videoProject.finalExportAssetId !== state.finalExportAssetId;
        const keepClientExportJob =
          exportJob === null && state.exportJob != null && isInFlightJobStatus(state.exportJob.status) && !hasNewFinal;
        return {
          projectId: full.videoProject.id,
          graphRevision: full.videoProject.graphRevision,
          graphDirty: false,
          graphChangeVersion: 0,
          graphConflictRevision: null,
          nodes: full.nodes,
          edges: full.edges,
          generationByNode: mergedGenerationByNode,
          finalExportAssetId: mergedFinalExportAssetId,
          exportJob: keepClientExportJob ? state.exportJob : exportJob,
          comments: full.comments,
          qualityReports,
          exportStale: full.videoProject.exportStale,
          revisionReadyByComment: {},
          activeRevisionCommentId: null,
          selectedCommentId: null,
          // A full server load makes local state authoritative-consistent, so
          // any prior save-error is moot.
          saveError: false,
          // Drop a stale selection if that node no longer exists.
          selectedNodeId:
            state.selectedNodeId && full.nodes.some((n) => n.id === state.selectedNodeId) ? state.selectedNodeId : null,
        };
      });
    },

    flush: async () => {
      // Keep draining until the acknowledged snapshot includes edits made while
      // an earlier PUT was in flight. Switch/chat/run callers may otherwise
      // return after snapshot A and reset/send while a newer snapshot B is still
      // only waiting on the debounce timer.
      while (true) {
        const hadTimer = autosaveTimer !== null;
        if (autosaveTimer) {
          clearTimeout(autosaveTimer);
          autosaveTimer = null;
        }
        if (hadTimer) {
          // chainSave() returns the un-swallowed run — it rejects on failure.
          await chainSave();
        } else if (pendingSave) {
          // A debounce that already fired stored only the rejection-swallowed
          // tail. Drain it, then retry if the graph is still unsaved: that tail
          // reports an OLD attempt's outcome, so letting it fall straight
          // through to the latch below would reject without ever retrying.
          await pendingSave;
          if (get().graphDirty) await chainSave();
        } else if (get().graphDirty) {
          // Nothing of ours is in flight, but the graph is unsaved. A
          // `saveError` latched by an EARLIER attempt is not evidence that a
          // fresh attempt fails, so retry before honoring the latch below.
          //
          // Without this branch flush() threw on the stale latch having sent no
          // request at all. That is the normal resting state seconds after any
          // failed autosave (the debounce timer has nulled itself and the chain
          // has cleared `pendingSave`), so a single transient failure killed
          // Run and Export until a full page reload — and the "we'll retry"
          // copy the user was shown promised a retry that never happened.
          //
          // The guard below is deliberately preserved: it exists so Run/Export
          // never fire against a graph the server does not have. If this fresh
          // attempt also fails, chainSave() rejects and they stay blocked —
          // correctly, and now honestly.
          await chainSave();
        }
        if (get().saveError) throw new Error("video graph autosave failed");
        if (!get().graphDirty) return;
        await chainSave();
      }
    },

    reset: () => {
      saveEpoch += 1;
      if (autosaveTimer) {
        clearTimeout(autosaveTimer);
        autosaveTimer = null;
      }
      set({
        projectId: null,
        graphRevision: 0,
        graphDirty: false,
        graphChangeVersion: 0,
        graphConflictRevision: null,
        nodes: EMPTY_NODES,
        edges: EMPTY_EDGES,
        selectedNodeId: null,
        selectedCommentId: null,
        finalExportAssetId: null,
        exportJob: null,
        lastCompletedExportJobId: null,
        generationByNode: {},
        comments: EMPTY_COMMENTS,
        qualityReports: EMPTY_QUALITY_REPORTS,
        exportStale: false,
        revisionReadyByComment: {},
        activeRevisionCommentId: null,
        saveError: false,
      });
    },
  };
});

/** `true` iff the most recent graph autosave failed and is not yet re-saved. */
export const useSaveError = (): boolean => useVideoStudioStore((s) => s.saveError);

registerAuthenticatedStateReset("video-studio-store", () => {
  useVideoStudioStore.getState().reset();
});

/** Self-targeted selector: this node's generation state, defaulting to `pending`. */
export const useNodeGeneration = (nodeId: string | null | undefined): NodeGenerationState =>
  useVideoStudioStore((s) => (nodeId ? (s.generationByNode[nodeId] ?? PENDING_STATE) : PENDING_STATE));

/** Self-targeted selector: `true` iff this node has a generation job in flight. */
export const useIsNodeGenerating = (nodeId: string | null | undefined): boolean =>
  useVideoStudioStore((s) => isInFlightJobStatus(nodeId ? s.generationByNode[nodeId]?.status : undefined));

/** Self-targeted selector: the pending/ready revision for one comment, if any. */
export const useCommentRevision = (commentId: string | null | undefined): PendingRevision | undefined =>
  useVideoStudioStore((s) => (commentId ? s.revisionReadyByComment[commentId] : undefined));
