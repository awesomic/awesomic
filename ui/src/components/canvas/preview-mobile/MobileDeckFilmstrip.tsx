import { type ReactElement, useEffect, useRef, useState } from "react";
import { SlideStaticFrame } from "@/components/canvas/SlideStaticFrame";
import { Button } from "@/components/ui";
import { cn } from "@/components/ui/cn";
import { usePreviewRefreshKey } from "@/hooks/use-preview-refresh-key";
import type { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";
import type { PreviewNavigationEntry } from "@/lib/preview-navigation";

/**
 * Cell height on a phone. The desktop strip's 60 renders a 1280x720 slide at
 * 1/12, where 20px body copy paints at 1.7px and dissolves into white; 103 is
 * 1/7, where the composition reads.
 */
const CELL_HEIGHT = 103;

// Live-mount buffer around the visible window. Tight on purpose: the shared
// document cache runs 12 loads at a time and aborts unsubscribed ones to make
// room, so mounting a 30-slide strip makes them cancel and refetch each other.
const STRIP_LAZY_ROOT_MARGIN_HORIZONTAL = "0px 240px";
const STRIP_LAZY_ROOT_MARGIN_VERTICAL = "160px 0px";

interface MobileDeckFilmstripProps {
  entries: readonly PreviewNavigationEntry[];
  activeIndex: number;
  sessionId: string | null;
  artboard: { width: number; height: number };
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  onSelectIndex: (index: number) => void;
  /** A row along the bottom in portrait, a column down the right in landscape. */
  orientation?: "horizontal" | "vertical";
}

/**
 * The other slides, the way the split view shows them, at a size a phone can
 * use: 183x103 against the desktop cell's 107x60.
 */
export function MobileDeckFilmstrip({
  entries,
  activeIndex,
  sessionId,
  artboard,
  preparedDocumentCache,
  onSelectIndex,
  orientation = "horizontal",
}: MobileDeckFilmstripProps): ReactElement {
  const vertical = orientation === "vertical";
  const scrollRef = useRef<HTMLFieldSetElement | null>(null);
  const zoom = CELL_HEIGHT / artboard.height;
  const cellWidth = Math.round(artboard.width * zoom);

  // The strip follows the slide being shown.
  useEffect(() => {
    scrollRef.current
      ?.querySelector(`[data-slide-index="${activeIndex}"]`)
      ?.scrollIntoView(
        vertical
          ? { block: "center", inline: "nearest", behavior: "smooth" }
          : { inline: "center", block: "nearest", behavior: "smooth" },
      );
  }, [activeIndex, vertical]);

  return (
    <fieldset
      ref={scrollRef}
      data-testid="mobile-deck-filmstrip"
      data-orientation={orientation}
      aria-label="Slide thumbnails"
      className={cn(
        "m-0 flex shrink-0 gap-2 overscroll-contain border-border bg-muted/40 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
        vertical
          ? "min-h-0 flex-col items-center overflow-y-auto border-l pt-3 pr-[max(0.625rem,var(--app-inset-right))] pb-[max(0.75rem,var(--app-inset-bottom))] pl-2.5"
          : "min-w-0 items-center overflow-x-auto border-t px-3 pt-2.5 pb-[max(0.625rem,var(--app-inset-bottom))]",
      )}
    >
      {entries.map((entry, index) => (
        <FilmstripCell
          key={entry.path}
          entry={entry}
          index={index}
          active={index === activeIndex}
          sessionId={sessionId}
          artboard={artboard}
          zoom={zoom}
          cellWidth={cellWidth}
          vertical={vertical}
          onSelectIndex={onSelectIndex}
          {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
        />
      ))}
    </fieldset>
  );
}

function FilmstripCell({
  entry,
  index,
  active,
  sessionId,
  artboard,
  zoom,
  cellWidth,
  vertical,
  preparedDocumentCache,
  onSelectIndex,
}: {
  entry: PreviewNavigationEntry;
  index: number;
  active: boolean;
  sessionId: string | null;
  artboard: { width: number; height: number };
  zoom: number;
  cellWidth: number;
  vertical: boolean;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  onSelectIndex: (index: number) => void;
}): ReactElement {
  const localRef = useRef<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(false);
  const refreshKey = usePreviewRefreshKey(entry.path);

  useEffect(() => {
    const el = localRef.current;
    if (!el) return;
    if (!("IntersectionObserver" in window)) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (observed) => {
        for (const record of observed) setVisible(record.isIntersecting);
      },
      {
        root: el.parentElement,
        rootMargin: vertical ? STRIP_LAZY_ROOT_MARGIN_VERTICAL : STRIP_LAZY_ROOT_MARGIN_HORIZONTAL,
      },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [vertical]);

  return (
    <Button
      ref={localRef}
      type="button"
      variant="ghost"
      data-testid="mobile-deck-filmstrip-cell"
      data-slide-index={index}
      data-mounted={visible ? "true" : "false"}
      aria-label={entry.label}
      aria-current={active ? "true" : undefined}
      onClick={() => onSelectIndex(index)}
      className={cn(
        "relative shrink-0 overflow-hidden rounded-md bg-white! p-0! hover:bg-white!",
        active ? "border-muted-foreground! ring-2 ring-muted-foreground" : "border-border!",
      )}
      style={{ width: `${cellWidth}px`, height: `${CELL_HEIGHT}px` }}
    >
      {sessionId && visible ? (
        <SlideStaticFrame
          sessionId={sessionId}
          path={entry.path}
          label={entry.label}
          artboard={artboard}
          zoom={zoom}
          refreshKey={refreshKey}
          errorClassName="text-xs"
          {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
        />
      ) : (
        <span className="block size-full bg-muted" />
      )}
      <span className="absolute bottom-1 left-1 rounded-sm bg-background/85 px-1 text-xs text-muted-foreground leading-4">
        {index + 1}
      </span>
    </Button>
  );
}
