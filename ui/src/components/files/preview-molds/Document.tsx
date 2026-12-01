import type { ReactNode } from "react";
import { cn } from "@/components/ui/cn";

/**
 * Document preview mold (design-2 §8.1). 4:5 portrait — page-1 raster fills
 * the top ~70 %, metadata strip on `bg-card` fills the bottom ~30 %. The
 * DESIGN.md variant drops a 2 px terracotta ribbon on the left edge and
 * surfaces the filename in JetBrains Mono, per FINAL-PLAN §4.2.3.
 */

export interface DocumentProps {
  /** First-page raster thumbnail URL. Omit to render a blank document surface. */
  firstPageSrc?: string;
  /** Displayed name (file basename or logical label). */
  name: string;
  /** Right-aligned metadata — size, page count, etc. */
  meta?: ReactNode;
  /** Toggles the DESIGN.md ribbon + mono filename affordance. */
  isDesignMd?: boolean;
  className?: string;
}

export function Document({ firstPageSrc, name, meta, isDesignMd = false, className }: DocumentProps) {
  return (
    <article
      className={cn(
        "group relative flex aspect-[4/5] flex-col overflow-hidden rounded-md border border-border bg-muted",
        "transition-shadow duration-150 hover:shadow-hover",
        isDesignMd && "pl-[2px] before:absolute before:inset-y-0 before:left-0 before:w-[2px] before:bg-foreground",
        className,
      )}
    >
      <div className="relative h-[70%] overflow-hidden bg-background">
        {firstPageSrc ? (
          <img
            src={firstPageSrc}
            alt=""
            aria-hidden="true"
            className="block h-full w-full object-cover"
            loading="lazy"
            draggable={false}
          />
        ) : (
          <div className="flex h-full items-center justify-center text-xs text-muted-foreground">
            {isDesignMd ? "DESIGN.md" : "Document"}
          </div>
        )}
      </div>
      <footer className="flex h-[30%] flex-col justify-center gap-0.5 bg-card px-3 py-2">
        <p
          className={cn(
            "truncate text-sm text-foreground",
            isDesignMd ? "font-mono text-[13px]" : "font-heading font-medium",
          )}
        >
          {name}
        </p>
        {meta && <p className="truncate text-[11px] text-muted-foreground tabular-nums">{meta}</p>}
      </footer>
    </article>
  );
}
