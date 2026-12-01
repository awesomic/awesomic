/**
 * Pure derivations for VideoStudioPage — kept here so the disabled-reason
 * and node-introspection logic stay unit-testable without React.
 */

import type { VideoAsset, VideoGraphNode } from "@/api/video-studio";

const EMBEDDED_COMPACT_WIDTH_PX = 720;

export function shouldUseCompactVideoStudio({
  isMobileViewport,
  embedded,
  containerWidth,
}: {
  isMobileViewport: boolean;
  embedded: boolean;
  containerWidth: number;
}): boolean {
  return (
    isMobileViewport ||
    (embedded && Number.isFinite(containerWidth) && containerWidth > 0 && containerWidth < EMBEDDED_COMPACT_WIDTH_PX)
  );
}

export function isVideoStudioShortcutInScope({
  active,
  compact,
  embedded,
  embeddedSurface,
  targetInBoundary,
}: {
  active: boolean;
  compact: boolean;
  embedded: boolean;
  embeddedSurface: "canvas" | "inspector";
  targetInBoundary: boolean;
}): boolean {
  return active && !compact && targetInBoundary && (!embedded || embeddedSurface === "canvas");
}

export interface ExportGateResult {
  canExport: boolean;
  disabledReason: string | null;
}

export type ExportFlowState = "needs_sequence" | "needs_clips" | "ready" | "exported_current" | "exported_stale";

export interface ExportFlowSummary {
  state: ExportFlowState;
  clipCount: number;
  label: string;
  helper: string;
  tone: "neutral" | "success" | "warning";
}

function sequenceClipIds(nodes: readonly VideoGraphNode[]): string[] {
  const sequence = nodes.find((n) => n.nodeType === "clip_sequence");
  const raw = sequence ? (sequence.config as { clipAssetIds?: unknown }).clipAssetIds : undefined;
  return Array.isArray(raw) ? raw.filter((c): c is string => typeof c === "string") : [];
}

function clipCountLabel(count: number): string {
  return `${count} ${count === 1 ? "clip" : "clips"}`;
}

/**
 * Gate the Export button on the canvas state. Export is allowed iff the graph
 * has at least one `clip_sequence` node AND that node carries at least one
 * `clipAssetIds[]` entry. We pick the first sequence — multiple sequences are
 * not modelled at the UI today.
 */
export function evaluateExportGate(nodes: readonly VideoGraphNode[]): ExportGateResult {
  const sequence = nodes.find((n) => n.nodeType === "clip_sequence");
  if (!sequence) {
    return { canExport: false, disabledReason: "Add a clip sequence node to export." };
  }
  const clips = sequenceClipIds(nodes);
  if (clips.length === 0) {
    return { canExport: false, disabledReason: "Connect at least one generated clip to export." };
  }
  return { canExport: true, disabledReason: null };
}

export function summarizeExportFlow(args: {
  nodes: readonly VideoGraphNode[];
  finalExportAssetId: string | null | undefined;
  exportStale: boolean;
}): ExportFlowSummary {
  const sequence = args.nodes.find((n) => n.nodeType === "clip_sequence");
  if (!sequence) {
    return {
      state: "needs_sequence",
      clipCount: 0,
      label: "Add sequence",
      helper: "Create a clip sequence node to define the final export order.",
      tone: "neutral",
    };
  }

  const clipCount = sequenceClipIds(args.nodes).length;
  if (clipCount === 0) {
    return {
      state: "needs_clips",
      clipCount,
      label: "No clips in sequence",
      helper: "Connect generated video clips to the sequence before exporting.",
      tone: "neutral",
    };
  }

  if (args.finalExportAssetId && args.exportStale) {
    return {
      state: "exported_stale",
      clipCount,
      label: "Re-export needed",
      helper: `${clipCountLabel(clipCount)} changed since the final MP4 was created.`,
      tone: "warning",
    };
  }

  if (args.finalExportAssetId) {
    return {
      state: "exported_current",
      clipCount,
      label: "Final MP4 current",
      helper: `${clipCountLabel(clipCount)} assembled into the current downloadable file.`,
      tone: "success",
    };
  }

  return {
    state: "ready",
    clipCount,
    label: `${clipCountLabel(clipCount)} ready`,
    helper: "Export will combine the sequence into one playable MP4.",
    tone: "success",
  };
}

export interface PlayerClipRef {
  id: string;
  label?: string;
}

/**
 * Ordered, de-duped clip list for the preview strip — the clips actually in the
 * `clip_sequence` (the timeline that Export assembles), NOT every clip ever
 * generated. A node can be Run/retried many times, minting a fresh
 * `generated_clip` asset each time; only the ones wired into the sequence belong
 * on the strip. The `video_job_completed` SSE keeps `clipAssetIds` live, so a
 * clip generated this session appears without a reload. Labels come from the
 * asset metadata when present (a clip generated this session may not be in
 * `assets` yet — it still shows, just without a label until the next load).
 */
export function derivePlayerClips(nodes: readonly VideoGraphNode[], assets: readonly VideoAsset[]): PlayerClipRef[] {
  const sequence = nodes.find((n) => n.nodeType === "clip_sequence");
  const raw = sequence ? (sequence.config as { clipAssetIds?: unknown }).clipAssetIds : undefined;
  const ids = Array.isArray(raw) ? raw.filter((c): c is string => typeof c === "string") : [];

  const labelById = new Map<string, string>();
  for (const a of assets) {
    if (a.kind === "generated_clip" && typeof a.metadata?.label === "string") labelById.set(a.id, a.metadata.label);
  }

  const seen = new Set<string>();
  const clips: PlayerClipRef[] = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    const label = labelById.get(id);
    clips.push(label !== undefined ? { id, label } : { id });
  }
  return clips;
}

/**
 * Compute the clip_sequence's `clipAssetIds` after a scene picks `newAssetId` as
 * its take. Replaces the entry the scene already contributes (matched by its
 * producing node via `nodeByAsset`) in place, or appends if the scene isn't in
 * the sequence yet. Pure so "Use a take" can SET the order directly (the
 * reliable reorder path) instead of the swap route, which 400s when the client's
 * sequence view drifts from the server's.
 */
export function setSceneClip(args: {
  clipAssetIds: readonly string[];
  nodeByAsset: ReadonlyMap<string, string | null>;
  sceneNodeId: string;
  newAssetId: string;
}): string[] {
  const { clipAssetIds, nodeByAsset, sceneNodeId, newAssetId } = args;
  if (!clipAssetIds.some((id) => nodeByAsset.get(id) === sceneNodeId)) {
    return [...clipAssetIds, newAssetId];
  }
  // Replace the FIRST entry produced by this scene and drop any further stale
  // takes of the same scene — collapses a pre-existing duplicate into one.
  const next: string[] = [];
  let placed = false;
  for (const id of clipAssetIds) {
    if (nodeByAsset.get(id) === sceneNodeId) {
      if (!placed) {
        next.push(newAssetId);
        placed = true;
      }
      continue;
    }
    next.push(id);
  }
  return next;
}

export function resolveInitialVideoStudioSelection(
  nodes: readonly VideoGraphNode[],
  searchParams: URLSearchParams,
): string | null {
  const explicitNodeId = searchParams.get("focus_node") ?? searchParams.get("focusNode") ?? searchParams.get("shot");
  if (explicitNodeId && nodes.some((node) => node.id === explicitNodeId)) return explicitNodeId;
  if (searchParams.get("select") === "clip_sequence") {
    return nodes.find((node) => node.nodeType === "clip_sequence")?.id ?? null;
  }
  return null;
}
