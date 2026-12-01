import { type Node, type NodeProps, Position } from "@xyflow/react";
import { memo, useCallback } from "react";
import { videoAssetUrl } from "../../../api/video-studio";
import { ChevronDownIcon, ChevronRightIcon, ClipSequenceIcon, TrashIcon } from "../../icons";
import { Button } from "../../ui/button";
import { NodeCard } from "./NodeCard";

export interface ClipSequenceClip {
  /** Stable asset id — also the upstream `video_generation` output. */
  assetId: string;
  /** Optional caption shown in the row (e.g. "Scene 1 · 4s"). */
  label?: string;
}

export interface ClipSequenceNodeData {
  projectId: string;
  title?: string;
  /** Persisted clip order; first item plays first. */
  clips: readonly ClipSequenceClip[];
  /** True when any upstream clip handle is wired (drives handle dot state). */
  inputConnected: boolean;
  onReorder?: (clipAssetIds: string[]) => void;
  // Index signature required by @xyflow/react's `Node<TData>` constraint.
  [key: string]: unknown;
}

type ClipSequenceNodeKind = Node<ClipSequenceNodeData, "clip_sequence">;

function ClipSequenceNodeImpl({ data: d, selected }: NodeProps<ClipSequenceNodeKind>) {
  const move = useCallback(
    (index: number, dir: -1 | 1) => {
      const next = index + dir;
      if (next < 0 || next >= d.clips.length) return;
      const reordered = d.clips.map((c) => c.assetId);
      const a = reordered[index];
      const b = reordered[next];
      if (a === undefined || b === undefined) return;
      reordered[index] = b;
      reordered[next] = a;
      d.onReorder?.(reordered);
    },
    [d.clips, d.onReorder],
  );

  const remove = useCallback(
    (assetId: string) => {
      d.onReorder?.(d.clips.filter((c) => c.assetId !== assetId).map((c) => c.assetId));
    },
    [d.clips, d.onReorder],
  );
  const clipCount = d.clips.length;
  const emptyMessage = d.inputConnected
    ? "Run connected video nodes. Scenes will appear here in final export order."
    : "Connect video generators to choose the final scene order.";

  return (
    <NodeCard
      Icon={ClipSequenceIcon}
      title={d.title || "Clip sequence"}
      selected={selected}
      targets={[{ id: "clip", position: Position.Left, connected: d.inputConnected, label: "Clip input" }]}
    >
      {clipCount === 0 ? (
        <div className="flex aspect-video w-full items-center justify-center rounded-md border border-dashed border-border bg-surface px-3 text-center text-xs leading-snug text-text-muted">
          {emptyMessage}
        </div>
      ) : (
        <div className="nodrag flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-text-primary">Scene order</span>
            <span className="rounded-full bg-white px-2 py-0.5 font-medium text-text-muted">
              {clipCount} {clipCount === 1 ? "scene" : "scenes"}
            </span>
          </div>
          <ol className="flex flex-col gap-1.5">
            {d.clips.map((clip, index) => (
              <li
                key={clip.assetId}
                className="flex items-center gap-1.5 rounded-md border border-border bg-surface p-1.5"
              >
                <span className="w-5 text-center text-[11px] font-medium tabular-nums text-text-muted">
                  {index + 1}
                </span>
                <video
                  src={videoAssetUrl(d.projectId, clip.assetId)}
                  muted
                  loop
                  playsInline
                  preload="metadata"
                  className="aspect-video h-10 shrink-0 rounded bg-black object-cover"
                />
                <span className="min-w-0 flex-1 truncate text-[11px] text-text-secondary">
                  {clip.label ?? `Scene ${index + 1}`}
                </span>
                <Button
                  aria-label={`Move scene ${index + 1} up`}
                  size="icon-xs"
                  variant="ghost"
                  disabled={index === 0}
                  onClick={() => move(index, -1)}
                >
                  <ChevronDownIcon className="size-3.5 rotate-180" />
                </Button>
                <Button
                  aria-label={`Move scene ${index + 1} down`}
                  size="icon-xs"
                  variant="ghost"
                  disabled={index === d.clips.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ChevronDownIcon className="size-3.5" />
                </Button>
                <Button
                  aria-label={`Remove scene ${index + 1}`}
                  size="icon-xs"
                  variant="ghost"
                  onClick={() => remove(clip.assetId)}
                >
                  <TrashIcon className="size-3.5" />
                </Button>
              </li>
            ))}
          </ol>
        </div>
      )}
      <p className="flex items-center gap-1 text-xs text-text-muted">
        <ChevronRightIcon className="size-3" />
        {clipCount > 0 ? "Export renders this scene order into one MP4" : "Add at least one scene before export"}
      </p>
    </NodeCard>
  );
}

export const ClipSequenceNode = memo(ClipSequenceNodeImpl);
