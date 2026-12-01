import { BaseEdge, type Edge, EdgeLabelRenderer, type EdgeProps, type EdgeTypes, getBezierPath } from "@xyflow/react";
import { Scissors } from "lucide-react";
import { memo, useState } from "react";
import { useVideoStudioStore } from "../../stores/video-studio-store";
import { cn } from "../ui/cn";

/**
 * Per-edge extras the canvas stamps on. `pulse` is wired by callers to flag
 * edges feeding a node whose generation is currently running — the canvas
 * derives it from the live `generationByNode` map.
 */
export interface StudioEdgeData {
  pulse?: boolean;
  cutLabel?: string;
  // Index signature required by @xyflow/react's `Edge<TData>` constraint.
  [key: string]: unknown;
}

export type StudioEdge = Edge<StudioEdgeData, "studio">;

const STUDIO_EDGE_TYPE = "studio" as const;

/** Stamp the default edge type + style on a `RFEdge`-shaped edge object. */
export function defaultEdgeFor<T extends { id: string }>(edge: T): T & { type: typeof STUDIO_EDGE_TYPE } {
  return { ...edge, type: STUDIO_EDGE_TYPE };
}

function StudioEdgeImpl({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  markerEnd,
  style,
  data,
  selected,
}: EdgeProps<StudioEdge>) {
  const deleteEdge = useVideoStudioStore((s) => s.deleteEdge);
  const [hovered, setHovered] = useState(false);
  const [edgePath, labelX, labelY] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
  });

  const pulse = data?.pulse === true;
  const showCutControl = selected || hovered;

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        {...(markerEnd !== undefined && { markerEnd })}
        style={{
          stroke: showCutControl ? "var(--color-accent)" : "var(--color-border-strong)",
          strokeWidth: showCutControl || pulse ? 2 : 1.5,
          transition: "stroke 120ms ease-out, stroke-width 120ms ease-out",
          ...style,
        }}
        interactionWidth={20}
      />
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={28}
        className="react-flow__edge-interaction"
        style={{ cursor: "default", pointerEvents: "stroke" }}
        onPointerEnter={() => setHovered(true)}
        onPointerLeave={() => setHovered(false)}
      />
      {/* Animated dash on top — only when this edge feeds a running node. */}
      {pulse && (
        <path
          d={edgePath}
          fill="none"
          stroke="var(--color-running)"
          strokeWidth={2}
          strokeDasharray="6 6"
          className="studio-edge-pulse"
          style={{ pointerEvents: "none" }}
        />
      )}
      {/* Hover-only cut chip; rendered in the EdgeLabelRenderer so it is
          screen-pinned and not clipped by SVG bounds. The chip is invisible
          until the user hovers the wire/chip or the edge is selected. */}
      <EdgeLabelRenderer>
        <button
          type="button"
          aria-label={`Disconnect ${data?.cutLabel ?? "connected video nodes"}`}
          title={`Disconnect ${data?.cutLabel ?? "connected video nodes"}`}
          onPointerEnter={() => setHovered(true)}
          onPointerLeave={() => setHovered(false)}
          onClick={(e) => {
            e.stopPropagation();
            deleteEdge(id);
          }}
          style={{ transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`, pointerEvents: "all" }}
          className={cn(
            "nodrag nopan absolute grid size-7 place-items-center rounded-full border border-border bg-white text-text-secondary shadow-soft",
            "transition-all hover:border-error hover:text-error focus-visible:border-error focus-visible:text-error focus-visible:opacity-100",
            showCutControl ? "scale-100 opacity-100" : "scale-75 opacity-0",
          )}
        >
          <Scissors className="size-3.5" aria-hidden="true" />
        </button>
      </EdgeLabelRenderer>
    </>
  );
}

export const StudioEdge = memo(StudioEdgeImpl);

export const edgeTypes: EdgeTypes = { [STUDIO_EDGE_TYPE]: StudioEdge };
