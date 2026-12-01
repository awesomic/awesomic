import "@xyflow/react/dist/style.css";
import {
  addEdge,
  applyEdgeChanges,
  Background,
  BackgroundVariant,
  type Connection,
  Controls,
  type EdgeChange,
  type IsValidConnection,
  MiniMap,
  type Node,
  type NodeChange,
  type OnConnectEnd,
  type OnConnectStart,
  type OnSelectionChangeParams,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
} from "@xyflow/react";
import { type DragEvent as ReactDragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { VideoGraphEdge, VideoGraphNode, VideoNodeType } from "../../api/video-studio";
import { DEFAULT_VIDEO_NODE_SECONDS } from "../../lib/video-duration-settings";
import { useVideoStudioStore } from "../../stores/video-studio-store";
import { uuid } from "../../utils/uuid";
import { ClipSequenceIcon, ImageGenerationIcon, ImageInputIcon, TextInputIcon, VideoGenerationIcon } from "../icons";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import {
  type ConnectionContext,
  canConnect,
  isHandlePairCompatible,
  isTargetHandleCompatible,
  NODE_OUTPUT,
} from "./canvas-connection";
import {
  connectionDisplayLabel,
  type KeyboardConnectionOption,
  keyboardConnectionOptions,
  videoNodeDisplayName,
} from "./keyboard-connections";
import { hasIncomingHandle } from "./nodes/mode-from-inputs";
import { nodeTypes } from "./nodes/node-types";
import { defaultEdgeFor, edgeTypes, type StudioEdge } from "./studio-edge";
import { VideoStudioConnectionMenu } from "./VideoStudioConnectionMenu";

const ADD_NODE_PRESETS: ReadonlyArray<{ type: VideoNodeType; label: string; Icon: typeof TextInputIcon }> = [
  { type: "text_input", label: "Text", Icon: TextInputIcon },
  { type: "image_input", label: "Image", Icon: ImageInputIcon },
  { type: "image_generation", label: "Image gen", Icon: ImageGenerationIcon },
  { type: "video_generation", label: "Video gen", Icon: VideoGenerationIcon },
  { type: "clip_sequence", label: "Sequence", Icon: ClipSequenceIcon },
];

const DRAG_MIME = "application/x-video-studio-node";
const FIT_VIEW_OPTIONS = { padding: 0.2, maxZoom: 1, minZoom: 0.2 };
const SNAP_GRID: [number, number] = [16, 16];
const DELETE_KEY_CODE = ["Backspace", "Delete"];
// React Flow Pro subscription covers attribution removal — keep the canvas chrome-free.
const PRO_OPTIONS = { hideAttribution: true };

function nodeAccessibleLabel(node: VideoGraphNode, generationStatus?: string): string {
  const status = generationStatus ? ` Status: ${generationStatus}.` : "";
  return `${videoNodeDisplayName(node)} node.${status}`;
}

function defaultNodeConfig(nodeType: VideoNodeType): Record<string, unknown> {
  if (nodeType === "video_generation") return { seconds: DEFAULT_VIDEO_NODE_SECONDS };
  return {};
}

export interface NodeUploadStatus {
  uploading: boolean;
  error: string | null;
}

export interface VideoStudioCanvasProps {
  projectId: string;
  /** Re-fit after a task-side tab reveals a canvas that mounted while hidden. */
  active?: boolean;
  /** Per-node upload state — drives the ImageInputNode spinner + inline error. */
  uploadStateByNode?: Record<string, NodeUploadStatus>;
  /** Forwarded to image/video-generation node `Run` controls. */
  onRun: (nodeId: string) => void;
  /** Forwarded to image-input nodes — the page owns the upload flow. */
  onUpload: (nodeId: string, file: File) => void;
  /** Clears the per-node upload error so the user can retry. */
  onRetryUpload?: (nodeId: string) => void;
  /** Forwarded to clip_sequence nodes — the page persists order. */
  onReorder: (nodeId: string, clipAssetIds: string[]) => void;
  /** Opens the agent storyboard guide. Graph creation still happens from chat/tool handoff. */
  onOpenAgentStoryboard?: (() => void) | undefined;
  className?: string;
}

interface NodeRenderData {
  projectId: string;
  title?: string | undefined;
  hasPrompt?: boolean | undefined;
  hasEmbeddedPrompt?: boolean | undefined;
  hasReference?: boolean | undefined;
  hasFirstFrame?: boolean | undefined;
  hasLastFrame?: boolean | undefined;
  outputConnected?: boolean | undefined;
  inputConnected?: boolean | undefined;
  model?: string | undefined;
  seconds?: number | undefined;
  prompt?: string | undefined;
  assetId?: string | null | undefined;
  assetLabel?: string | null | undefined;
  uploading?: boolean | undefined;
  error?: string | null | undefined;
  clips?: ReadonlyArray<{ assetId: string; label?: string }> | undefined;
  onRun?: (() => void) | undefined;
  onConfigChange?: ((patch: Record<string, unknown>) => void) | undefined;
  onUpload?: ((file: File) => void) | undefined;
  onRetryUpload?: (() => void) | undefined;
  onPromptChange?: ((next: string) => void) | undefined;
  onReorder?: ((clipAssetIds: string[]) => void) | undefined;
  // Index signature required by @xyflow/react's `Node<TData>` constraint.
  [key: string]: unknown;
}

type RFNode = Node<NodeRenderData, VideoNodeType>;
type RFEdge = StudioEdge;

function toRFEdge(e: VideoGraphEdge, pulse: boolean, nodes: readonly VideoGraphNode[]): RFEdge {
  return defaultEdgeFor<RFEdge>({
    id: e.id,
    source: e.sourceNodeId,
    target: e.targetNodeId,
    sourceHandle: e.sourceHandle,
    targetHandle: e.targetHandle,
    data: { pulse, cutLabel: connectionDisplayLabel(e, nodes) },
  });
}

function rfEdgesToStoreEdges(view: RFEdge[]): VideoGraphEdge[] {
  return view.map((e) => ({
    id: e.id,
    sourceNodeId: e.source,
    sourceHandle: e.sourceHandle ?? "out",
    targetNodeId: e.target,
    targetHandle: e.targetHandle ?? "in",
  }));
}

function computeNodeData(
  node: VideoGraphNode,
  edges: readonly VideoGraphEdge[],
  projectId: string,
  uploadStateByNode: Record<string, NodeUploadStatus>,
  callbacks: {
    onRun: (nodeId: string) => void;
    onUpload: (nodeId: string, file: File) => void;
    onRetryUpload?: ((nodeId: string) => void) | undefined;
    onReorder: (nodeId: string, clipAssetIds: string[]) => void;
    onConfigChange: (nodeId: string, patch: Record<string, unknown>) => void;
  },
): NodeRenderData {
  const outputConnected = edges.some((e) => e.sourceNodeId === node.id);
  const cfg = node.config as Record<string, unknown>;
  switch (node.nodeType) {
    case "text_input":
      return {
        projectId,
        title: typeof cfg.title === "string" ? cfg.title : undefined,
        outputConnected,
        prompt: typeof cfg.prompt === "string" ? cfg.prompt : "",
        onPromptChange: (next) => callbacks.onConfigChange(node.id, { prompt: next }),
      };
    case "image_input": {
      const upload = uploadStateByNode[node.id];
      return {
        projectId,
        title: typeof cfg.title === "string" ? cfg.title : undefined,
        outputConnected,
        assetId: typeof cfg.assetId === "string" ? cfg.assetId : null,
        assetLabel: typeof cfg.assetLabel === "string" ? cfg.assetLabel : null,
        uploading: upload?.uploading,
        error: upload?.error ?? null,
        onUpload: (file) => callbacks.onUpload(node.id, file),
        onRetryUpload: callbacks.onRetryUpload ? () => callbacks.onRetryUpload?.(node.id) : undefined,
      };
    }
    case "image_generation":
      return {
        projectId,
        title: typeof cfg.title === "string" ? cfg.title : undefined,
        model: typeof cfg.model === "string" ? cfg.model : "",
        hasPrompt: hasIncomingHandle(edges, node.id, "prompt"),
        hasEmbeddedPrompt: typeof cfg.prompt === "string" && cfg.prompt.trim().length > 0,
        hasReference: hasIncomingHandle(edges, node.id, "reference"),
        outputConnected,
        onRun: () => callbacks.onRun(node.id),
      };
    case "video_generation":
      return {
        projectId,
        title: typeof cfg.title === "string" ? cfg.title : undefined,
        model: typeof cfg.model === "string" ? cfg.model : "",
        seconds: typeof cfg.seconds === "number" ? cfg.seconds : undefined,
        hasPrompt: hasIncomingHandle(edges, node.id, "prompt"),
        hasEmbeddedPrompt: typeof cfg.prompt === "string" && cfg.prompt.trim().length > 0,
        hasFirstFrame: hasIncomingHandle(edges, node.id, "first_frame") || hasIncomingHandle(edges, node.id, "image"),
        hasLastFrame: hasIncomingHandle(edges, node.id, "last_frame"),
        hasReference: hasIncomingHandle(edges, node.id, "reference"),
        outputConnected,
        onRun: () => callbacks.onRun(node.id),
        onConfigChange: (patch) => callbacks.onConfigChange(node.id, patch),
      };
    case "clip_sequence": {
      const rawClips = Array.isArray(cfg.clipAssetIds) ? (cfg.clipAssetIds as unknown[]) : [];
      const clips = rawClips.filter((c): c is string => typeof c === "string").map((assetId) => ({ assetId }));
      return {
        projectId,
        title: typeof cfg.title === "string" ? cfg.title : undefined,
        inputConnected: edges.some((e) => e.targetNodeId === node.id),
        clips,
        onReorder: (ids) => callbacks.onReorder(node.id, ids),
      };
    }
  }
}

const EMPTY_UPLOAD_STATE: Record<string, NodeUploadStatus> = {};

const RUNNING_STATUSES = new Set(["queued", "running", "polling"]);

function VideoStudioCanvasInner({
  projectId,
  active = true,
  uploadStateByNode = EMPTY_UPLOAD_STATE,
  onRun,
  onUpload,
  onRetryUpload,
  onReorder,
  onOpenAgentStoryboard,
  className,
}: VideoStudioCanvasProps) {
  const nodes = useVideoStudioStore((s) => s.nodes);
  const edges = useVideoStudioStore((s) => s.edges);
  const selectedNodeId = useVideoStudioStore((s) => s.selectedNodeId);
  const setGraph = useVideoStudioStore((s) => s.setGraph);
  const selectNode = useVideoStudioStore((s) => s.selectNode);
  const updateNodeConfig = useVideoStudioStore((s) => s.updateNodeConfig);
  const generationByNode = useVideoStudioStore((s) => s.generationByNode);

  // React Flow measures each node's DOM size and emits `dimensions` changes. In a
  // controlled graph we MUST retain them — otherwise every re-derived `rfNodes`
  // array ships nodes with no measured size, so RF reports "node not initialized"
  // (error #015) and re-measures endlessly, spinning StoreUpdater into a
  // "Maximum update depth" loop on the first store change (e.g. a clip reorder).
  // These sizes are ephemeral (never persisted) and fed back so nodes stay initialized.
  const [dimsById, setDimsById] = useState<Record<string, { width: number; height: number }>>({});

  const nodeTypeById = useMemo<Map<string, VideoNodeType>>(
    () => new Map(nodes.map((n) => [n.id, n.nodeType])),
    [nodes],
  );
  const selectedNode = useMemo(
    () => (selectedNodeId ? (nodes.find((node) => node.id === selectedNodeId) ?? null) : null),
    [nodes, selectedNodeId],
  );
  const connectionOptions = useMemo(
    () => (selectedNodeId ? keyboardConnectionOptions(selectedNodeId, nodes, edges) : []),
    [edges, nodes, selectedNodeId],
  );

  const rfNodes = useMemo<RFNode[]>(() => {
    const callbacks = { onRun, onUpload, onRetryUpload, onReorder, onConfigChange: updateNodeConfig };
    return nodes.map((n) => {
      const measured = dimsById[n.id];
      return {
        id: n.id,
        type: n.nodeType,
        position: { x: Number(n.position.x ?? 0), y: Number(n.position.y ?? 0) },
        data: computeNodeData(n, edges, projectId, uploadStateByNode, callbacks),
        selected: selectedNodeId === n.id,
        ariaLabel: nodeAccessibleLabel(n, generationByNode[n.id]?.status),
        // Feed back the measured size so RF treats the node as initialized (error #015).
        ...(measured ? { measured, width: measured.width, height: measured.height } : {}),
      };
    });
  }, [
    nodes,
    edges,
    projectId,
    uploadStateByNode,
    dimsById,
    onRun,
    onUpload,
    onRetryUpload,
    onReorder,
    updateNodeConfig,
    selectedNodeId,
    generationByNode,
  ]);

  const rfEdges = useMemo<RFEdge[]>(
    () =>
      edges.map((e) => {
        const targetStatus = generationByNode[e.targetNodeId]?.status;
        return toRFEdge(e, targetStatus !== undefined && RUNNING_STATUSES.has(targetStatus), nodes);
      }),
    [edges, generationByNode, nodes],
  );

  const handleNodesChange = useCallback(
    (changes: NodeChange<RFNode>[]) => {
      // Persist only position drags + removals to the store. `dimensions` are
      // RF's measured sizes — retained locally (so nodes stay initialized, error
      // #015) but never written to the store. No-op position echoes (RF re-emits
      // the current position when fed freshly-derived node objects each render)
      // are dropped, otherwise the write-back regenerates rfNodes → StoreUpdater
      // re-syncs → infinite "Maximum update depth" loop.
      let mutated = false;
      let nextNodes = nodes;
      let nextDims: Record<string, { width: number; height: number }> | null = null;
      for (const c of changes) {
        if (c.type === "position" && c.position) {
          const current = nextNodes.find((n) => n.id === c.id);
          if (!current || (current.position.x === c.position.x && current.position.y === c.position.y)) continue;
          const nextPos = { x: c.position.x, y: c.position.y };
          nextNodes = nextNodes.map((n) => (n.id === c.id ? { ...n, position: nextPos } : n));
          mutated = true;
        } else if (c.type === "remove") {
          nextNodes = nextNodes.filter((n) => n.id !== c.id);
          mutated = true;
        } else if (c.type === "dimensions" && c.dimensions) {
          // Round measured sizes before storing/comparing: ResizeObserver reports
          // sub-pixel values that jitter (e.g. 245.33 ↔ 245.34). Feeding those
          // back re-fires a `dimensions` change every frame → StoreUpdater
          // "Maximum update depth" loop. Integer dims converge.
          const source: Record<string, { width: number; height: number }> = nextDims ?? dimsById;
          const prev = source[c.id];
          const w = Math.round(c.dimensions.width);
          const h = Math.round(c.dimensions.height);
          if (!prev || prev.width !== w || prev.height !== h) {
            nextDims = { ...source, [c.id]: { width: w, height: h } };
          }
        }
      }
      if (nextDims) setDimsById(nextDims);
      if (mutated) setGraph(nextNodes, edges);
    },
    [nodes, edges, setGraph, dimsById],
  );

  const handleEdgesChange = useCallback(
    (changes: EdgeChange<RFEdge>[]) => {
      // Persist only structural edge changes (add/remove). Selection/other echoes
      // must not write back — that regenerates rfEdges and re-spins StoreUpdater.
      if (!changes.some((c) => c.type === "remove" || c.type === "add")) return;
      const nextView = applyEdgeChanges(changes, rfEdges);
      setGraph(nodes, rfEdgesToStoreEdges(nextView));
    },
    [rfEdges, nodes, setGraph],
  );

  const isValidConnection = useCallback<IsValidConnection<RFEdge>>(
    (conn) => {
      const ctx: ConnectionContext = { nodeTypeById, edges };
      return canConnect(
        {
          source: conn.source,
          target: conn.target,
          sourceHandle: conn.sourceHandle,
          targetHandle: conn.targetHandle,
        },
        ctx,
      );
    },
    [nodeTypeById, edges],
  );

  const handleConnect = useCallback(
    (conn: Connection) => {
      // Defence-in-depth — React Flow already gated on `isValidConnection`,
      // but a manual `addEdge` consumer would reach this path uncalled.
      if (!isValidConnection(conn)) return;
      const withId: RFEdge = defaultEdgeFor<RFEdge>({ ...conn, id: uuid(), data: {} });
      const nextView = addEdge(withId, rfEdges);

      // Wire-after-generate: connecting an ALREADY-completed video clip into a
      // sequence fires no job event, so without this the clip never joined the
      // sequence until a reload healed it. Optimistically place the source's
      // current clip into the target sequence (scene-keyed dedup) and mark it
      // curated, folded into the same setGraph so one autosave carries both. The
      // server's edge-connect append converges on the same id.
      let nextNodes = nodes;
      const sourceClip = conn.source
        ? (useVideoStudioStore.getState().generationByNode[conn.source]?.resultAssetId ?? null)
        : null;
      if (
        sourceClip &&
        conn.targetHandle === "clip" &&
        nodeTypeById.get(conn.source ?? "") === "video_generation" &&
        nodeTypeById.get(conn.target ?? "") === "clip_sequence"
      ) {
        nextNodes = nodes.map((n) => {
          if (n.id !== conn.target) return n;
          const cfg = n.config as Record<string, unknown>;
          const existing = Array.isArray(cfg.clipAssetIds)
            ? cfg.clipAssetIds.filter((x): x is string => typeof x === "string")
            : [];
          if (existing.includes(sourceClip)) return n;
          return { ...n, config: { ...cfg, clipAssetIds: [...existing, sourceClip], clipsCurated: true } };
        });
      }
      setGraph(nextNodes, rfEdgesToStoreEdges(nextView));
    },
    [rfEdges, nodes, isValidConnection, setGraph, nodeTypeById],
  );
  const handleKeyboardConnect = useCallback(
    (option: KeyboardConnectionOption) => {
      handleConnect({
        source: option.sourceNodeId,
        sourceHandle: option.sourceHandle,
        target: option.targetNodeId,
        targetHandle: option.targetHandle,
      });
    },
    [handleConnect],
  );

  const handleSelectionChange = useCallback(
    (params: OnSelectionChangeParams) => {
      // Mirror React Flow's selection authoritatively: an empty array (Escape /
      // deselect) must clear selectedNodeId, not be dropped. onPaneClick only
      // fires on canvas clicks, not keyboard Escape.
      selectNode(params.nodes[0]?.id ?? null);
    },
    [selectNode],
  );

  const handlePaneClick = useCallback(() => {
    selectNode(null);
  }, [selectNode]);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const rf = useReactFlow();

  useEffect(() => {
    if (!active || nodes.length === 0) return;
    let secondFrame = 0;
    const firstFrame = requestAnimationFrame(() => {
      secondFrame = requestAnimationFrame(() => {
        rf.fitView({ duration: 0, ...FIT_VIEW_OPTIONS });
      });
    });
    return () => {
      cancelAnimationFrame(firstFrame);
      if (secondFrame) cancelAnimationFrame(secondFrame);
    };
  }, [active, nodes.length, rf]);

  // Live-tinting target handles during a drag — set on connectStart, cleared
  // at connectEnd. Tracked in a ref so we can clean up the exact set of
  // elements we touched even if the DOM has changed shape.
  const tintedHandlesRef = useRef<HTMLElement[]>([]);
  const connectStartRef = useRef<{
    nodeId: string;
    handleId: string | null;
    handleType: "source" | "target" | null;
  } | null>(null);

  const clearHandleTint = useCallback(() => {
    for (const el of tintedHandlesRef.current) {
      el.removeAttribute("data-studio-handle-state");
    }
    tintedHandlesRef.current = [];
  }, []);

  const tintHandlesForSource = useCallback(
    (sourceNodeId: string) => {
      const srcType = nodeTypeById.get(sourceNodeId);
      if (!srcType) return;
      const sourceOutput = NODE_OUTPUT[srcType];
      if (sourceOutput === null) return;
      const root = wrapperRef.current;
      if (!root) return;
      const handles = Array.from(root.querySelectorAll<HTMLElement>(".react-flow__handle.target"));
      for (const h of handles) {
        const nodeEl = h.closest<HTMLElement>("[data-id]");
        const tgtId = nodeEl?.dataset.id;
        if (!tgtId || tgtId === sourceNodeId) continue;
        const tgtType = nodeTypeById.get(tgtId);
        if (!tgtType) continue;
        const compatible = isTargetHandleCompatible(srcType, tgtType, h.dataset.handleid ?? null);
        h.dataset.studioHandleState = compatible ? "ok" : "bad";
        tintedHandlesRef.current.push(h);
      }
    },
    [nodeTypeById],
  );

  const onConnectStart = useCallback<OnConnectStart>(
    (_event, params) => {
      if (!params.nodeId) return;
      connectStartRef.current = {
        nodeId: params.nodeId,
        handleId: params.handleId ?? null,
        handleType: params.handleType ?? null,
      };
      // Only tint while dragging from a source — the dominant interaction
      // and the only one the rest of the canvas validates downstream.
      if (params.handleType === "source") tintHandlesForSource(params.nodeId);
    },
    [tintHandlesForSource],
  );

  const onConnectEnd = useCallback<OnConnectEnd>(
    (event) => {
      clearHandleTint();
      const start = connectStartRef.current;
      connectStartRef.current = null;
      if (!start) return;
      // React Flow itself calls `onConnect` on a successful drop — we only
      // need to handle the rejected-drop case here. Find the target handle
      // element under the cursor; if it exists and we did NOT just commit,
      // flash it.
      const point = "clientX" in event ? { x: event.clientX, y: event.clientY } : null;
      if (!point) return;
      const el = document.elementFromPoint(point.x, point.y);
      const handleEl = el?.closest<HTMLElement>(".react-flow__handle.target");
      if (!handleEl) return;
      handleEl.classList.remove("studio-handle-reject");
      // Force a reflow so the animation re-triggers on consecutive bad drops.
      void handleEl.offsetWidth;
      handleEl.classList.add("studio-handle-reject");
      window.setTimeout(() => handleEl.classList.remove("studio-handle-reject"), 700);
    },
    [clearHandleTint],
  );

  const placeNodeAt = useCallback(
    (nodeType: VideoNodeType, flowPos?: { x: number; y: number }) => {
      let basePos: { x: number; y: number };
      if (flowPos) {
        basePos = { x: flowPos.x - 144, y: flowPos.y - 80 };
      } else if (nodes.length === 0) {
        basePos = { x: 0, y: 0 };
      } else {
        const rect = wrapperRef.current?.getBoundingClientRect();
        const screen = rect
          ? { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
          : { x: window.innerWidth / 2, y: window.innerHeight / 2 };
        const center = rf.screenToFlowPosition(screen);
        basePos = { x: center.x - 144, y: center.y - 80 };
      }
      const offset = flowPos ? 0 : nodes.length * 28;
      const now = new Date().toISOString();
      const newNode: VideoGraphNode = {
        id: uuid(),
        nodeType,
        position: { x: basePos.x + offset, y: basePos.y + offset },
        config: defaultNodeConfig(nodeType),
        createdAt: now,
        updatedAt: now,
      };

      // Auto-connect from the currently-selected node when the handles match.
      let nextEdges = edges;
      if (selectedNodeId && selectedNodeId !== newNode.id) {
        const srcType = nodeTypeById.get(selectedNodeId);
        if (srcType && isHandlePairCompatible(srcType, nodeType)) {
          const srcOutput = NODE_OUTPUT[srcType];
          if (srcOutput) {
            const targetHandle = inferIncomingHandle(nodeType, srcOutput);
            nextEdges = [
              ...edges,
              {
                id: uuid(),
                sourceNodeId: selectedNodeId,
                sourceHandle: "out",
                targetNodeId: newNode.id,
                targetHandle,
              },
            ];
          }
        }
      }

      setGraph([...nodes, newNode], nextEdges);
      selectNode(newNode.id);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          rf.fitView({ nodes: [{ id: newNode.id }], duration: 220, padding: 0.6, maxZoom: 1 });
        });
      });
    },
    [nodes, edges, selectedNodeId, nodeTypeById, setGraph, selectNode, rf],
  );

  const handleAddNode = useCallback((nodeType: VideoNodeType) => placeNodeAt(nodeType), [placeNodeAt]);

  const handleDragOver = useCallback((e: ReactDragEvent<HTMLDivElement>) => {
    if (e.dataTransfer.types.includes(DRAG_MIME)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
    }
  }, []);

  const handleDrop = useCallback(
    (e: ReactDragEvent<HTMLDivElement>) => {
      const raw = e.dataTransfer.getData(DRAG_MIME);
      if (!raw) return;
      e.preventDefault();
      const nodeType = raw as VideoNodeType;
      const flowPos = rf.screenToFlowPosition({ x: e.clientX, y: e.clientY });
      placeNodeAt(nodeType, flowPos);
    },
    [rf, placeNodeAt],
  );

  return (
    <div ref={wrapperRef} className={cn("relative", className)}>
      <ReactFlow<RFNode, RFEdge>
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={handleNodesChange}
        onEdgesChange={handleEdgesChange}
        onConnect={handleConnect}
        onConnectStart={onConnectStart}
        onConnectEnd={onConnectEnd}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        isValidConnection={isValidConnection}
        onSelectionChange={handleSelectionChange}
        onPaneClick={handlePaneClick}
        fitView
        fitViewOptions={FIT_VIEW_OPTIONS}
        minZoom={0.2}
        maxZoom={2}
        snapToGrid
        snapGrid={SNAP_GRID}
        deleteKeyCode={DELETE_KEY_CODE}
        proOptions={PRO_OPTIONS}
      >
        <Background variant={BackgroundVariant.Dots} gap={20} size={1.5} color="var(--color-canvas-dot)" />
        <Controls position="bottom-right" showInteractive={false} />
        <MiniMap pannable zoomable position="bottom-left" />
        {selectedNode ? (
          <Panel position="top-right" className="!m-3 flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => rf.fitView({ nodes: [{ id: selectedNode.id }], duration: 220, padding: 0.6, maxZoom: 1 })}
            >
              Fit selection
            </Button>
            <VideoStudioConnectionMenu
              selectedNode={selectedNode}
              options={connectionOptions}
              onConnect={handleKeyboardConnect}
            />
          </Panel>
        ) : null}
        <Panel
          position="top-left"
          className="!m-3 flex flex-col gap-1 rounded-lg border border-border bg-white p-1.5 shadow-soft"
        >
          <p className="px-1.5 pb-1 text-[10px] font-semibold uppercase tracking-wider text-text-muted">Add node</p>
          {ADD_NODE_PRESETS.map(({ type, label, Icon }) => (
            <button
              key={type}
              type="button"
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(DRAG_MIME, type);
                e.dataTransfer.effectAllowed = "move";
              }}
              onClick={() => handleAddNode(type)}
              className="flex cursor-grab items-center gap-2 rounded-md px-2 py-1 text-left text-xs font-medium text-text-secondary transition-colors hover:bg-surface hover:text-text-primary active:cursor-grabbing"
              title="Click to add, or drag onto the canvas"
            >
              <Icon className="size-4" />
              {label}
            </button>
          ))}
        </Panel>
      </ReactFlow>
      {nodes.length === 0 && <CanvasEmptyState onAdd={handleAddNode} onOpenAgentStoryboard={onOpenAgentStoryboard} />}
    </div>
  );
}

