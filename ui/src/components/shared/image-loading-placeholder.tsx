import { Loader2 } from "lucide-react";
import { cn } from "@/components/ui";

export interface ImageLoadingPlaceholderProps {
  /** Accessible name announced while the image is pending. */
  label: string;
  className?: string | undefined;
}

/** Spinner block that holds an image's footprint while its bytes are not yet readable. */
export function ImageLoadingPlaceholder({ label, className }: ImageLoadingPlaceholderProps) {
  return (
    <span
      className={cn(
        "flex flex-col items-center justify-center gap-2 rounded-md bg-muted text-xs text-muted-foreground",
        className,
      )}
      role="status"
      aria-label={label}
    >
      <Loader2 className="size-5 animate-spin" aria-hidden="true" />
      <span aria-hidden="true">Loading image…</span>
    </span>
  );
}
