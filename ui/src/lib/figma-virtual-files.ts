import type { ProjectFile } from "@/api/files";

/**
 * Virtualizes a Figma-source `project_files` row into one synthetic
 * ProjectFile per cached frame so each frame becomes its own canvas tile.
 *
 * Stays UI-only: no DB write, no round-trip. Virtual metadata uses camelCase
 * because it never crosses the API boundary (api/case.ts only runs on `request()`).
 *
 * Drag of a virtual tile is intentionally a no-op (no `canvas_items` row
 * exists for the synthetic id); FileLayer skips wiring drag for these. If
 * users later need per-frame drag persistence, migrate to real
 * `project_files` rows (Option B in the Phase 4 handoff doc).
 */

const FRAME_ID_SEPARATOR = "__";

export interface FigmaFrameVirtualMeta {
  source: "figma_frame";
  parentFileId: string;
  fileKey: string;
  /** Raw Figma node id, e.g. "1:2" — used for the agent's figma_export_frame tool. */
  nodeId: string;
  /** URL-safe form (":" → "-"), e.g. "1-2" — matches disk-store filename + preview route. */
  nodeIdSafe: string;
  /** Set by Figma /v1/files when a per-node thumbnail exists; null otherwise. */
  thumbnailUrl: string | null;
  frameName: string;
  framePath: string;
}

export function safeFigmaNodeId(nodeId: string): string {
  return nodeId.replace(/:/g, "-");
}

export function buildFigmaFrameTileId(parentFileId: string, nodeId: string): string {
  return `${parentFileId}${FRAME_ID_SEPARATOR}${safeFigmaNodeId(nodeId)}`;
}

export function isVirtualFigmaFrame(file: ProjectFile): boolean {
  const md = file.metadata as Record<string, unknown> | null;
  return !!md && md.source === "figma_frame";
}

export function readFigmaFrameVirtualMeta(file: ProjectFile): FigmaFrameVirtualMeta | null {
  if (!isVirtualFigmaFrame(file)) return null;
  return file.metadata as unknown as FigmaFrameVirtualMeta;
}

interface IncomingFigmaFrame {
  id?: unknown;
  name?: unknown;
  path?: unknown;
  thumbnailUrl?: unknown;
}

function isFigmaFileWithFrames(file: ProjectFile): boolean {
  const md = file.metadata as Record<string, unknown> | null;
  if (!md || md.source !== "figma") return false;
  return Array.isArray(md.frames) && (md.frames as unknown[]).length > 0;
}

export function expandFigmaFrames(files: ProjectFile[]): ProjectFile[] {
  const expanded: ProjectFile[] = [];
  for (const file of files) {
    if (!isFigmaFileWithFrames(file)) {
      expanded.push(file);
      continue;
    }
    const md = file.metadata as Record<string, unknown>;
    const fileKey =
      typeof md.fileKey === "string" ? md.fileKey : typeof md.file_key === "string" ? (md.file_key as string) : null;
    if (!fileKey) {
      expanded.push(file);
      continue;
    }
    const rawFrames = md.frames as IncomingFigmaFrame[];
    for (const frame of rawFrames) {
      if (!frame || typeof frame.id !== "string" || typeof frame.name !== "string") continue;
      const nodeId = frame.id;
      const nodeIdSafe = safeFigmaNodeId(nodeId);
      const virtualMeta: FigmaFrameVirtualMeta = {
        source: "figma_frame",
        parentFileId: file.id,
        fileKey,
        nodeId,
        nodeIdSafe,
        thumbnailUrl: typeof frame.thumbnailUrl === "string" ? frame.thumbnailUrl : null,
        frameName: frame.name,
        framePath: typeof frame.path === "string" ? frame.path : frame.name,
      };
      expanded.push({
        ...file,
        id: buildFigmaFrameTileId(file.id, nodeId),
        kind: "link",
        name: frame.name,
        externalUrl: null,
        metadata: virtualMeta as unknown as Record<string, unknown>,
      });
    }
  }
  return expanded;
}
