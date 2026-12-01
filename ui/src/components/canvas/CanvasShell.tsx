import type { MouseEventHandler, PointerEventHandler, ReactNode, RefObject } from "react";
import { DotGrid } from "./DotGrid";

/**
 * Infinite canvas container — owns the pointer/pan/zoom handlers and the dot
 * grid background. Extracted from `ArtifactCanvas.tsx` (T0.3) so Sprint 2's
 * `ProjectCanvas` can reuse the exact same surface shell; any future
 * canvas-scoped affordance (minimap slot, lasso primitive) lands here so both
 * consumers get it without divergence.
 *
 * Dumb-UI by design: takes the container ref + already-bound pointer handlers
 * and renders. No store reads. Children are the transformable surface(s).
 */
export interface CanvasShellProps {
  containerRef: RefObject<HTMLDivElement | null>;
  onPointerDown: PointerEventHandler<HTMLDivElement>;
  onPointerMove: PointerEventHandler<HTMLDivElement>;
  onPointerUp: PointerEventHandler<HTMLDivElement>;
  gridTransform?: { x: number; y: number; zoom: number } | undefined;
  /** Only wire when a double-click should reset the view (e.g. an artifact is visible). */
  onDoubleClick?: MouseEventHandler<HTMLDivElement> | undefined;
  /** Render the dot-grid background. Defaults to true; the Finder-style Files tab disables it. */
  showGrid?: boolean;
  /** When true the container scrolls its content (Finder-style folder) instead
   *  of clipping it for an infinite pan/zoom canvas. Defaults to false. */
  scrollable?: boolean;
  children: ReactNode;
}

export function CanvasShell({
  containerRef,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  gridTransform,
  onDoubleClick,
  showGrid = true,
  scrollable = false,
  children,
}: CanvasShellProps) {
  return (
    <div
      ref={containerRef}
      className={scrollable ? "absolute inset-0 overflow-auto" : "absolute inset-0 overflow-hidden"}
      style={scrollable ? undefined : { touchAction: "none" }}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onDoubleClick={onDoubleClick}
    >
      {showGrid && <DotGrid transform={gridTransform} />}
      {children}
    </div>
  );
}
