import { GripVertical } from "lucide-react";
import {
  type CSSProperties,
  type KeyboardEvent,
  memo,
  type ReactElement,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { cn } from "@/components/ui/cn";
import { usePointerDrag } from "@/hooks/use-pointer-drag";
import { usePreviewRefreshKey } from "@/hooks/use-preview-refresh-key";
import type { PreparedPreviewDocumentCache } from "@/lib/prepared-preview-document-cache";
import { formatSlideLabel, type PreviewNavigationEntry } from "@/lib/preview-navigation";
import { moveItemTo } from "@/lib/reorder-list";
import type { SlideReorderResult } from "@/lib/slide-reorder";
import { SlideStaticFrame } from "./SlideStaticFrame";

/** Rendered height of a filmstrip thumbnail, in CSS px; width follows the deck aspect. */
const THUMBNAIL_HEIGHT = 60;
/** Live-mount buffer around the visible strip window (matches ArtifactThumbnail). */
const LAZY_ROOT_MARGIN = "640px";
/** Horizontal space between cells, in CSS px (mirrors the flex `gap-2`). */
const CELL_GAP = 8;
/** Distance from a strip edge, in CSS px, where dragging starts auto-scrolling. */
const EDGE_SCROLL_ZONE = 64;
/** Peak auto-scroll speed at the very edge, in CSS px per animation frame. */
const EDGE_SCROLL_MAX_SPEED = 18;

interface SlideFilmstripProps {
  sessionId: string | null;
  entries: readonly PreviewNavigationEntry[];
  currentPath: string;
  artboard: { width: number; height: number };
  onSelect: (path: string) => void;
  onReorder: (entries: readonly PreviewNavigationEntry[]) => Promise<SlideReorderResult>;
  reorderable: boolean;
  reorderSaving: boolean;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
}

/** Viewport-space top-left of the lifted card while it follows the cursor. */
interface FloatingPosition {
  left: number;
  top: number;
}

/**
 * Resolve the drop-zone index under a viewport point by walking up from the
 * hit element to the nearest `data-drop-zone-index`. Mirrors the shared drag
 * hook's own hit-test; used only to keep the gap in sync while auto-scrolling
 * brings off-screen slots under a stationary cursor.
 */
function dropZoneIndexAt(clientX: number, clientY: number): number | null {
  let cursor: Element | null = document.elementFromPoint(clientX, clientY);
  while (cursor) {
    const attr = cursor.getAttribute("data-drop-zone-index");
    if (attr !== null) {
      const parsed = Number.parseInt(attr, 10);
      return Number.isFinite(parsed) ? parsed : null;
    }
    cursor = cursor.parentElement;
  }
  return null;
}

/**
 * Horizontal strip of live slide thumbnails at the bottom of the split preview
 * panel — the visual counterpart to the numeric `PreviewPageSwitcher`. Only the
 * thumbnails in (or near) the scroll viewport mount a live iframe; the rest stay
 * lightweight skeletons, so a 60-slide deck never holds 60 iframes. Thumbnails
 * are motion-frozen and script-less (see `freezeThumbnailHtml`).
 *
 * Reordering has a kanban feel: the grabbed thumbnail lifts and follows the
 * cursor, its neighbours slide to open the drop slot, and on release every cell
 * glides to its new home (FLIP). Hit-testing stays on the in-flow outer boxes —
 * only the inner card layer moves — so the drop target never jitters.
 */
export function SlideFilmstrip({
  sessionId,
  entries,
  currentPath,
  artboard,
  onSelect,
  onReorder,
  reorderable,
  reorderSaving,
  preparedDocumentCache,
}: SlideFilmstripProps): ReactElement {
  const zoom = THUMBNAIL_HEIGHT / artboard.height;
  const cellWidth = Math.round(artboard.width * zoom);
  const stepPx = cellWidth + CELL_GAP;

  const sourceIndexRef = useRef<number | null>(null);
  const [draggedIndex, setDraggedIndex] = useState<number | null>(null);
  const [overIndex, setOverIndex] = useState<number | null>(null);
  const [pointer, setPointer] = useState<{ x: number; y: number } | null>(null);
  const [announcement, setAnnouncement] = useState("");

  // Grab offset (cursor → card top-left) captured on pointer-down, so the
  // lifted card sits under the fingers instead of jumping to the corner.
  const grabOffsetRef = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  // Last floating top-left, kept for FLIP so the dropped card flies from where
  // it was released rather than from its old slot.
  const floatingPosRef = useRef<FloatingPosition | null>(null);
  const droppedPathRef = useRef<string | null>(null);
  // The scroll container + the latest cursor point, so the edge auto-scroll
  // loop can run while the pointer is held still against an edge.
  const scrollRef = useRef<HTMLFieldSetElement | null>(null);
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  // Scroll offset captured just before a reorder, restored after the DOM
  // reshuffle so a commit leaves the strip where the user left it.
  const preservedScrollRef = useRef<number | null>(null);
  // FLIP bookkeeping — outer cell nodes and their last-settled positions, keyed
  // by the stable `entry.path` so reindexing on reorder doesn't confuse them.
  const cellNodesRef = useRef(new Map<string, HTMLDivElement>());
  const prevRectsRef = useRef(new Map<string, { left: number; top: number }>());

  const registerNode = useCallback((path: string, el: HTMLDivElement | null) => {
    if (el) cellNodesRef.current.set(path, el);
    else cellNodesRef.current.delete(path);
  }, []);

  const commitMove = useCallback(
    async (fromIndex: number, toIndex: number) => {
      const source = entries[fromIndex];
      const target = entries[toIndex];
      if (!source || !target || source.path === target.path) return;
      if (scrollRef.current) preservedScrollRef.current = scrollRef.current.scrollLeft;
      const moved = moveItemTo([...entries], (entry) => entry.path, source.path, target.path).map((entry, index) => ({
        ...entry,
        label: formatSlideLabel(index + 1),
      }));
      setAnnouncement(`Moving slide to position ${toIndex + 1}`);
      const result = await onReorder(moved);
      if (result === "saved") setAnnouncement(`Moved slide to position ${toIndex + 1}`);
      else if (result === "reverted") setAnnouncement("Couldn't move slide; order restored");
      else setAnnouncement("Slide move ignored while another save is in progress");
    },
    [entries, onReorder],
  );

  const dragHandlersFor = usePointerDrag({
    onStart: (index) => {
      sourceIndexRef.current = index;
      setDraggedIndex(index);
      setOverIndex(index);
    },
    // Ignore momentary `null`s (cursor over an inter-cell seam or off-strip) so
    // the opened gap stays put instead of flickering closed.
    onOver: (index) => {
      if (index !== null) setOverIndex(index);
    },
    onDrop: (targetIndex) => {
      const sourceIndex = sourceIndexRef.current;
      if (sourceIndex !== null) {
        droppedPathRef.current = entries[sourceIndex]?.path ?? null;
        void commitMove(sourceIndex, targetIndex);
      }
    },
    onEnd: () => {
      sourceIndexRef.current = null;
      pointerRef.current = null;
      setDraggedIndex(null);
      setOverIndex(null);
      setPointer(null);
    },
  });

  // Stable per-index handle props so memoised cells don't re-render on every
  // pointer move (only the lifted cell should).
  const handlePropsByIndex = useMemo(
    () => entries.map((_, index) => dragHandlersFor(index).handleProps),
    [entries, dragHandlersFor],
  );

  const handleDragPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const box = event.currentTarget.closest("[data-drop-zone-index]");
      const rect = box?.getBoundingClientRect();
      grabOffsetRef.current = rect
        ? { dx: event.clientX - rect.left, dy: event.clientY - rect.top }
        : { dx: cellWidth / 2, dy: THUMBNAIL_HEIGHT / 2 };
      pointerRef.current = { x: event.clientX, y: event.clientY };
    },
    [cellWidth],
  );

  // Scroll the active thumbnail into view on navigation (currentPath change).
  // Deliberately NOT triggered by reorder: dropping a slide leaves the strip
  // where the user left it instead of snapping back to the active slide.
  useEffect(() => {
    cellNodesRef.current.get(currentPath)?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [currentPath]);

  // Track the cursor while a drag is live so the lifted card can follow it.
  useEffect(() => {
    if (draggedIndex === null) return;
    const onMove = (event: PointerEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
      setPointer({ x: event.clientX, y: event.clientY });
      floatingPosRef.current = {
        left: event.clientX - grabOffsetRef.current.dx,
        top: event.clientY - grabOffsetRef.current.dy,
      };
    };
    window.addEventListener("pointermove", onMove);
    return () => window.removeEventListener("pointermove", onMove);
  }, [draggedIndex]);

  // Edge auto-scroll: while dragging near a strip edge, scroll the filmstrip so
  // slots outside the viewport become reachable in one gesture (iOS-folder /
  // kanban feel). Speed ramps up the closer the cursor is to the edge. As the
  // strip scrolls under a held-still cursor there are no pointer moves, so we
  // re-resolve the drop slot here to keep the gap tracking the cursor.
  useEffect(() => {
    if (draggedIndex === null) return;
    let raf = 0;
    const tick = () => {
      const el = scrollRef.current;
      const point = pointerRef.current;
      if (el && point) {
        const rect = el.getBoundingClientRect();
        const fromLeft = point.x - rect.left;
        const fromRight = rect.right - point.x;
        const maxScroll = el.scrollWidth - el.clientWidth;
        let velocity = 0;
        if (fromLeft < EDGE_SCROLL_ZONE && el.scrollLeft > 0) {
          velocity = -Math.ceil(((EDGE_SCROLL_ZONE - fromLeft) / EDGE_SCROLL_ZONE) * EDGE_SCROLL_MAX_SPEED);
        } else if (fromRight < EDGE_SCROLL_ZONE && el.scrollLeft < maxScroll) {
          velocity = Math.ceil(((EDGE_SCROLL_ZONE - fromRight) / EDGE_SCROLL_ZONE) * EDGE_SCROLL_MAX_SPEED);
        }
        if (velocity !== 0) {
          el.scrollLeft += velocity;
          const idx = dropZoneIndexAt(point.x, point.y);
          if (idx !== null) setOverIndex(idx);
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [draggedIndex]);

  // FLIP: after the order changes, glide each cell from where it was to where it
  // landed. The dropped card starts from the release point for a natural settle.
  // Positions are measured in the strip's content space (scroll-independent) so
  // neither auto-scroll during the drag nor the scroll restore below skews them.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `entries` is the reorder trigger, not read in the body (which measures via refs).
  useLayoutEffect(() => {
    const container = scrollRef.current;
    // Reordering resets the container's scrollLeft to 0; put it back so the
    // strip stays where the user left it instead of snapping to the start.
    if (container && preservedScrollRef.current !== null) {
      container.scrollLeft = preservedScrollRef.current;
      preservedScrollRef.current = null;
    }
    const containerRect = container?.getBoundingClientRect();
    const originX = containerRect ? containerRect.left - (container?.scrollLeft ?? 0) : 0;
    const originY = containerRect ? containerRect.top : 0;
    const nodes = cellNodesRef.current;
    const nextRects = new Map<string, { left: number; top: number }>();
    nodes.forEach((node, path) => {
      const rect = node.getBoundingClientRect();
      nextRects.set(path, { left: rect.left - originX, top: rect.top - originY });
    });
    nextRects.forEach((next, path) => {
      const node = nodes.get(path);
      if (!node) return;
      let prev = prevRectsRef.current.get(path);
      if (path === droppedPathRef.current && floatingPosRef.current) {
        prev = { left: floatingPosRef.current.left - originX, top: floatingPosRef.current.top - originY };
      }
      if (prev && (prev.left !== next.left || prev.top !== next.top)) {
        const dx = prev.left - next.left;
        const dy = prev.top - next.top;
        node.style.transition = "none";
        node.style.transform = `translate(${dx}px, ${dy}px)`;
        void node.offsetWidth; // force reflow so the inverted position is committed
        node.style.transition = "transform 220ms cubic-bezier(0.2, 0.8, 0.2, 1)";
        node.style.transform = "";
        node.addEventListener(
          "transitionend",
          () => {
            node.style.transition = "";
          },
          { once: true },
        );
      }
      prevRectsRef.current.set(path, next);
    });
    for (const path of [...prevRectsRef.current.keys()]) {
      if (!nextRects.has(path)) prevRectsRef.current.delete(path);
    }
    droppedPathRef.current = null;
    floatingPosRef.current = null;
  }, [entries]);

  const dragActive = draggedIndex !== null;
  const floatingPos =
    dragActive && pointer
      ? { left: pointer.x - grabOffsetRef.current.dx, top: pointer.y - grabOffsetRef.current.dy }
      : null;

  const shiftFor = (index: number): number => {
    if (draggedIndex === null || overIndex === null || index === draggedIndex) return 0;
    if (overIndex > draggedIndex && index > draggedIndex && index <= overIndex) return -stepPx;
    if (overIndex < draggedIndex && index < draggedIndex && index >= overIndex) return stepPx;
    return 0;
  };

  return (
    <fieldset
      ref={scrollRef}
      aria-label="Slide thumbnails"
      aria-busy={reorderSaving}
      className="m-0 flex min-w-0 shrink-0 items-center gap-2 overflow-x-auto border-x-0 border-b-0 border-t border-border bg-muted/40 px-3 py-2.5"
    >
      {entries.map((entry, index) => (
        <SlideThumbnailCell
          key={entry.path}
          sessionId={sessionId}
          entry={entry}
          index={index}
          active={entry.path === currentPath}
          artboard={artboard}
          zoom={zoom}
          cellWidth={cellWidth}
          onSelect={onSelect}
          reorderable={reorderable}
          reorderSaving={reorderSaving}
          dragging={draggedIndex === index}
          dragActive={dragActive}
          shiftPx={shiftFor(index)}
          floating={draggedIndex === index ? floatingPos : null}
          {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
          dragHandleProps={handlePropsByIndex[index] ?? EMPTY_HANDLE_PROPS}
          onDragPointerDown={handleDragPointerDown}
          registerNode={registerNode}
          commitMove={commitMove}
        />
      ))}
      <span className="sr-only" aria-live="polite">
        {announcement}
      </span>
    </fieldset>
  );
}

const EMPTY_HANDLE_PROPS = { onPointerDown: () => {} };

interface SlideThumbnailCellProps {
  sessionId: string | null;
  entry: PreviewNavigationEntry;
  index: number;
  active: boolean;
  artboard: { width: number; height: number };
  zoom: number;
  cellWidth: number;
  onSelect: (path: string) => void;
  reorderable: boolean;
  reorderSaving: boolean;
  dragging: boolean;
  dragActive: boolean;
  shiftPx: number;
  floating: FloatingPosition | null;
  preparedDocumentCache?: PreparedPreviewDocumentCache;
  dragHandleProps: { onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void };
  onDragPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  registerNode: (path: string, el: HTMLDivElement | null) => void;
  commitMove: (fromIndex: number, toIndex: number) => void | Promise<void>;
}

const SlideThumbnailCell = memo(function SlideThumbnailCell({
  sessionId,
  entry,
  index,
  active,
  artboard,
  zoom,
  cellWidth,
  onSelect,
  reorderable,
  reorderSaving,
  dragging,
  dragActive,
  shiftPx,
  floating,
  preparedDocumentCache,
  dragHandleProps,
  onDragPointerDown,
  registerNode,
  commitMove,
}: SlideThumbnailCellProps): ReactElement {
  const cellRef = useRef<HTMLDivElement | null>(null);
  const [visible, setVisible] = useState(false);
  const refreshKey = usePreviewRefreshKey(entry.path);

  const setCellRef = useCallback(
    (el: HTMLDivElement | null) => {
      cellRef.current = el;
      registerNode(entry.path, el);
    },
    [registerNode, entry.path],
  );

  // Lazy-mount: only render a live iframe while the cell is in (or near) the
  // scroll viewport, so the mounted-iframe count stays bounded on long decks.
  useEffect(() => {
    const el = cellRef.current;
    if (!el) return;
    if (!("IntersectionObserver" in window)) {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (obsEntries) => {
        for (const obs of obsEntries) setVisible(obs.isIntersecting);
      },
      { root: el.parentElement, rootMargin: LAZY_ROOT_MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const handleReorderKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!event.altKey || reorderSaving) return;
    if (event.key === "ArrowLeft" && index > 0) {
      event.preventDefault();
      void commitMove(index, index - 1);
    }
    if (event.key === "ArrowRight") {
      event.preventDefault();
      void commitMove(index, index + 1);
    }
  };

  const isFloating = dragging && floating !== null;
  const innerStyle: CSSProperties = isFloating
    ? {
        position: "fixed",
        left: `${floating.left}px`,
        top: `${floating.top}px`,
        width: `${cellWidth}px`,
        height: `${THUMBNAIL_HEIGHT}px`,
        zIndex: 50,
        pointerEvents: "none",
        transform: "scale(1.04) rotate(1.5deg)",
        transformOrigin: "center",
      }
    : { transform: shiftPx !== 0 ? `translateX(${shiftPx}px)` : undefined };

  return (
    <div
      ref={setCellRef}
      data-drop-zone-index={index}
      className={cn(
        "group relative shrink-0 rounded-md",
        dragging && "border border-dashed border-muted-foreground/40 bg-muted/50",
      )}
      style={{ width: `${cellWidth}px`, height: `${THUMBNAIL_HEIGHT}px` }}
    >
      <div
        className={cn(
          "size-full rounded-md",
          isFloating && "shadow-xl",
          dragActive && !dragging && "transition-transform duration-150 ease-out",
        )}
        style={innerStyle}
      >
        <button
          type="button"
          aria-label={entry.label}
          aria-current={active ? "true" : undefined}
          onClick={() => onSelect(entry.path)}
          className={cn(
            "relative size-full overflow-hidden rounded-md border bg-white transition-colors",
            active
              ? "border-muted-foreground ring-2 ring-muted-foreground"
              : "border-border hover:border-muted-foreground/50",
          )}
        >
          {visible && sessionId ? (
            <SlideStaticFrame
              sessionId={sessionId}
              path={entry.path}
              label={entry.label}
              artboard={artboard}
              zoom={zoom}
              refreshKey={refreshKey}
              errorClassName="text-[10px]"
              {...(preparedDocumentCache !== undefined && { preparedDocumentCache })}
            />
          ) : (
            <div className="size-full animate-pulse bg-muted" />
          )}
          <span className="absolute bottom-0.5 left-0.5 rounded-sm bg-background/85 px-1 text-[10px] font-medium leading-tight text-foreground tabular-nums">
            {index + 1}
          </span>
        </button>
        {reorderable && (
          <button
            type="button"
            aria-label={`Reorder ${entry.label}`}
            aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight"
            title="Drag to reorder · Alt+Arrow keys"
            disabled={reorderSaving}
            onKeyDown={handleReorderKeyDown}
            onPointerDown={(event) => {
              onDragPointerDown(event);
              dragHandleProps.onPointerDown(event);
            }}
            className="absolute right-0.5 top-0.5 z-10 flex size-5 touch-none cursor-grab items-center justify-center rounded-sm bg-background/85 text-muted-foreground opacity-0 transition-opacity hover:text-foreground hover:opacity-100 focus-visible:opacity-100 active:cursor-grabbing group-hover:opacity-100 disabled:cursor-wait"
          >
            <GripVertical className="size-3" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
});
