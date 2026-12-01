import { cn } from "@/components/ui/cn";

/**
 * Raster preview mold (design-2 §8.1). Used for images, video posters, and
 * generated artifacts. Fills the container; filename surfaces only on hover
 * so the pixels stay the hero. 5% warm overlay keeps user-supplied photos
 * in harmony with the warm-dark canvas (FINAL-PLAN §4.2.3 + §4.6.2).
 */

export interface RasterProps {
  src: string;
  alt: string;
  /** Rendered on hover inside a gradient scrim. Omit to suppress the overlay. */
  filename?: string;
  fit?: "cover" | "contain";
  showTint?: boolean;
  /** Card lift-on-hover shadow. Right for grid/folder tiles; OFF in the preview
   *  modal, where the shadow falls in the gap between the image and the popup
   *  frame and reads as grey side bars on hover. */
  hoverShadow?: boolean;
  className?: string;
}

export function Raster({
  src,
  alt,
  filename,
  fit = "cover",
  showTint = true,
  hoverShadow = true,
  className,
}: RasterProps) {
  return (
    <figure
      className={cn(
        "group relative overflow-hidden rounded-md border border-border bg-card",
        hoverShadow && "transition-shadow duration-150 hover:shadow-hover",
        className,
      )}
    >
      <img
        src={src}
        alt={alt}
        className={cn("block h-full w-full", fit === "contain" ? "object-contain" : "object-cover")}
        loading="lazy"
        draggable={false}
      />
      {/* Warm harmonising tint; prevents Pinterest-scrape look (FINAL-PLAN §4.6.2). */}
      {showTint && <span className="pointer-events-none absolute inset-0 bg-foreground/[0.05]" aria-hidden="true" />}
      {filename && (
        <figcaption
          className={cn(
            "pointer-events-none absolute inset-x-0 bottom-0 truncate px-2 py-1.5 text-xs text-foreground",
            "translate-y-full opacity-0 transition-all duration-150",
            "group-hover:translate-y-0 group-hover:opacity-100",
            "bg-gradient-to-t from-primary/80 to-transparent",
          )}
        >
          {filename}
        </figcaption>
      )}
    </figure>
  );
}
