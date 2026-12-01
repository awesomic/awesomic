import type { ReactElement, ReactNode } from "react";
import { cn } from "@/components/ui/cn";

/**
 * Lays its children out at `width`×`height` CSS px and shows them at `scale`,
 * occupying exactly the scaled footprint so a flex parent centers it.
 *
 * Use this, never CSS `zoom`, to shrink anything that contains an iframe:
 * WebKit (Safari, the iOS app) applies `zoom` to an iframe's painted frame a
 * second time while its document still lays out at full size, so on an iPhone
 * the page shrank into a narrow strip in the corner. A transform scales layout
 * and paint once in every engine.
 */
export function ScaledBox({
  width,
  height,
  scale,
  className,
  children,
}: {
  width: number;
  height: number;
  scale: number;
  className?: string | undefined;
  children: ReactNode;
}): ReactElement {
  return (
    <div
      className={cn("relative shrink-0 overflow-hidden", className)}
      style={{ width: `${width * scale}px`, height: `${height * scale}px` }}
    >
      <div
        className="absolute top-0 left-0"
        style={{
          width: `${width}px`,
          height: `${height}px`,
          transform: scale === 1 ? undefined : `scale(${scale})`,
          transformOrigin: "top left",
        }}
      >
        {children}
      </div>
    </div>
  );
}