/**
 * Pick the matching incoming-handle name on the target type for a given
 * upstream port. Used by auto-connect; gracefully falls through to a sensible
 * default when the target has multiple compatible handles.
 */
function inferIncomingHandle(targetType: VideoNodeType, sourceOutput: "text" | "image" | "clip"): string {
  if (targetType === "image_generation") {
    return sourceOutput === "text" ? "prompt" : "reference";
  }
  if (targetType === "video_generation") {
    return sourceOutput === "text" ? "prompt" : "first_frame";
  }
  if (targetType === "clip_sequence") return "clip";
  return "in";
}

function CanvasEmptyState({
  onAdd,
  onOpenAgentStoryboard,
}: {
  onAdd: (type: VideoNodeType) => void;
  onOpenAgentStoryboard?: (() => void) | undefined;
}) {
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6">
      <div className="pointer-events-auto flex max-w-sm flex-col items-center gap-2 rounded-lg border border-dashed border-border bg-white/80 px-5 py-4 text-center shadow-sm backdrop-blur-sm">
        <p className="text-sm font-semibold text-text-primary">Start a video project</p>
        <p className="text-xs text-text-secondary">
          Build an AI storyboard from chat, or wire prompts and images manually.
        </p>
        <div className="flex gap-1.5 pt-1">
          {onOpenAgentStoryboard ? (
            <Button size="sm" onClick={onOpenAgentStoryboard}>
              <VideoGenerationIcon className="size-3.5" />
              AI Storyboard
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" onClick={() => onAdd("text_input")}>
            <TextInputIcon className="size-3.5" />
            Text input
          </Button>
          <Button size="sm" variant="secondary" onClick={() => onAdd("image_input")}>
            <ImageInputIcon className="size-3.5" />
            Image input
          </Button>
        </div>
      </div>
    </div>
  );
}

export function VideoStudioCanvas(props: VideoStudioCanvasProps) {
  return (
    <ReactFlowProvider>
      <VideoStudioCanvasInner {...props} />
    </ReactFlowProvider>
  );
}
