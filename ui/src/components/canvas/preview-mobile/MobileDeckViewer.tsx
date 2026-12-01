import type { ReactElement, ReactNode } from "react";
import { cn } from "@/components/ui/cn";
import type { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";
import type { PreviewNavigationEntry } from "@/lib/preview-navigation";
import { MobileDeckFilmstrip } from "./MobileDeckFilmstrip";

interface MobileDeckViewerProps {
  entries: readonly PreviewNavigationEntry[];
  activeIndex: number;
  sessionId: string | null;
  artboard: { width: number; height: number };
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  onSelectIndex: (index: number) => void;
  /** The single running slide document, with the host's overlays attached. */
  renderLiveSlide: () => ReactNode;
  /** Landscape puts the other slides down the right instead of along the bottom. */
  isLandscape?: boolean;
}

/**
 * The deck as a phone surface: the slide, with the other slides on whichever
 * edge the orientation can spare — along the bottom in portrait, down the right
 * in landscape, where the slide is height-bound and the column costs it
 * nothing. Tapping a thumbnail moves between slides. Dialog, focus trap,
 * Escape, the back gesture and the header actions all stay with the host
 * overlay.
 */
export function MobileDeckViewer({
  entries,
  activeIndex,
  sessionId,
  artboard,
  preparedDocumentCache,
  onSelectIndex,
  renderLiveSlide,
  isLandscape = false,
}: MobileDeckViewerProps): ReactElement {
  const total = entries.length;

  return (
    <div
      className={cn("flex h-full min-h-0 w-full", isLandscape ? "flex-row" : "flex-col")}
      data-testid="mobile-deck-viewer"
      data-orientation={isLandscape ? "landscape" : "portrait"}
    >
      {/* Landscape holds the slide against the left edge, next to the column,
          instead of centring it between two bands. */}
      <div
        data-testid="mobile-deck-stage"
        className={cn(
          "flex min-h-0 min-w-0 flex-1 items-center",
          isLandscape ? "justify-start pl-[max(0.75rem,var(--app-inset-left))]" : "justify-center",
        )}
      >
        <div
          className={isLandscape ? "h-full max-w-full" : "size-full"}
          style={isLandscape ? { aspectRatio: `${artboard.width} / ${artboard.height}` } : undefined}
        >
          {renderLiveSlide()}
        </div>
      </div>

      <p aria-live="polite" className="sr-only">
        {total > 0 ? `Slide ${activeIndex + 1} of ${total}` : ""}
      </p>

      {total > 1 && (
        <MobileDeckFilmstrip
          entries={entries}
          activeIndex={activeIndex}
          sessionId={sessionId}
          artboard={artboard}
          onSelectIndex={onSelectIndex}
          orientation={isLandscape ? "vertical" : "horizontal"}
          {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
        />
      )}
    </div>
  );
}
