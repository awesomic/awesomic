import { memo } from "react";
import { usePreviewStore } from "@/stores/preview-store";

interface DotGridProps {
  transform?: { x: number; y: number; zoom: number } | undefined;
}

/**
 * Infinite-canvas dot-grid background. Adapts gap density to zoom so the
 * grid stays visible at extreme zoom levels without moiré at high zoom.
 */
export const DotGrid = memo(function DotGrid({ transform }: DotGridProps) {
  const storeX = usePreviewStore((s) => s.canvasX);
  const storeY = usePreviewStore((s) => s.canvasY);
  const storeZoom = usePreviewStore((s) => s.zoom);
  const x = transform?.x ?? storeX;
  const y = transform?.y ?? storeY;
  const zoom = transform?.zoom ?? storeZoom;
  const baseGap = 24;
  const dotSize = 2;
  // At very small zoom we need fewer dots, not a denser pattern.
  const minZoom = 0.1;
  const boundedZoom = Math.max(zoom, minZoom);
  const densityAdjustedGap = baseGap * (boundedZoom < 1 ? 1 / Math.sqrt(boundedZoom) : boundedZoom);
  const effectiveGap = Math.max(20, Math.min(96, densityAdjustedGap));

  const ox = ((x % effectiveGap) + effectiveGap) % effectiveGap;
  const oy = ((y % effectiveGap) + effectiveGap) % effectiveGap;

  return (
    <div
      className="absolute inset-0 pointer-events-none"
      style={{
        backgroundImage: `radial-gradient(circle, var(--color-canvas-dot) ${dotSize}px, transparent ${dotSize}px)`,
        backgroundSize: `${effectiveGap}px ${effectiveGap}px`,
        backgroundPosition: `${ox}px ${oy}px`,
      }}
    />
  );
});
